/**
 * The bot terminal on an agent computer (run_command / read_output): limits, and which commands wait for a person.
 *
 * Commands run inside the bot's own desktop through the fixed wrapper infra/desk/desk-run (Landlock: TCP only to the
 * egress proxy, so the same allow-list decides; no access to the browser's profile, DevTools or screen), as the desk
 * user, for at most 120 seconds. These rules are the second guard, for a bot's honest mistakes: a person approves
 * package installs, recursive or large deletes, anything that sends data out, and whatever the admin's "always ask"
 * patterns match. They read the command text, so a bot that writes a script and runs it is not stopped by them; the
 * network and file limits above are what hold in that case.
 */

export const TERMINAL_LIMITS = {
  /** Longest a command may run. */
  maxTimeoutS: 120,
  defaultTimeoutS: 30,
  /** Output shown to the bot or a person per call; read_output pages through the rest. */
  shownBytes: 64 * 1024,
  /** Output kept per command (beyond this it is counted, not kept). */
  keptBytes: 1024 * 1024,
  /** Commands whose output is kept per session (oldest dropped). */
  keptCommands: 30,
  maxCommandChars: 16384,
} as const;

export const TERMINAL_CWDS = ["/home/desk/Downloads", "/tmp/term"] as const;

/** A working folder the wrapper accepts (relative paths are inside Downloads). */
export function terminalCwd(raw: unknown): string | null {
  const D = TERMINAL_CWDS[0];
  let v = typeof raw === "string" ? raw.trim() : "";
  // models name the downloads folder many ways: "downloads", "~/Downloads", "~", "./statements"
  v = v.replace(/^(~\/downloads|~|\/?downloads|\.)(?=\/|$)/i, D);
  const p = !v ? D : v.startsWith("/") ? v : `${D}/${v}`;
  const parts = p.split("/");
  if (parts.includes("..") || p.includes("\0")) return null;
  const clean = p.replace(/\/+$/, "") || "/";
  return TERMINAL_CWDS.some((r) => clean === r || clean.startsWith(`${r}/`)) ? clean : null;
}

interface Rule {
  why: string;
  re: RegExp;
}

// Command-word boundary: start, or after ; & | ( ` $( newline, optionally after sudo/env/xargs/time/nohup.
const W = String.raw`(?:^|[;&|(\`\n]|\$\()\s*(?:(?:sudo|env|nohup|time|xargs|command|exec|nice)\s+(?:-\S+\s+)*)*`;

const RULES: Rule[] = [
  {
    why: "installs software",
    re: new RegExp(
      [
        String.raw`${W}(?:apt|apt-get|aptitude)\s+(?:-\S+\s+)*(?:install|reinstall|upgrade|dist-upgrade|full-upgrade|build-dep)\b`,
        String.raw`${W}dpkg\s+(?:-\S+\s+)*(?:-i|--install|--unpack)\b`,
        String.raw`${W}(?:pip|pip3|pipx|python3?\s+-m\s+pip)\s+(?:-\S+\s+)*install\b`,
        String.raw`${W}(?:uv|uvx)\s+(?:pip\s+install|add|tool\s+install|sync)\b`,
        String.raw`${W}(?:poetry|pdm|pipenv|rye|hatch)\s+(?:add|install)\b`,
        String.raw`${W}(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+)*(?:install|i|add|ci|link)\b`,
        String.raw`${W}(?:npx|pnpx|bunx|yarn\s+dlx|pnpm\s+dlx)\b`,
        String.raw`${W}(?:gem|cargo|conda|mamba|micromamba|brew|snap|flatpak|apk|yum|dnf|zypper|pacman|nix-env|cpan|cpanm)\s+(?:-\S+\s+)*(?:install|add|-S|-i)\b`,
        String.raw`${W}go\s+(?:install|get)\b`,
        String.raw`${W}(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b`,
        String.raw`${W}(?:R|Rscript)\b[^\n]*install\.packages`,
      ].join("|"),
      "i",
    ),
  },
  {
    why: "deletes recursively or many files",
    re: new RegExp(
      [
        String.raw`${W}rm\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b`,
        String.raw`${W}rm\s+[^\n;&|]*[*?]`,
        String.raw`${W}rm(?:\s+-\S+)*(?:\s+[^\s;&|-]\S*){6,}`,
        String.raw`${W}(?:rmdir|shred|wipe|srm)\b`,
        String.raw`${W}find\b[^\n;&|]*\s(?:-delete\b|-exec\s+rm\b|-execdir\s+rm\b)`,
        String.raw`${W}(?:truncate|dd)\b[^\n]*(?:of=|-s\s*0)`,
        String.raw`${W}git\s+clean\b`,
        String.raw`>\s*/home/desk/Downloads/?\s*$`,
      ].join("|"),
      "i",
    ),
  },
  {
    why: "sends data out",
    re: new RegExp(
      [
        String.raw`${W}curl\b[^\n;&|]*\s(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file|--json|-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE))\b`,
        String.raw`${W}curl\b[^\n;&|]*\s-[a-zA-Z]*[dFT]\b`,
        String.raw`${W}wget\b[^\n;&|]*\s--(?:post-data|post-file|body-data|body-file|method)\b`,
        String.raw`${W}(?:http|https|xh|httpie)\s+(?:-\S+\s+)*(?:POST|PUT|PATCH|DELETE)\b`,
        String.raw`${W}(?:scp|sftp|ftp|lftp|rsync|ssh|rclone|s3cmd|smbclient|tftp)\b`,
        String.raw`${W}(?:nc|ncat|netcat|socat|telnet|openssl\s+s_client)\b`,
        String.raw`${W}aws\s+s3\s+(?:cp|mv|sync)\b`,
        String.raw`${W}gsutil\s+(?:cp|mv|rsync)\b`,
        String.raw`${W}git\s+(?:push|send-email|remote\s+add)\b`,
        String.raw`${W}(?:mail|mailx|sendmail|mutt|swaks|msmtp)\b`,
        String.raw`${W}(?:twine\s+upload|npm\s+publish|pnpm\s+publish|yarn\s+publish|cargo\s+publish|gem\s+push|docker\s+push)\b`,
        String.raw`\b(?:requests|httpx|urllib3?|aiohttp)\.(?:post|put|patch|delete|request)\s*\(`,
        String.raw`\burlopen\s*\([^)]*data\s*=`,
        String.raw`\bfetch\s*\([^)]*method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)`,
        String.raw`/dev/(?:tcp|udp)/`,
      ].join("|"),
      "i",
    ),
  },
];

/** Admin patterns: plain text matched anywhere (case-insensitive), or /regex/ (flags i). Bad regexes are ignored. */
export function cleanAlwaysAsk(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split("\n") : [];
  const out: string[] = [];
  for (const x of list) {
    const v = String(x ?? "").trim();
    if (!v || v.length > 300 || out.includes(v)) continue;
    if (/^\/.+\/i?$/.test(v)) {
      try {
        new RegExp(v.replace(/^\/|\/i?$/g, ""), "i");
      } catch {
        continue;
      }
    }
    out.push(v);
    if (out.length >= 200) break;
  }
  return out;
}

function matchesAdmin(cmd: string, pattern: string): boolean {
  if (/^\/.+\/i?$/.test(pattern)) {
    try {
      return new RegExp(pattern.replace(/^\/|\/i?$/g, ""), "i").test(cmd);
    } catch {
      return false;
    }
  }
  return cmd.toLowerCase().includes(pattern.toLowerCase());
}

/** Why a person must approve this command first, or null when the bot may run it straight away. */
export function commandNeedsApproval(cmd: string, alwaysAsk: string[] = []): string | null {
  const c = cmd.replace(/\\\n/g, " ");
  for (const r of RULES) if (r.re.test(c)) return r.why;
  const hit = alwaysAsk.find((p) => matchesAdmin(c, p));
  return hit ? `matches the admin's "always ask" rule ${hit}` : null;
}

/** One step's text for the step log and activity: the command only, never its output. */
export function commandSummary(cmd: string): string {
  const one = cmd.replace(/\s+/g, " ").trim();
  return one.length > 300 ? `${one.slice(0, 297)}...` : one;
}
