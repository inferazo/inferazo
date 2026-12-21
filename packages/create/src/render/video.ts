/**
 * Videos from a checked video spec. Each scene's page is opened once; its CSS animations are paused and stepped to
 * each frame's time, and the frames go straight into ffmpeg. A scene showing an attached video uses that video with
 * the scene's heading laid over it. Then the scenes are joined, narration and the chosen sound are mixed under them,
 * captions (from the narration's word timings) are burned in, and a poster frame is taken.
 */
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { cuesFromWords, toAss, type Word } from "../captions.ts";
import { sceneHtml } from "../html.ts";
import type { OutputFile, RenderJob } from "../job.ts";
import { parseSize, type VideoSpec } from "../schema.ts";
import { launch, openPage, show } from "./browser.ts";
import { assetUrls } from "./carousel.ts";
import { FFMPEG, filterPath, fitFilter, frameEncoder, probe, run, videoCodecArgs } from "./ffmpeg.ts";

/** Narration starts this long after its scene does, and a scene lasts at least this long after it ends. */
export const NARRATION_LEAD = 0.3;
export const NARRATION_TAIL = 0.5;

/** Each scene's final length: what the spec asks, or longer when its narration needs it; whole frames. */
export function sceneSeconds(spec: VideoSpec, narration: RenderJob["narration"], fps: number): number[] {
  return spec.scenes.map((s, i) => {
    const n = narration?.[String(i)];
    const want = Math.max(s.seconds, n ? n.seconds + NARRATION_LEAD + NARRATION_TAIL : 0);
    return Math.round(want * fps) / fps;
  });
}

/** Caption cues on the whole video's clock, from each scene's narration words. */
export function videoCues(spec: VideoSpec, job: RenderJob, durations: number[]) {
  const words: Word[] = [];
  let t = 0;
  for (const [i] of spec.scenes.entries()) {
    for (const w of job.sceneWords?.[String(i)] ?? [])
      words.push({ start: t + NARRATION_LEAD + w.start, end: t + NARRATION_LEAD + w.end, word: w.word });
    t += durations[i] ?? 0;
  }
  return cuesFromWords(words);
}

export async function renderVideo(job: RenderJob, inDir: string, outDir: string, work: string): Promise<OutputFile[]> {
  const spec = job.spec as VideoSpec;
  const { width, height } = parseSize(spec.size);
  const fps = job.fps ?? 30;
  const codec = await videoCodecArgs();
  const assets = assetUrls(job, inDir);
  // The narration's real length (the web app's figure is an estimate when the speech service gave no length).
  for (const n of Object.values(job.narration ?? {})) {
    const p = await probe(path.join(inDir, n.file)).catch(() => null);
    if (p?.seconds) n.seconds = p.seconds;
  }
  const durations = sceneSeconds(spec, job.narration, fps);
  const segments: string[] = [];
  const b = await launch();
  try {
    const page = await openPage(b, width, height);
    for (const [i, scene] of spec.scenes.entries()) {
      const dur = durations[i] ?? scene.seconds;
      const seg = path.join(work, `scene-${i}.mp4`);
      const html = sceneHtml(spec, i, job.brand, { assets, seconds: dur });
      const clip = scene.clip ? job.inputs[scene.clip] : undefined;
      if (clip?.kind === "video") {
        await show(page, work, `scene-${i}.html`, html);
        const overlay = path.join(work, `overlay-${i}.png`);
        await page.evaluate(() => {
          for (const a of document.getAnimations()) a.finish();
        });
        await page.screenshot({ path: overlay, type: "png", omitBackground: true });
        await run(FFMPEG, [
          "-y",
          "-i",
          path.join(inDir, clip.file),
          "-loop",
          "1",
          "-i",
          overlay,
          "-filter_complex",
          `[0:v]${fitFilter(width, height, "cover")},fps=${fps},tpad=stop_mode=clone:stop_duration=${dur}[b];[1:v]format=rgba,fade=in:st=0.2:d=0.5:alpha=1[o];[b][o]overlay=0:0,format=yuv420p[v]`,
          "-map",
          "[v]",
          "-t",
          String(dur),
          "-an",
          ...codec,
          "-r",
          String(fps),
          seg,
        ]);
      } else {
        await show(page, work, `scene-${i}.html`, html);
        const endMs = await page.evaluate(() => {
          let end = 0;
          for (const a of document.getAnimations()) {
            a.pause();
            a.currentTime = 0;
            const t = Number(a.effect?.getComputedTiming().endTime ?? 0);
            if (Number.isFinite(t)) end = Math.max(end, t);
          }
          return end;
        });
        const enc = frameEncoder([
          "-y",
          "-f",
          "image2pipe",
          "-framerate",
          String(fps),
          "-c:v",
          "mjpeg",
          "-i",
          "-",
          ...codec,
          "-pix_fmt",
          "yuv420p",
          "-r",
          String(fps),
          seg,
        ]);
        try {
          const frames = Math.round(dur * fps);
          let last: Buffer | null = null;
          for (let f = 0; f < frames; f++) {
            const t = (f * 1000) / fps;
            // Once every animation has finished the frame no longer changes: reuse it.
            if (!last || t <= endMs + 1000 / fps) {
              await page.evaluate((ms) => {
                for (const a of document.getAnimations()) a.currentTime = ms;
              }, t);
              last = await page.screenshot({ type: "jpeg", quality: 92 });
            }
            await enc.write(last);
          }
          await enc.end();
        } catch (e) {
          enc.kill();
          throw e;
        }
      }
      segments.push(seg);
    }
  } finally {
    await b.close();
  }

  const total = durations.reduce((a, d) => a + d, 0);
  const list = path.join(work, "scenes.txt");
  await writeFile(list, segments.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
  const joined = path.join(work, "joined.mp4");
  await run(FFMPEG, ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined]);

  // Sound: narration placed at each scene's start, the chosen sound looped under it, or silence.
  const audioIn: string[] = [];
  const filters: string[] = [];
  const mixes: string[] = [];
  let n = 0;
  let t = 0;
  const hasNarration = spec.narration && !!job.narration && Object.keys(job.narration).length > 0;
  for (const [i] of spec.scenes.entries()) {
    const narr = job.narration?.[String(i)];
    if (spec.narration && narr) {
      audioIn.push("-i", path.join(inDir, narr.file));
      const ms = Math.round((t + NARRATION_LEAD) * 1000);
      filters.push(`[${n}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms}[n${n}]`);
      mixes.push(`[n${n}]`);
      n++;
    }
    t += durations[i] ?? 0;
  }
  const sound = spec.sound ? job.inputs[spec.sound] : undefined;
  if (sound && (sound.kind === "audio" || sound.kind === "video")) {
    audioIn.push("-stream_loop", "-1", "-i", path.join(inDir, sound.file));
    const vol = hasNarration ? 0.14 : 0.8;
    const fade = Math.max(0, total - 1.5);
    filters.push(
      `[${n}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${total},volume=${vol},afade=t=in:d=0.6,afade=t=out:st=${fade}:d=1.5[s${n}]`,
    );
    mixes.push(`[s${n}]`);
    n++;
  }
  const audio = path.join(work, "audio.m4a");
  if (n > 0) {
    filters.push(`${mixes.join("")}amix=inputs=${mixes.length}:normalize=0:duration=longest,apad,atrim=0:${total}[a]`);
    await run(FFMPEG, [
      "-y",
      ...audioIn,
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[a]",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      audio,
    ]);
  } else {
    await run(FFMPEG, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo",
      "-t",
      String(total),
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      audio,
    ]);
  }

  const vf: string[] = [];
  if (spec.captions && hasNarration) {
    const cues = videoCues(spec, job, durations);
    if (cues.length) {
      const ass = path.join(work, "captions.ass");
      await writeFile(
        ass,
        toAss(cues, {
          width,
          height,
          font: job.brand.font,
          style: "bold",
          position: "bottom",
          accent: job.brand.colors[1],
        }),
        "utf8",
      );
      vf.push(`ass=${filterPath(ass)}`);
    }
  }
  const out = path.join(outDir, "video.mp4");
  await run(FFMPEG, [
    "-y",
    "-i",
    joined,
    "-i",
    audio,
    ...(vf.length ? ["-vf", vf.join(",")] : []),
    "-map",
    "0:v",
    "-map",
    "1:a",
    ...codec,
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-t",
    String(total),
    "-movflags",
    "+faststart",
    out,
  ]);
  const poster = path.join(outDir, "poster.jpg");
  await run(FFMPEG, ["-y", "-ss", String(Math.min(1.2, total / 2)), "-i", out, "-frames:v", "1", "-q:v", "3", poster]);
  const p = await probe(out);
  return [
    {
      name: "video.mp4",
      mime: "video/mp4",
      bytes: (await stat(out)).size,
      role: "video",
      width,
      height,
      seconds: p.seconds,
    },
    { name: "poster.jpg", mime: "image/jpeg", bytes: (await stat(poster)).size, role: "poster", width, height },
  ];
}
