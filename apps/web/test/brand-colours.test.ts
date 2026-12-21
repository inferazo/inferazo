import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The lilac koala brand (Dec 2026): the tokens in globals.css keep WCAG AA text contrast, and no orange is left in
 * the app's own brand (the old #ffb547 / #ff5a36 read like Rakazo's #F9770F). Bot colours (lib/bot-avatar.ts) are the
 * person's choice and are not checked here.
 */
const css = readFileSync(path.join(__dirname, "../app/globals.css"), "utf8");
const root = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
const light = css.slice(css.indexOf(':root[data-theme="light"] {'));
const tok = (block: string, name: string) => {
  const m = block.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"));
  if (!m?.[1]) throw new Error(`no --${name}`);
  return m[1];
};
const lum = (hex: string) => {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

describe("brand colours", () => {
  it("dark theme accent, gradient, hover and pressed carry a #121212 label at 4.5:1 or more", () => {
    for (const t of ["am", "brand-a", "brand-b", "brand-hover", "brand-press"]) {
      expect(ratio(tok(root, t), "#121212")).toBeGreaterThanOrEqual(4.5);
    }
    expect(tok(root, "am").toLowerCase()).toBe("#a8a2e6");
  });
  it("light theme accent and the deep shade read on white; the user bubble fallback carries white text", () => {
    expect(ratio(tok(light, "am"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(ratio(tok(root, "brand-deep"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(ratio(tok(root, "ask-me"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });
  it("danger and warning tokens read on both themes", () => {
    for (const t of ["rd", "warn"]) {
      expect(ratio(tok(root, t), "#121212")).toBeGreaterThanOrEqual(4.5);
      expect(ratio(tok(light, t), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("the old orange brand colours are gone from the stylesheet and the logo files", () => {
    const logo = readFileSync(path.join(__dirname, "../public/logo.svg"), "utf8");
    const icon = readFileSync(path.join(__dirname, "../app/icon.svg"), "utf8");
    for (const s of [css, logo, icon]) expect(s).not.toMatch(/#ffb547|#ff5a36|#86613b/i);
  });
});
