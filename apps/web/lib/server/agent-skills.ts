/**
 * Skills in the web app: who may add which kind, imports (upload, GitHub, Claude Code folders) and the GitHub fetch.
 *
 * GitHub imports are fetched by this server, through a fixed allow-list (api.github.com for the file list,
 * raw.githubusercontent.com for the files), with every resolved address checked to be public, no redirects, and
 * size caps. Nothing fetched is run: scripts are stored and only ever run inside a bot's sandbox.
 */
import { lookup } from "node:dns/promises";
import net from "node:net";
import {
  getBot,
  type NewSkill,
  SKILL_LIMITS,
  type SkillDraft,
  SkillError,
  type SkillRow,
  skillsFromFileMap,
  type ZipImport,
} from "@inferazo/bots/web";
import { logActivity, type SkillScope, type Tx } from "@inferazo/db";
import { isPrivateAddress } from "./codespace/egress";
import type { TenantContext } from "./context";
import { HttpError } from "./http";

export const isAdminRole = (ctx: Pick<TenantContext, "role">) => ctx.role === "owner" || ctx.role === "admin";

/** Where a new skill goes, checked against the person's role. */
export async function skillPlace(
  tx: Tx,
  ctx: TenantContext,
  input: { scope?: unknown; botId?: unknown },
): Promise<Pick<NewSkill, "scope" | "ownerUserId" | "botId">> {
  const scope = String(input.scope ?? "personal") as SkillScope;
  if (scope === "personal") return { scope, ownerUserId: ctx.userId, botId: null };
  if (!isAdminRole(ctx)) throw new HttpError(403, "Only workspace admins can add workspace or bot skills", "forbidden");
  if (scope === "workspace") return { scope, ownerUserId: null, botId: null };
  if (scope === "bot") {
    const botId = String(input.botId ?? "");
    if (!botId || !(await getBot(tx, ctx.tenantId, botId))) throw new HttpError(404, "No such bot");
    return { scope, ownerUserId: null, botId };
  }
  throw new HttpError(400, "scope must be personal, workspace or bot");
}

/** May this person change or delete this skill? Their own, or (admins) any but other people's own. */
export function canChangeSkill(ctx: TenantContext, row: SkillRow): boolean {
  if (row.scope === "personal") return row.ownerUserId === ctx.userId;
  return isAdminRole(ctx);
}

/** May this person see this skill? */
export function canSeeSkill(ctx: TenantContext, row: SkillRow): boolean {
  return row.scope !== "personal" || row.ownerUserId === ctx.userId;
}

/** The list form of a skill (files as names and sizes only). */
export function skillView(row: SkillRow, ctx: TenantContext) {
  return {
    id: row.id,
    scope: row.scope,
    botId: row.botId,
    packId: row.packId,
    name: row.name,
    description: row.description,
    status: row.status,
    origin: row.origin,
    scan: row.scan,
    files: row.files.map((f) => ({ path: f.path, size: f.size })),
    mine: row.ownerUserId === ctx.userId,
    canChange: canChangeSkill(ctx, row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function logSkill(
  tx: Tx,
  ctx: TenantContext,
  action: "skill.create" | "skill.update" | "skill.delete" | "skill.import" | "skill.toggle",
  targetId: string,
  detail: Record<string, unknown>,
) {
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action,
    targetType: "skill",
    targetId,
    detail,
  });
}

export function skillErr(e: unknown): never {
  if (e instanceof SkillError) throw new HttpError(422, e.message, "skill_invalid");
  throw e;
}

// ---------- GitHub ----------

export const GITHUB_HOSTS = ["api.github.com", "raw.githubusercontent.com"] as const;

export interface GithubRef {
  owner: string;
  repo: string;
  ref: string | null;
  path: string;
}

/**
 * github.com/<owner>/<repo>[/tree|blob/<ref>/<path>]. A path to SKILL.md means its folder. Only public github.com
 * addresses are taken.
 */
export function parseGithubUrl(raw: string): GithubRef {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "Paste a github.com address, e.g. https://github.com/owner/repo/tree/main/skills/name");
  }
  if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "github.com" || u.username || u.port)
    throw new HttpError(400, "Only https://github.com addresses can be imported");
  const parts = u.pathname.split("/").filter(Boolean);
  const [owner, repo] = parts;
  const ok = (s: string | undefined) => !!s && /^[A-Za-z0-9_.-]{1,100}$/.test(s) && s !== "." && s !== "..";
  if (!ok(owner) || !ok(repo)) throw new HttpError(400, "That is not a GitHub repository address");
  let ref: string | null = null;
  let path = "";
  if (parts[2] === "tree" || parts[2] === "blob") {
    ref = parts[3] ?? null;
    path = parts.slice(4).join("/");
  }
  if (/(^|\/)SKILL\.md$/i.test(path)) path = path.replace(/\/?SKILL\.md$/i, "");
  if (path.split("/").some((x) => x === "..")) throw new HttpError(400, "Bad path");
  if (ref && !/^[A-Za-z0-9_./-]{1,200}$/.test(ref)) throw new HttpError(400, "Bad branch or tag");
  return { owner: owner!, repo: repo!.replace(/\.git$/, ""), ref, path };
}

export interface GithubFetchOptions {
  fetch?: typeof fetch;
  /** Test hook: resolve a host to addresses (default: DNS). */
  resolve?: (host: string) => Promise<string[]>;
  /** Test hook: where api.github.com and raw.githubusercontent.com really are. */
  bases?: { api: string; raw: string };
}

async function resolveAll(host: string): Promise<string[]> {
  if (net.isIP(host)) return [host];
  return (await lookup(host, { all: true })).map((a) => a.address);
}

/** One GET to an allow-listed GitHub host: public address only, no redirects, a size cap and a time limit. */
async function guardedGet(url: string, o: GithubFetchOptions, maxBytes: number): Promise<Uint8Array> {
  const u = new URL(url);
  if (!o.bases) {
    if (u.protocol !== "https:" || !(GITHUB_HOSTS as readonly string[]).includes(u.hostname))
      throw new HttpError(400, `${u.hostname} is not on the allow-list for skill imports`);
    const ips = await (o.resolve ?? resolveAll)(u.hostname).catch(() => []);
    if (!ips.length) throw new HttpError(502, `${u.hostname} does not resolve from this server`);
    if (ips.some(isPrivateAddress)) throw new HttpError(400, `${u.hostname} resolves to a private address`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await (o.fetch ?? fetch)(url, {
      redirect: "manual",
      signal: ctrl.signal,
      headers: { accept: "application/vnd.github+json", "user-agent": "inferazo-skill-import" },
    });
    if (res.status === 404) throw new HttpError(404, "Not found on GitHub (is the repository public?)");
    if (res.status === 403 || res.status === 429)
      throw new HttpError(429, "GitHub refused for now (rate limit). Try again later or upload a .zip");
    if (!res.ok) throw new HttpError(502, `GitHub answered ${res.status}`);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > maxBytes) throw new SkillError(`A file is larger than ${Math.round(maxBytes / 1024)} KB`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new SkillError(`A file is larger than ${Math.round(maxBytes / 1024)} KB`);
    return buf;
  } catch (e) {
    if (e instanceof HttpError || e instanceof SkillError) throw e;
    throw new HttpError(502, `Could not reach GitHub: ${(e as Error).message.slice(0, 120)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The skills in a public GitHub folder: the repository's file list (one API call), then only the files under the
 * folder, each fetched from raw.githubusercontent.com. Returns the same shape as a zip import.
 */
export async function skillsFromGithub(
  raw: string,
  o: GithubFetchOptions = {},
): Promise<ZipImport & { source: GithubRef }> {
  const g = parseGithubUrl(raw);
  const api = o.bases?.api ?? "https://api.github.com";
  const rawBase = o.bases?.raw ?? "https://raw.githubusercontent.com";
  const dec = new TextDecoder();
  let ref = g.ref;
  if (!ref) {
    const info = JSON.parse(dec.decode(await guardedGet(`${api}/repos/${g.owner}/${g.repo}`, o, 512 * 1024)));
    ref = String(info.default_branch ?? "main");
  }
  const tree = JSON.parse(
    dec.decode(
      await guardedGet(
        `${api}/repos/${g.owner}/${g.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        o,
        8 * 1024 * 1024,
      ),
    ),
  ) as { tree?: { path: string; type: string; size?: number }[]; truncated?: boolean };
  const prefix = g.path ? `${g.path.replace(/\/+$/, "")}/` : "";
  const blobs = (tree.tree ?? []).filter((t) => t.type === "blob" && t.path.startsWith(prefix));
  if (!blobs.some((b) => /(^|\/)SKILL\.md$/i.test(b.path)))
    throw new SkillError(
      tree.truncated
        ? "The repository is too large to list; link the skill's own folder"
        : "No SKILL.md in that folder",
    );
  // Only folders that hold a SKILL.md (and what is under them) are fetched.
  const roots = blobs.filter((b) => /(^|\/)SKILL\.md$/i.test(b.path)).map((b) => b.path.slice(0, -"SKILL.md".length));
  const wanted = blobs.filter((b) => roots.some((r) => b.path.startsWith(r)));
  if (wanted.length > SKILL_LIMITS.files * 10)
    throw new SkillError("Too many files in that folder; link one skill's folder");
  const files: Record<string, Uint8Array> = {};
  const skipped: string[] = [];
  let total = 0;
  for (const b of wanted) {
    const rel = b.path.slice(prefix.length);
    if ((b.size ?? 0) > SKILL_LIMITS.fileBytes) {
      skipped.push(rel);
      continue;
    }
    const path = b.path.split("/").map(encodeURIComponent).join("/");
    const bytes = await guardedGet(
      `${rawBase}/${g.owner}/${g.repo}/${encodeURIComponent(ref)}/${path}`,
      o,
      SKILL_LIMITS.fileBytes,
    );
    total += bytes.length;
    if (total > SKILL_LIMITS.zipBytes) throw new SkillError("That folder is larger than 10 MB");
    files[rel] = bytes;
  }
  return { ...skillsFromFileMap(files, skipped), source: { ...g, ref } };
}

/** Save drafts as new skills, collecting per-skill refusals (e.g. a name already taken). */
export async function saveImported(
  tx: Tx,
  ctx: TenantContext,
  drafts: SkillDraft[],
  place: Pick<NewSkill, "scope" | "ownerUserId" | "botId">,
  origin: NewSkill["origin"],
  insert: (tx: Tx, tenantId: string, d: SkillDraft, s: NewSkill) => Promise<SkillRow>,
): Promise<{ saved: SkillRow[]; refused: { folder: string; reason: string }[] }> {
  const saved: SkillRow[] = [];
  const refused: { folder: string; reason: string }[] = [];
  for (const d of drafts) {
    try {
      const row = await insert(tx, ctx.tenantId, d, { ...place, origin, createdBy: ctx.userId });
      saved.push(row);
      await logSkill(tx, ctx, "skill.import", row.id, {
        name: row.name,
        skillScope: row.scope,
        origin: origin.kind,
        url: origin.url,
      });
    } catch (e) {
      if (!(e instanceof SkillError)) throw e;
      refused.push({ folder: d.name, reason: e.message });
    }
  }
  return { saved, refused };
}

/**
 * One public file on GitHub (a bot file or a SKILL.md): github.com/<o>/<r>/blob/<ref>/<path> or a
 * raw.githubusercontent.com address, fetched from raw.githubusercontent.com through the same guard (512 KB).
 */
export async function githubFile(raw: string, o: GithubFetchOptions = {}): Promise<{ text: string; name: string }> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "Paste a github.com file address");
  }
  let owner: string;
  let repo: string;
  let ref: string;
  let path: string;
  if (u.hostname === "raw.githubusercontent.com" && u.protocol === "https:") {
    const p = u.pathname.split("/").filter(Boolean);
    [owner = "", repo = "", ref = ""] = p;
    path = p.slice(3).join("/");
  } else {
    const g = parseGithubUrl(raw);
    if (!g.ref || !/\/blob\//.test(u.pathname))
      throw new HttpError(400, "Link one file (a github.com/.../blob/... address)");
    ({ owner, repo, ref } = { owner: g.owner, repo: g.repo, ref: g.ref });
    path = u.pathname.split("/").filter(Boolean).slice(4).join("/");
  }
  const ok = (s: string) => /^[A-Za-z0-9_.-]{1,100}$/.test(s) && s !== "..";
  if (!ok(owner) || !ok(repo) || !ref || !path || path.split("/").some((x) => x === ".."))
    throw new HttpError(400, "That is not a GitHub file address");
  const base = o.bases?.raw ?? "https://raw.githubusercontent.com";
  const enc = path.split("/").map(encodeURIComponent).join("/");
  const bytes = await guardedGet(`${base}/${owner}/${repo}/${encodeURIComponent(ref)}/${enc}`, o, 512 * 1024);
  return { text: new TextDecoder().decode(bytes), name: path.split("/").pop() ?? "file" };
}
