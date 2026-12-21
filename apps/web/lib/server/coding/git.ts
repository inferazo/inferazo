import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Git on the web process's side of the sandbox wall. The agent only ever sees the work tree; the repository's
 * .git directory lives next to it, outside the container mount (clone --separate-git-dir), and every command
 * here passes --git-dir and --work-tree explicitly, so a .git file or folder the agent writes is ignored. Hooks,
 * fsmonitor and other config the work tree could influence are switched off for every call.
 *
 * The token reaches git only through GIT_CONFIG_* environment variables (http.extraHeader) of each command:
 * never in a URL, a command line, the repository config or the container.
 *
 * Pushes go only to a new inferazo/<slug> branch: assertAgentBranch refuses the default branch, main, master and
 * anything else, and pushes are never forced.
 */
export type Provider = "github" | "gitlab" | "gitea" | "git";

export interface GitAuth {
  provider: Provider;
  token?: string | null;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr = "",
  ) {
    super(message);
  }
}

const SAFE_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "credential.helper=",
  "-c",
  "commit.gpgsign=false",
];

/** http.extraHeader for the provider: Basic auth with the token as password (GitHub x-access-token, GitLab oauth2). */
export function authHeader(a: GitAuth): string | null {
  if (!a.token) return null;
  const user = a.provider === "github" ? "x-access-token" : a.provider === "gitlab" ? "oauth2" : "inferazo";
  return `Authorization: Basic ${Buffer.from(`${user}:${a.token}`).toString("base64")}`;
}

export function gitEnv(a?: GitAuth): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Inferazo coding agent",
    GIT_AUTHOR_EMAIL: "coding-agent@inferazo.local",
    GIT_COMMITTER_NAME: "Inferazo coding agent",
    GIT_COMMITTER_EMAIL: "coding-agent@inferazo.local",
  };
  const h = a ? authHeader(a) : null;
  if (h) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = h;
  }
  return env;
}

export function git(args: string[], opts: { cwd?: string; auth?: GitAuth; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.GIT_BIN ?? "git",
      [...SAFE_CONFIG, ...args],
      {
        cwd: opts.cwd,
        env: gitEnv(opts.auth) as NodeJS.ProcessEnv,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
      (err: Error | null, stdout: string, stderr: string) => {
        if (err) {
          // Never echo a header back: scrub anything that looks like it.
          const msg = String(stderr || err.message).replace(/Authorization: \S+ \S+/g, "Authorization: ***");
          reject(new GitError(`git ${args[0]} failed: ${msg.trim().slice(0, 400)}`, msg));
        } else resolve(stdout);
      },
    );
  });
}

export interface Checkout {
  /** The folder the agent sees (mounted at /work). */
  work: string;
  /** The repository itself; never mounted into the sandbox. */
  gitDir: string;
}

export function checkoutPaths(root: string): Checkout {
  return { work: path.join(root, "work"), gitDir: path.join(root, "repo.git") };
}

const wt = (c: Checkout) => [`--git-dir=${c.gitDir}`, `--work-tree=${c.work}`];

/** Clone one branch; returns the base commit. */
export async function cloneRepo(url: string, branch: string, root: string, auth: GitAuth): Promise<string> {
  const c = checkoutPaths(root);
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await git(
    ["clone", "--no-tags", "--single-branch", "--branch", branch, `--separate-git-dir=${c.gitDir}`, "--", url, c.work],
    { auth, timeoutMs: 300_000 },
  );
  return (await git([...wt(c), "rev-parse", "HEAD"])).trim();
}

/** The default branch the remote reports (HEAD), for connecting a repository. */
export async function remoteDefaultBranch(url: string, auth: GitAuth): Promise<string> {
  const out = await git(["ls-remote", "--symref", "--", url, "HEAD"], { auth, timeoutMs: 30_000 });
  const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(out);
  if (!m?.[1]) throw new GitError("The repository has no default branch yet");
  return m[1];
}

export interface DiffResult {
  diff: string;
  stats: { files: number; added: number; removed: number };
  truncated: boolean;
}

const MAX_DIFF = 400_000;

/** Everything the agent changed since the base commit, new files included. */
export async function workDiff(c: Checkout, baseSha: string): Promise<DiffResult> {
  await git([...wt(c), "add", "-A"]);
  const numstat = await git([...wt(c), "diff", "--cached", "--numstat", baseSha]);
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const l of numstat.split("\n").filter(Boolean)) {
    const [a, r] = l.split("\t");
    files++;
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  const full = await git([...wt(c), "diff", "--cached", "--no-color", "--no-ext-diff", baseSha]);
  return {
    diff: full.length > MAX_DIFF ? full.slice(0, MAX_DIFF) : full,
    stats: { files, added, removed },
    truncated: full.length > MAX_DIFF,
  };
}

const PROTECTED = new Set(["main", "master", "trunk", "develop", "production", "release"]);

/** Only inferazo/<slug> branches; never the default branch or a usual long-lived name. */
export function assertAgentBranch(branch: string, defaultBranch: string): void {
  if (!/^inferazo\/[a-z0-9][a-z0-9._-]{0,80}$/.test(branch) || branch.includes("..")) {
    throw new GitError(`Refusing to push ${branch}: the agent only pushes new inferazo/ branches`);
  }
  if (branch === defaultBranch || PROTECTED.has(branch)) {
    throw new GitError(`Refusing to push ${branch}: that is a protected branch`);
  }
}

export function branchSlug(title: string, id: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `inferazo/${s || "task"}-${id.slice(0, 6).toLowerCase()}`;
}

/**
 * Commit the agent's changes and push them as a NEW branch. The refspec names the branch explicitly, there is no
 * --force and no "+" in the refspec, so an existing branch of the same name makes the push fail instead of being
 * overwritten. Returns the pushed commit.
 */
export async function commitAndPush(opts: {
  checkout: Checkout;
  url: string;
  auth: GitAuth;
  branch: string;
  defaultBranch: string;
  message: string;
}): Promise<string> {
  assertAgentBranch(opts.branch, opts.defaultBranch);
  const c = opts.checkout;
  await git([...wt(c), "add", "-A"]);
  await git([...wt(c), "commit", "--no-verify", "-m", opts.message]);
  const sha = (await git([...wt(c), "rev-parse", "HEAD"])).trim();
  const existing = await git(["ls-remote", "--heads", "--", opts.url, opts.branch], {
    auth: opts.auth,
    timeoutMs: 30_000,
  });
  if (existing.trim()) throw new GitError(`Branch ${opts.branch} already exists on the remote; nothing was pushed`);
  await git([...wt(c), "push", "--no-verify", "--", opts.url, `${sha}:refs/heads/${opts.branch}`], {
    auth: opts.auth,
    timeoutMs: 300_000,
  });
  return sha;
}
