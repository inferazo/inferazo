import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { helpFile } from "@/lib/help";

/**
 * Where docs/ is on this machine: HELP_DOCS_DIR if set; else beside the app (the web image copies docs/ to
 * /app/docs and the server runs from /app/apps/web; in development the working directory is apps/web or the
 * repository root).
 */
function docsDir(): string | null {
  const cwd = process.cwd();
  const tries = [process.env.HELP_DOCS_DIR, path.join(cwd, "../../docs"), path.join(cwd, "docs")];
  for (const d of tries) if (d && existsSync(path.join(d, "README.md"))) return d;
  return null;
}

/** One help page's Markdown, or null when there is no such page. Reads only files helpFile() allows. */
export async function readHelp(slug: string[] | undefined): Promise<{ file: string; markdown: string } | null> {
  const file = helpFile(slug);
  const dir = docsDir();
  if (!file || !dir) return null;
  try {
    return { file, markdown: await readFile(path.join(dir, file), "utf8") };
  } catch {
    return null;
  }
}
