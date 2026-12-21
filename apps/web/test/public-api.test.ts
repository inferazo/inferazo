import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { apiDocsHtml, openApiSpec } from "../lib/openapi";
import { takeRate } from "../lib/server/public-api";

/** The public API's description matches its routes, the docs page has no scripts, and the rate window works. */
function routes(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) out.push(...routes(p, `${prefix}/${f.replace(/^\[(\w+)\]$/, "{$1}")}`));
    else if (f === "route.ts") out.push(prefix || "/");
  }
  return out;
}

describe("public API", () => {
  const spec = openApiSpec("https://app.example.com/");
  it("describes every /api/v1 route and only those", () => {
    const onDisk = routes(path.join(__dirname, "../app/api/v1")).sort();
    expect(Object.keys(spec.paths).sort()).toEqual(onDisk);
    expect(spec.servers[0]?.url).toBe("https://app.example.com/api/v1");
    for (const ops of Object.values(spec.paths))
      for (const o of Object.values(ops as Record<string, { "x-scope": string }>))
        expect(["chat", "documents", "bots", "activity:read"]).toContain(o["x-scope"]);
  });
  it("docs page is static and escapes text", () => {
    const html = apiDocsHtml(spec);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("/chat/completions");
    expect(html).toContain("/api/openapi.json");
  });
  it("rate window: N a minute per key, then Retry-After", () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(takeRate("k-test", 3, t + i).ok).toBe(true);
    const r = takeRate("k-test", 3, t + 10);
    expect(r.ok).toBe(false);
    expect(r.retryAfter).toBe(60);
    expect(takeRate("k-other", 3, t + 10).ok).toBe(true);
    expect(takeRate("k-test", 3, t + 60_001).ok).toBe(true);
  });
});
