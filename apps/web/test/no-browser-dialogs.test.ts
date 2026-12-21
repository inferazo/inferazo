/**
 * The product never uses the browser's own dialogs (window.alert / confirm / prompt): they look foreign, block the
 * page and can be switched off by the browser. Use askConfirm / askText / showToast from lib/in-page-dialog.tsx or
 * an inline message. Biome's noRestrictedGlobals catches bare `confirm(`; this also catches `window.confirm(`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const web = fileURLToPath(new URL("..", import.meta.url));

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "test") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(tsx?|jsx?|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

// A call, not a word in a string or comment: `confirm(`, `window.confirm(`, `globalThis.alert (`.
const call = /(^|[^\w.$"'`])((window|globalThis|self)\.)?(alert|confirm|prompt)\s*\(/;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("no browser dialogs in the web app", () => {
  it("app/, lib/ and public/ never call alert, confirm or prompt", () => {
    const bad: string[] = [];
    for (const dir of ["app", "lib", "public"]) {
      for (const f of files(join(web, dir))) {
        stripComments(readFileSync(f, "utf8"))
          .split("\n")
          .forEach((line, i) => {
            if (call.test(line)) bad.push(`${relative(web, f)}:${i + 1}: ${line.trim()}`);
          });
      }
    }
    expect(bad).toEqual([]);
  });

  it("the check itself catches the usual spellings", () => {
    for (const s of [
      'if (!confirm("x")) return;',
      "window.confirm(t)",
      "alert('hi')",
      "const v = window.prompt(q, d);",
    ])
      expect(call.test(s), s).toBe(true);
    for (const s of ["askConfirm({ message })", "confirmSwitchOff(id, ask)", "showAlert(x)", "o.prompt(x)"])
      expect(call.test(s), s).toBe(false);
  });
});
