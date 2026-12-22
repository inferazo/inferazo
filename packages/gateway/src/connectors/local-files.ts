import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { clampLimit, FILES_TOOLS, fileResult, json, MAX_DOWNLOAD_BYTES, requireString } from "./tools";

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  csv: "text/csv",
};
const mimeFor = (p: string) => MIME[path.extname(p).slice(1).toLowerCase()] ?? "application/octet-stream";

/**
 * A folder on the server, read-only: a local directory or a network share (SMB/NFS) mounted into the
 * container on-prem (see infra/docker-compose.onprem.yml, OFFICE_FILES_DIR). The admin may only pick a folder
 * under FILES_ALLOWED_ROOTS (colon-separated, default /mnt/office). Never offered on Inferazo Cloud.
 *
 * config: { root }
 */
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|html?|log|ini|ya?ml|eml|rtf)$/i;
const MAX_READ = 200_000;
const MAX_WALK = 5_000;
const MAX_GREP_BYTES = 1_000_000;

export function allowedRoots(env: Record<string, string | undefined>): string[] {
  return (env.FILES_ALLOWED_ROOTS ?? "/mnt/office")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

/** Resolves the configured root and checks it sits inside an allowed root (after following symlinks). */
export async function checkRoot(root: unknown, env: Record<string, string | undefined>): Promise<string> {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("Folder must be an absolute path");
  let real: string;
  try {
    real = await realpath(root);
  } catch {
    throw new Error(`Folder ${root} does not exist on this server`);
  }
  const ok = await Promise.all(
    allowedRoots(env).map(async (r) => {
      const rr = await realpath(r).catch(() => r);
      return real === rr || real.startsWith(rr + path.sep);
    }),
  );
  if (!ok.some(Boolean))
    throw new Error(`Folder must be inside ${allowedRoots(env).join(" or ")} (FILES_ALLOWED_ROOTS)`);
  if (!(await stat(real)).isDirectory()) throw new Error(`${root} is not a folder`);
  return real;
}

class LocalFiles implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}

  async listTools() {
    return FILES_TOOLS;
  }

  private root?: string;
  private async base(): Promise<string> {
    if (this.d.mode === "saas") throw new Error("Server folders are not available on app.inferazo.com");
    this.root ??= await checkRoot(this.d.config.root, this.d.env);
    return this.root;
  }

  /** Maps a path relative to the root to an absolute one, refusing anything that leaves the root. */
  private async inside(rel: string | undefined): Promise<string> {
    const root = await this.base();
    const full = path.resolve(root, `.${path.sep}${(rel ?? "").replace(/^[/\\]+/, "")}`);
    const real = await realpath(full).catch(() => {
      throw new Error(`No such file or folder: ${rel}`);
    });
    if (real !== root && !real.startsWith(root + path.sep)) throw new Error("That path is outside the shared folder");
    return real;
  }

  private rel(abs: string): string {
    return path
      .relative(this.root ?? "", abs)
      .split(path.sep)
      .join("/");
  }

  private async *walk(dir: string, budget: { n: number }): AsyncGenerator<string> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (budget.n-- <= 0) return;
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) yield* this.walk(p, budget);
      else if (e.isFile()) yield p;
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_files": {
        const dir = await this.inside(typeof args.folder === "string" ? args.folder : "");
        const limit = clampLimit(args.limit, 50, 200);
        const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => !e.name.startsWith("."));
        const out = [];
        for (const e of entries.slice(0, limit)) {
          const p = path.join(dir, e.name);
          const s = await stat(p).catch(() => null);
          out.push({
            id: this.rel(p),
            name: e.name,
            type: e.isDirectory() ? "folder" : "file",
            size: e.isDirectory() ? undefined : s?.size,
            modified: s?.mtime.toISOString(),
          });
        }
        return json(out);
      }
      case "search_files": {
        const q = requireString(args, "query").toLowerCase();
        const limit = clampLimit(args.limit, 20);
        const root = await this.base();
        const hits: { id: string; name: string; match: "name" | "text" }[] = [];
        for await (const f of this.walk(root, { n: MAX_WALK })) {
          if (hits.length >= limit) break;
          const base = path.basename(f);
          if (base.toLowerCase().includes(q)) {
            hits.push({ id: this.rel(f), name: base, match: "name" });
            continue;
          }
          if (!TEXT_EXT.test(base)) continue;
          const s = await stat(f).catch(() => null);
          if (!s || s.size > MAX_GREP_BYTES) continue;
          const fh = await open(f, "r");
          try {
            const buf = Buffer.alloc(s.size);
            await fh.read(buf, 0, s.size, 0);
            if (buf.toString("utf8").toLowerCase().includes(q))
              hits.push({ id: this.rel(f), name: base, match: "text" });
          } finally {
            await fh.close();
          }
        }
        return json(hits);
      }
      case "read_file": {
        const p = await this.inside(requireString(args, "file"));
        const s = await stat(p);
        if (s.isDirectory()) throw new Error("That is a folder: use list_files");
        const name = path.basename(p);
        if (!TEXT_EXT.test(name)) {
          return json({
            name,
            size: s.size,
            text: null,
            note: "Not a text file. Add it to Documents to search inside it (PDF, Word and scans are read there).",
          });
        }
        const n = Math.min(s.size, MAX_READ);
        const fh = await open(p, "r");
        try {
          const buf = Buffer.alloc(n);
          await fh.read(buf, 0, n, 0);
          return json({ name, size: s.size, text: buf.toString("utf8"), truncated: s.size > MAX_READ });
        } finally {
          await fh.close();
        }
      }
      case "download_file": {
        const p = await this.inside(requireString(args, "file"));
        const s = await stat(p);
        if (s.isDirectory()) throw new Error("That is a folder: use list_files");
        if (s.size > MAX_DOWNLOAD_BYTES) throw new Error(`${path.basename(p)} is larger than 10 MB`);
        return fileResult(path.basename(p), mimeFor(p), await readFile(p));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const localFilesConnector: BuiltinFactory = (d) => new LocalFiles(d);
