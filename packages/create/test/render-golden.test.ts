/**
 * Golden checks of real renders: picture sizes, page counts, video length and codecs (ffprobe). They need headless
 * Chromium (Playwright's) and ffmpeg; captions also need an ffmpeg with libass (the render image has all three:
 * run them there with `docker run ... inferazo/media-render` or set CREATE_GOLDEN=1 where the tools are installed).
 * Without the tools the tests are skipped, not failed.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JOB_FILE, type RenderJob, solidPng } from "../src/index.ts";
import { launch } from "../src/render/browser.ts";
import { FFMPEG, probe } from "../src/render/ffmpeg.ts";
import { renderJob } from "../src/render/index.ts";

function has(cmd: string, args: string[], want?: RegExp): boolean {
  try {
    const out = execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 }).toString();
    return want ? want.test(out) : true;
  } catch {
    return false;
  }
}
async function chromium(): Promise<boolean> {
  if (process.env.CHROMIUM_PATH) return existsSync(process.env.CHROMIUM_PATH);
  try {
    const b = await launch();
    await b.close();
    return true;
  } catch {
    return false;
  }
}
const ffmpeg = has(FFMPEG, ["-version"]);
const libass = ffmpeg && has(FFMPEG, ["-hide_banner", "-filters"], /\bass\b/);
const browser = await chromium();
const wanted = process.env.CREATE_GOLDEN === "1";
if (wanted && !(browser && ffmpeg)) throw new Error("CREATE_GOLDEN=1 but Chromium or ffmpeg is missing");

const pngSize = (b: Buffer) => ({ width: b.readUInt32BE(16), height: b.readUInt32BE(20) });

let root = "";
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "create-golden-"));
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function jobDir(name: string, job: RenderJob, files: Record<string, Buffer> = {}) {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, "in", "files"), { recursive: true });
  await mkdir(path.join(dir, "out"), { recursive: true });
  for (const [f, b] of Object.entries(files)) await writeFile(path.join(dir, "in", f), b);
  await writeFile(path.join(dir, "in", JOB_FILE), JSON.stringify(job));
  return dir;
}
const run = (dir: string) => renderJob(path.join(dir, "in"), path.join(dir, "out"), path.join(dir, "work"));
const brand = { colors: ["#1f3a5f", "#f2a541"] as [string, string], font: "Inter" as const };

describe.skipIf(!browser)("carousel render", () => {
  it("makes 7 PNGs of 1080×1350 and a 7-page PDF for LinkedIn", async () => {
    const slides = [
      { layout: "cover", heading: "What we learned this quarter" },
      { layout: "points", heading: "Three wins", points: ["Faster replies", "Fewer missed calls", "Happier clients"] },
      { layout: "stat", heading: "Response time", stat: { value: "-42%", label: "from 5 h to under 3 h" } },
      { layout: "steps", heading: "How", points: ["Shared inbox", "Templates", "Weekly review"] },
      {
        layout: "quote",
        heading: "In their words",
        quote: { text: "We finally see everything in one place.", by: "Office manager" },
      },
      { layout: "image", heading: "The dashboard", image: "in1" },
      { layout: "closing", heading: "Want the checklist?", cta: "Comment 'list'" },
    ];
    const dir = await jobDir(
      "carousel",
      {
        version: 1,
        spec: {
          kind: "carousel",
          title: "Quarter",
          platform: "linkedin",
          size: "1080x1350",
          style: "bold",
          slides,
        } as never,
        brand,
        inputs: { in1: { file: "files/in1.png", kind: "image", mime: "image/png" } },
      },
      { "files/in1.png": solidPng(1600, 900, [200, 220, 240]) },
    );
    const r = await run(dir);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    const pngs = r.files.filter((f) => f.role === "slide");
    expect(pngs).toHaveLength(7);
    for (const f of pngs)
      expect(pngSize(await readFile(path.join(dir, "out", f.name)))).toEqual({ width: 1080, height: 1350 });
    const pdf = r.files.find((f) => f.mime === "application/pdf");
    expect(pdf).toBeTruthy();
    const text = (await readFile(path.join(dir, "out", pdf!.name))).toString("latin1");
    expect(text.match(/\/Type\s*\/Page\b/g)?.length).toBe(7);
  }, 120_000);
});

describe.skipIf(!browser || !ffmpeg)("video render", () => {
  it("makes an H.264 9:16 video of the scenes' length with AAC sound", async () => {
    const dir = await jobDir(
      "video",
      {
        version: 1,
        spec: {
          kind: "video",
          title: "Tips",
          size: "1080x1920",
          style: "clean",
          captions: libass,
          narration: false,
          scenes: [
            { layout: "title", heading: "Three tips", seconds: 2 },
            { layout: "image", heading: "Screen one", image: "in1", motion: "zoom-in", seconds: 2 },
          ],
        } as never,
        brand,
        inputs: { in1: { file: "files/in1.png", kind: "image", mime: "image/png" } },
        cues: [],
      },
      { "files/in1.png": solidPng(1280, 800) },
    );
    const r = await run(dir);
    expect(r.error).toBeUndefined();
    const v = r.files.find((f) => f.role === "video")!;
    const p = await probe(path.join(dir, "out", v.name));
    expect(p.width).toBe(1080);
    expect(p.height).toBe(1920);
    expect(p.videoCodec).toBe("h264");
    expect(p.audioCodec).toBe("aac");
    expect(Math.abs(p.seconds - 4)).toBeLessThan(0.4);
    expect(r.files.some((f) => f.role === "poster")).toBe(true);
  }, 180_000);
});

describe.skipIf(!ffmpeg || !libass)("clips and captions", () => {
  it("cuts clips of the asked length and burns captions", async () => {
    const src = path.join(root, "rec.mp4");
    execFileSync(FFMPEG, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=30:duration=20",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=20",
      "-shortest",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-y",
      src,
    ]);
    const words = Array.from({ length: 40 }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4, word: `w${i}` }));
    const cues = words.map((w) => ({ start: w.start, end: w.end, text: w.word }));
    const dir = await jobDir(
      "clips",
      {
        version: 1,
        spec: {
          kind: "clips",
          title: "Best bits",
          source: "in1",
          size: "1080x1920",
          captions: true,
          clips: [
            { start: 2, end: 8, title: "One" },
            { start: 10, end: 16.5, title: "Two" },
          ],
        } as never,
        brand,
        inputs: { in1: { file: "files/in1.mp4", kind: "video", mime: "video/mp4" } },
        cues,
      },
      { "files/in1.mp4": await readFile(src) },
    );
    const r = await run(dir);
    expect(r.error).toBeUndefined();
    const clips = r.files.filter((f) => f.role === "clip");
    expect(clips).toHaveLength(2);
    const p = await probe(path.join(dir, "out", clips[1]!.name));
    expect(p.width).toBe(1080);
    expect(p.height).toBe(1920);
    expect(p.videoCodec).toBe("h264");
    expect(Math.abs(p.seconds - 6.5)).toBeLessThan(0.4);

    const cdir = await jobDir(
      "captions",
      {
        version: 1,
        spec: { kind: "captions", title: "Captioned", source: "in1", style: "boxed", position: "bottom" } as never,
        brand,
        inputs: { in1: { file: "files/in1.mp4", kind: "video", mime: "video/mp4" } },
        cues,
      },
      { "files/in1.mp4": await readFile(src) },
    );
    const c = await run(cdir);
    expect(c.error).toBeUndefined();
    const out = c.files.find((f) => f.role === "video")!;
    const q = await probe(path.join(cdir, "out", out.name));
    expect(q.width).toBe(1280);
    expect(Math.abs(q.seconds - 20)).toBeLessThan(0.5);
  }, 180_000);
});
