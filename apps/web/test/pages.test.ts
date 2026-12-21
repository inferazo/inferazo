import { describe, expect, it } from "vitest";
import { chartsFromMarkdown } from "../lib/report-view";
import { extractHtml, FRAME_CSP, frameHtml, frameResponse } from "../lib/server/pages";

describe("built page frame", () => {
  it("sandboxes the document and allows no network", () => {
    const d = Object.fromEntries(FRAME_CSP.split("; ").map((x) => [x.split(" ")[0], x]));
    expect(d.sandbox).toBe("sandbox allow-scripts");
    expect(FRAME_CSP).not.toContain("allow-same-origin");
    expect(FRAME_CSP).not.toContain("allow-top-navigation");
    expect(FRAME_CSP).not.toContain("allow-forms");
    expect(d["default-src"]).toBe("default-src 'none'");
    expect(d["connect-src"]).toBe("connect-src 'none'");
    expect(d["form-action"]).toBe("form-action 'none'");
    expect(d["frame-ancestors"]).toBe("frame-ancestors 'self'");
    expect(FRAME_CSP).not.toMatch(/https?:/);
  });

  it("serves it with the CSP and no-sniff headers", async () => {
    const r = frameResponse("<html><head></head><body>x</body></html>", { a: 1 });
    expect(r.headers.get("content-security-policy")).toBe(FRAME_CSP);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await r.text()).toContain('window.PAGE_DATA = {"a":1}');
  });

  it("can't be broken out of by its data", () => {
    const html = frameHtml("<html><head><title>t</title></head></html>", { s: "</script><script>alert(1)</script>" });
    expect(html).not.toContain("</script><script>alert");
    expect(html.indexOf("PAGE_DATA")).toBeLessThan(html.indexOf("<title>"));
  });

  it("takes the HTML document out of a reply", () => {
    expect(extractHtml("Here:\n```html\n<!doctype html><html><body>hi</body></html>\n```")).toBe(
      "<!doctype html><html><body>hi</body></html>",
    );
    expect(extractHtml("<html><body>x</body></html>")).toBe("<html><body>x</body></html>");
    expect(extractHtml("Sorry, I can't.")).toBeNull();
    expect(extractHtml("```html\n<div>half</div>\n```")).toBeNull();
  });
});

describe("charts from report tables", () => {
  it("charts the first numeric column of a table", () => {
    const md = [
      "# Sales",
      "",
      "| Region | Sales (KES) | Note |",
      "|---|---:|---|",
      "| Nairobi | 1,200,000 | up |",
      "| Mombasa | 800,000 | flat |",
      "| Kisumu | (50,000) | refund |",
    ].join("\n");
    const [c] = chartsFromMarkdown(md);
    expect(c?.series).toBe("Sales (KES)");
    expect(c?.rows).toEqual([
      { name: "Nairobi", value: 1200000 },
      { name: "Mombasa", value: 800000 },
      { name: "Kisumu", value: -50000 },
    ]);
  });

  it("skips tables without numbers or with one row", () => {
    expect(chartsFromMarkdown("| a | b |\n|---|---|\n| x | y |\n| z | w |")).toEqual([]);
    expect(chartsFromMarkdown("| a | b |\n|---|---|\n| x | 1 |")).toEqual([]);
    expect(chartsFromMarkdown("No tables here.")).toEqual([]);
  });
});
