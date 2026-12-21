import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { carouselPages, carouselPrintHtml } from "../html.ts";
import type { OutputFile, RenderJob } from "../job.ts";
import { type CarouselSpec, parseSize } from "../schema.ts";
import { fit, launch, openPage, show } from "./browser.ts";

export function assetUrls(job: RenderJob, inDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, i] of Object.entries(job.inputs)) {
    if (i.kind === "image") out[id] = pathToFileURL(path.join(inDir, i.file)).href;
  }
  return out;
}

/** Each slide as a PNG at the carousel's size, plus (for LinkedIn) one PDF with a page per slide. */
export async function renderCarousel(
  job: RenderJob,
  inDir: string,
  outDir: string,
  work: string,
): Promise<OutputFile[]> {
  const spec = job.spec as CarouselSpec;
  const { width, height } = parseSize(spec.size);
  const assets = assetUrls(job, inDir);
  const files: OutputFile[] = [];
  const b = await launch();
  try {
    const page = await openPage(b, width, height);
    const pages = carouselPages(spec, job.brand, { assets });
    for (const [i, html] of pages.entries()) {
      await show(page, work, `slide-${i + 1}.html`, html);
      const name = `slide-${String(i + 1).padStart(2, "0")}.png`;
      await page.screenshot({ path: path.join(outDir, name), type: "png", clip: { x: 0, y: 0, width, height } });
      files.push({
        name,
        mime: "image/png",
        bytes: (await stat(path.join(outDir, name))).size,
        role: "slide",
        width,
        height,
        title: spec.slides[i]?.heading,
      });
    }
    if (spec.platform === "linkedin") {
      const file = path.join(work, "print.html");
      await writeFile(file, carouselPrintHtml(spec, job.brand, { assets }), "utf8");
      await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await fit(page);
      const pdf = await page.pdf({ width: `${width}px`, height: `${height}px`, printBackground: true, pageRanges: "" });
      await writeFile(path.join(outDir, "carousel.pdf"), pdf);
      files.push({ name: "carousel.pdf", mime: "application/pdf", bytes: pdf.length, role: "pdf", width, height });
    }
  } finally {
    await b.close();
  }
  return files;
}
