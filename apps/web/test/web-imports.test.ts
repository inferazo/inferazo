import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The root "@inferazo/bots" entry re-exports the sandbox and the pi runner. Pulled into the web bundle, pi-ai's
// env-api-keys module (`import(specifier)` with a computed name) made Next log "Cannot find module as expression is too
// dynamic" three times whenever a page loaded it (seen on Ask → Code, 18 Dec 2026). The web app and the packages it
// bundles import the light subpaths instead (@inferazo/bots/web, /cron, /schedule, ...).
const repo = path.join(import.meta.dirname, "../../..");
const roots = ["apps/web/app", "apps/web/lib", "apps/web/components", "packages/data/src"];

function files(dir: string): string[] {
  let out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) out = out.concat(files(p));
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

describe("web bundle imports", () => {
  it("never imports the root @inferazo/bots entry or pi directly", () => {
    const bad: string[] = [];
    for (const r of roots) {
      for (const f of files(path.join(repo, r))) {
        const src = readFileSync(f, "utf8");
        // Value imports only: `import type` is erased and bundles nothing.
        if (/import\s+(?!type\s)[^;]*?from\s+"(@inferazo\/bots(\/runner)?|@mariozechner\/[^"]+)"/.test(src)) {
          bad.push(path.relative(repo, f));
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
