/**
 * Headless Chromium (Playwright, Apache-2.0) for turning template pages into pictures, PDF pages and video frames.
 * Pages are our own templates with escaped text; they are opened from the job's scratch folder and every request
 * that isn't a local file or inline data is refused, so a page can't reach anything even where the container
 * would allow it. Chromium's own sandbox is off because the container (no network, read-only root, no
 * capabilities, uid 65534) is the sandbox and has no user namespaces to give it.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";

export async function launch(): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  return chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--font-render-hinting=none",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-domain-reliability",
      "--no-first-run",
      "--mute-audio",
    ],
  });
}

export async function openPage(b: Browser, width: number, height: number): Promise<Page> {
  const ctx = await b.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    javaScriptEnabled: true,
    offline: true,
  });
  const page = await ctx.newPage();
  await page.route("**/*", (r) => {
    const u = r.request().url();
    return u.startsWith("file:") || u.startsWith("data:") ? r.continue() : r.abort();
  });
  return page;
}

/** Write a page into the work folder and open it (file: pages may show file: pictures from the job). */
export async function show(page: Page, workDir: string, name: string, html: string): Promise<void> {
  const file = path.join(workDir, name);
  await writeFile(file, html, "utf8");
  await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => (i.complete ? null : i.decode().catch(() => null))));
  });
  await fit(page);
}

/**
 * Shrink headings and text that overflow their slide, a few percent at a time, until everything fits. Heading
 * sizes in the template are a good first guess; long words and other scripts can still overflow.
 */
export async function fit(page: Page): Promise<void> {
  await page.evaluate(() => {
    const roots = [...document.querySelectorAll<HTMLElement>(".page")];
    for (const root of roots) {
      const main = root.querySelector<HTMLElement>(".main");
      const onpic = root.querySelector<HTMLElement>(".onpic");
      const top = root.getBoundingClientRect().top;
      // Overflow of the text block only: pictures (and their zoom/blur copies) may overflow the page on purpose.
      const over = () =>
        (main ? main.scrollHeight > main.clientHeight + 2 : false) ||
        (onpic ? onpic.getBoundingClientRect().top < top + 40 : false) ||
        [...root.querySelectorAll<HTMLElement>(".fit")].some((e) => e.scrollWidth > e.clientWidth + 2);
      for (let i = 0; i < 40 && over(); i++) {
        for (const el of root.querySelectorAll<HTMLElement>(".fit, ul.points li, ol.steps li")) {
          const fs = Number.parseFloat(getComputedStyle(el).fontSize);
          if (fs > 18) el.style.fontSize = `${Math.round(fs * 0.94)}px`;
        }
      }
    }
  });
}
