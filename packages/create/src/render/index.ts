/**
 * The render step, as the render container runs it (main.ts) and as the local runner (developers, tests) runs it:
 * read job.json from the in folder, check the spec again, make the files into the out folder, write result.json.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { JOB_FILE, type OutputFile, RESULT_FILE, type RenderJob, type RenderResult } from "../job.ts";
import { assertSpec } from "../schema.ts";

export async function renderJob(inDir: string, outDir: string, workDir: string): Promise<RenderResult> {
  const t0 = Date.now();
  let files: OutputFile[] = [];
  let result: RenderResult;
  try {
    const job = JSON.parse(await readFile(path.join(inDir, JOB_FILE), "utf8")) as RenderJob;
    if (job.version !== 1) throw new Error("unknown job version");
    assertSpec(job.spec);
    for (const i of Object.values(job.inputs)) {
      const rel = path.normalize(i.file);
      if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("an input is outside the job folder");
    }
    await mkdir(workDir, { recursive: true });
    if (job.spec.kind === "carousel") {
      const { renderCarousel } = await import("./carousel.ts");
      files = await renderCarousel(job, inDir, outDir, workDir);
    } else if (job.spec.kind === "video") {
      const { renderVideo } = await import("./video.ts");
      files = await renderVideo(job, inDir, outDir, workDir);
    } else {
      const { renderFromRecording } = await import("./recording.ts");
      files = await renderFromRecording(job, inDir, outDir, workDir);
    }
    result = { ok: true, files, took: (Date.now() - t0) / 1000 };
  } catch (e) {
    result = {
      ok: false,
      files,
      error: String((e as Error)?.message ?? e).slice(0, 1000),
      took: (Date.now() - t0) / 1000,
    };
  }
  await writeFile(path.join(outDir, RESULT_FILE), JSON.stringify(result), "utf8");
  return result;
}
