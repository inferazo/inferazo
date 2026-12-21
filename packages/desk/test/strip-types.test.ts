import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The desk proxy and the egress proxy run in the web image as plain `node file.ts` (type stripping, no build), so
// every file they load must avoid syntax Node cannot strip (parameter properties, enums, namespaces). Vitest's
// transform accepts those, so this loads them the way production does.
const root = path.resolve(import.meta.dirname, "../../..");
describe("files run with Node's type stripping", () => {
  for (const f of ["packages/desk/src/proxy.ts", "packages/desk/src/egress.ts", "packages/desk/src/agent.ts"]) {
    it(f, () => {
      const out = execFileSync(
        process.execPath,
        ["-e", `import(${JSON.stringify(path.join(root, f))}).then(()=>console.log("loaded"))`],
        {
          encoding: "utf8",
        },
      );
      expect(out.trim()).toBe("loaded");
    });
  }
});
