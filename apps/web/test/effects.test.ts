import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * An effect written as `useEffect(() => expr, deps)` returns expr to React as its cleanup. When expr is not a
 * function (Chrome's scrollIntoView now returns a Promise) React throws on the next run and the page shows
 * "This page couldn't load": the Ask page did exactly that after its first answer (17 Dec 2026).
 */
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (n === "node_modules" || n === ".next") return [];
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(n) ? [p] : [];
  });
}

describe("React effects", () => {
  it("never return the value of an expression-bodied arrow", () => {
    const bad = [...sources(path.join(root, "app")), ...sources(path.join(root, "lib"))].filter((f) =>
      /useEffect\(\s*\(\)\s*=>\s*[^{\s]/.test(readFileSync(f, "utf8")),
    );
    expect(bad.map((f) => path.relative(root, f))).toEqual([]);
  });
});
