/**
 * A stand-in for the render container in tests and CI (CREATE_RENDER=fake): it reads job.json like the real one and
 * writes real PNGs of the right size and a real multi-page PDF, plus placeholder video files, so the whole web flow
 * (queue, storage, Library, share links, tenant isolation) runs without Chromium or ffmpeg.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { RenderExecutor, RenderOutcome, RenderRun } from "./executor.ts";
import { JOB_FILE, type OutputFile, RESULT_FILE, type RenderJob } from "./job.ts";
import { parseSize, specProblems } from "./schema.ts";

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = (CRC[(c ^ x) & 255] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A solid-colour RGB PNG of w×h. */
export function solidPng(w: number, h: number, rgb: [number, number, number] = [31, 58, 95]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A minimal valid PDF with n blank pages of w×h points. */
export function blankPdf(n: number, w: number, h: number): Buffer {
  const objs: string[] = [];
  const kids = Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  for (let i = 0; i < n; i++) objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

export class FakeRenderExecutor implements RenderExecutor {
  readonly kind = "local" as const;
  /** Every job it was given, for tests. */
  readonly runs: RenderRun[] = [];

  async run(r: RenderRun): Promise<RenderOutcome> {
    this.runs.push(r);
    const inDir = path.join(r.dir, "in");
    const outDir = path.join(r.dir, "out");
    await mkdir(outDir, { recursive: true });
    const job = JSON.parse(await readFile(path.join(inDir, JOB_FILE), "utf8")) as RenderJob;
    const problems = specProblems(job.spec);
    const files: OutputFile[] = [];
    const put = async (f: Omit<OutputFile, "bytes">, data: Buffer) => {
      await writeFile(path.join(outDir, f.name), data);
      files.push({ ...f, bytes: data.length });
    };
    if (!problems.length) {
      const s = job.spec;
      if (s.kind === "carousel") {
        const { width, height } = parseSize(s.size);
        for (const [i, sl] of s.slides.entries())
          await put(
            {
              name: `slide-${String(i + 1).padStart(2, "0")}.png`,
              mime: "image/png",
              role: "slide",
              width,
              height,
              title: sl.heading,
            },
            solidPng(width, height),
          );
        if (s.platform === "linkedin")
          await put(
            { name: "carousel.pdf", mime: "application/pdf", role: "pdf", width, height },
            blankPdf(s.slides.length, width, height),
          );
      } else if (s.kind === "video") {
        const { width, height } = parseSize(s.size);
        const seconds = s.scenes.reduce((a, x) => a + x.seconds, 0);
        await put(
          { name: "video.mp4", mime: "video/mp4", role: "video", width, height, seconds },
          Buffer.from("fake mp4"),
        );
        await put({ name: "poster.jpg", mime: "image/jpeg", role: "poster", width, height }, Buffer.from("fake jpg"));
      } else if (s.kind === "clips") {
        for (const [i, c] of s.clips.entries()) {
          await put(
            { name: `clip-${i + 1}.mp4`, mime: "video/mp4", role: "clip", seconds: c.end - c.start, title: c.title },
            Buffer.from("fake mp4"),
          );
          await put(
            { name: `clip-${i + 1}.jpg`, mime: "image/jpeg", role: "poster", title: c.title },
            Buffer.from("fake jpg"),
          );
        }
      } else {
        await put({ name: "captioned.mp4", mime: "video/mp4", role: "video" }, Buffer.from("fake mp4"));
      }
    }
    const ok = problems.length === 0;
    await writeFile(
      path.join(outDir, RESULT_FILE),
      JSON.stringify({ ok, files, took: 0.01, ...(ok ? {} : { error: problems.join("; ") }) }),
    );
    return { exitCode: ok ? 0 : 1, timedOut: false, log: "" };
  }
}
