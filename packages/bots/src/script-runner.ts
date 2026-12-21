/**
 * Runs one skill script inside the bot sandbox (called by the runner only when it is in the sandbox container: no
 * network but the broker, read-only root, nobody user, small /tmp). The skill's files are written to a fresh folder
 * under /tmp and the entry point runs with this same node, a stripped environment, a 60-second limit and capped
 * output. What a script could reach is what the bot itself can reach: the broker, which still checks every tool call
 * against the bot's scopes, caps and approvals.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LocalScript } from "./types";

export const SCRIPT_TIMEOUT_MS = 60_000;
export const SCRIPT_OUTPUT_CHARS = 12_000;

const safeRel = (p: string) => {
  const parts = p.split("/").filter((x) => x && x !== ".");
  return parts.length && !parts.some((x) => x === "..") && !p.startsWith("/") ? parts.join("/") : null;
};

export async function runSkillScript(
  s: LocalScript,
  opts: { timeoutMs?: number; root?: string } = {},
): Promise<string> {
  const dir = await mkdtemp(path.join(opts.root ?? tmpdir(), "skill-"));
  try {
    for (const f of s.files) {
      const rel = safeRel(f.path);
      if (!rel) continue;
      const dest = path.join(dir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.from(f.b64, "base64"));
    }
    const entry = safeRel(s.entry);
    if (!entry) return "Not run: bad script path.";
    return await new Promise<string>((resolve) => {
      const child = execFile(
        process.execPath,
        ["--disallow-code-generation-from-strings", path.join(dir, entry), ...s.args],
        {
          cwd: dir,
          env: { HOME: dir, PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
          timeout: opts.timeoutMs ?? SCRIPT_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          killSignal: "SIGKILL",
        },
        (err, stdout, stderr) => {
          const cut = (t: string) =>
            t.length > SCRIPT_OUTPUT_CHARS ? `${t.slice(0, SCRIPT_OUTPUT_CHARS)}\n… (cut)` : t;
          const timedOut = err && (err as { killed?: boolean }).killed;
          const code = err ? ((err as { code?: number | string }).code ?? 1) : 0;
          const parts = [
            timedOut
              ? `The script was stopped after ${(opts.timeoutMs ?? SCRIPT_TIMEOUT_MS) / 1000} seconds.`
              : `Exit code ${code}.`,
            stdout ? `Output:\n${cut(String(stdout))}` : "No output.",
            stderr ? `Errors:\n${cut(String(stderr))}` : "",
          ];
          resolve(parts.filter(Boolean).join("\n"));
        },
      );
      child.stdin?.end(s.stdin ?? "");
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
