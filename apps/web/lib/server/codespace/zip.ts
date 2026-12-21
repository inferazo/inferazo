import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";

/**
 * An uploaded zip becomes a project's files. Limits: CODE_WS_ZIP_MB compressed (20 MB), 200 MB and 5,000 files
 * unpacked. Refused or skipped: absolute paths, "..", backslashes, symlinks (zip entries are written as plain files
 * only), .git folders, node_modules, .venv and macOS metadata. A single top folder is unwrapped.
 */
export class ZipError extends Error {}

export const zipLimitBytes = () => Number(process.env.CODE_WS_ZIP_MB ?? 20) * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;
const MAX_FILES = 5000;

const SKIP = /(^|\/)(\.git|node_modules|\.venv|__MACOSX|__pycache__)(\/|$)|(^|\/)\.DS_Store$/;

export function zipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.length > zipLimitBytes()) throw new ZipError(`The zip is larger than ${zipLimitBytes() / 1024 / 1024} MB`);
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new ZipError("That is not a zip file");
  let total = 0;
  let count = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (f.name.endsWith("/") || SKIP.test(f.name)) return false;
        count++;
        total += f.originalSize;
        if (count > MAX_FILES) throw new ZipError(`The zip has more than ${MAX_FILES} files`);
        if (total > MAX_TOTAL) throw new ZipError("The zip unpacks to more than 200 MB");
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ZipError) throw e;
    throw new ZipError("The zip could not be read");
  }
  const out = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(files)) {
    const n = name.replace(/^\.\//, "");
    const parts = n.split("/");
    if (
      !n ||
      n.startsWith("/") ||
      n.includes("\\") ||
      /^[A-Za-z]:/.test(n) ||
      parts.some((p) => p === ".." || p === "")
    )
      throw new ZipError(`The zip has an unsafe path: ${n.slice(0, 80)}`);
    out.set(n, data);
  }
  if (!out.size) throw new ZipError("The zip is empty");
  // Unwrap one top folder ("my-app/...").
  const tops = new Set([...out.keys()].map((k) => k.split("/")[0]));
  if (tops.size === 1 && [...out.keys()].every((k) => k.includes("/"))) {
    const top = [...tops][0] ?? "";
    const unwrapped = new Map<string, Uint8Array>();
    for (const [k, v] of out) unwrapped.set(k.slice(top.length + 1), v);
    return unwrapped;
  }
  return out;
}

export async function writeEntries(dir: string, entries: Map<string, Uint8Array>): Promise<void> {
  for (const [rel, data] of entries) {
    const abs = path.join(dir, rel);
    if (!abs.startsWith(dir + path.sep)) throw new ZipError(`The zip has an unsafe path: ${rel.slice(0, 80)}`);
    await mkdir(path.dirname(abs), { recursive: true, mode: 0o777 });
    await writeFile(abs, data, { mode: 0o666 });
  }
}
