/**
 * Entry point of the render container (infra/media-render): `node main.ts [in] [out]`, defaults /in and /out.
 * Exits 0 when result.json says ok, 1 otherwise. A deadline (RENDER_DEADLINE_S, default 570 s, inside the web app's
 * 10-minute cap) ends a run that hangs.
 */
import { renderJob } from "./index.ts";

const [inDir = "/in", outDir = "/out"] = process.argv.slice(2);
const deadline = Number(process.env.RENDER_DEADLINE_S ?? 570) * 1000;
const timer = setTimeout(() => {
  console.error("render: deadline reached");
  process.exit(2);
}, deadline);
timer.unref();

renderJob(inDir, outDir, process.env.RENDER_WORK_DIR || "/tmp/work")
  .then((r) => {
    console.log(JSON.stringify({ ok: r.ok, files: r.files.length, took: r.took, error: r.error }));
    process.exit(r.ok ? 0 : 1);
  })
  .catch((e) => {
    console.error(`render: ${(e as Error).message}`);
    process.exit(1);
  });
