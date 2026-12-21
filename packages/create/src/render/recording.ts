/**
 * Work on a recording the person attached: cut clips (the moments the model picked from the transcript) reframed to
 * the chosen size with captions, or burn captions onto the whole video. Caption cues come in the job, made by the
 * web app from our own speech-to-text service's word timings.
 */
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { shiftCues, toAss } from "../captions.ts";
import type { OutputFile, RenderJob } from "../job.ts";
import { type CaptionsSpec, type ClipsSpec, parseSize } from "../schema.ts";
import { FFMPEG, filterPath, fitFilter, probe, run, videoCodecArgs } from "./ffmpeg.ts";

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

export async function renderFromRecording(
  job: RenderJob,
  inDir: string,
  outDir: string,
  work: string,
): Promise<OutputFile[]> {
  const spec = job.spec as ClipsSpec | CaptionsSpec;
  const src = job.inputs[spec.source];
  if (!src || src.kind !== "video") throw new Error("the recording is missing");
  const file = path.join(inDir, src.file);
  const info = await probe(file);
  if (!info.width || !info.height) throw new Error("the recording has no picture");
  const codec = await videoCodecArgs();
  const cues = job.cues ?? [];
  const audio = info.hasAudio ? ["-c:a", "aac", "-b:a", "160k"] : ["-an"];
  const files: OutputFile[] = [];

  if (spec.kind === "captions") {
    // Keep the video's own size (even numbers for H.264), at most 1920 on the long side.
    const k = Math.min(1, 1920 / Math.max(info.width, info.height));
    const w = even(info.width * k);
    const h = even(info.height * k);
    const ass = path.join(work, "captions.ass");
    await writeFile(
      ass,
      toAss(cues, {
        width: w,
        height: h,
        font: job.brand.font,
        style: spec.style,
        position: spec.position,
        accent: job.brand.colors[1],
      }),
      "utf8",
    );
    const out = path.join(outDir, "captioned.mp4");
    await run(FFMPEG, [
      "-y",
      "-i",
      file,
      "-vf",
      `scale=${w}:${h},setsar=1,ass=${filterPath(ass)}`,
      ...codec,
      "-pix_fmt",
      "yuv420p",
      ...audio,
      "-movflags",
      "+faststart",
      out,
    ]);
    const poster = path.join(outDir, "poster.jpg");
    await run(FFMPEG, [
      "-y",
      "-ss",
      String(Math.min(2, info.seconds / 2)),
      "-i",
      out,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      poster,
    ]);
    files.push(
      {
        name: "captioned.mp4",
        mime: "video/mp4",
        bytes: (await stat(out)).size,
        role: "video",
        width: w,
        height: h,
        seconds: (await probe(out)).seconds,
      },
      { name: "poster.jpg", mime: "image/jpeg", bytes: (await stat(poster)).size, role: "poster", width: w, height: h },
    );
    return files;
  }

  const size = spec.size === "original" ? { width: even(info.width), height: even(info.height) } : parseSize(spec.size);
  for (const [i, c] of spec.clips.entries()) {
    const start = Math.max(0, Math.min(c.start, info.seconds - 1));
    const end = Math.min(c.end, info.seconds);
    if (end - start < 1) continue;
    const vf = [fitFilter(size.width, size.height, spec.size === "original" ? "contain" : "cover")];
    if (spec.captions) {
      const ass = path.join(work, `clip-${i + 1}.ass`);
      await writeFile(
        ass,
        toAss(shiftCues(cues, start, end), {
          width: size.width,
          height: size.height,
          font: job.brand.font,
          style: "bold",
          position: "bottom",
          accent: job.brand.colors[1],
        }),
        "utf8",
      );
      vf.push(`ass=${filterPath(ass)}`);
    }
    const name = `clip-${i + 1}.mp4`;
    const out = path.join(outDir, name);
    await run(FFMPEG, [
      "-y",
      "-ss",
      String(start),
      "-t",
      String(end - start),
      "-i",
      file,
      "-vf",
      vf.join(","),
      ...codec,
      "-pix_fmt",
      "yuv420p",
      ...audio,
      "-movflags",
      "+faststart",
      out,
    ]);
    const poster = `clip-${i + 1}.jpg`;
    await run(FFMPEG, [
      "-y",
      "-ss",
      String(Math.min(1, (end - start) / 2)),
      "-i",
      out,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      path.join(outDir, poster),
    ]);
    files.push(
      {
        name,
        mime: "video/mp4",
        bytes: (await stat(out)).size,
        role: "clip",
        width: size.width,
        height: size.height,
        seconds: (await probe(out)).seconds,
        title: c.title,
      },
      {
        name: poster,
        mime: "image/jpeg",
        bytes: (await stat(path.join(outDir, poster))).size,
        role: "poster",
        width: size.width,
        height: size.height,
        title: c.title,
      },
    );
  }
  if (!files.length) throw new Error("none of the clips fit inside the recording");
  return files;
}
