// Builds the app's own pages (server chooser, desktop settings, approval card) into ui/dist: plain TypeScript
// bundled by esbuild, no framework, so the installer stays small. The server's UI is not here: the window loads it
// from the server.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
const out = path.join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [path.join(root, "src", "main.ts"), path.join(root, "src", "approve.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2022",
  outdir: out,
  logLevel: "warning",
});
for (const f of ["index.html", "approve.html", "style.css"]) copyFileSync(path.join(root, f), path.join(out, f));
console.log(`ui built in ${out}`);
