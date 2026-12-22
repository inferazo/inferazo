import { createHash, randomBytes } from "node:crypto";
import { loadConfig, tenantLogger } from "@inferazo/core";
import { hoursUsedUpMessage, isPaidPlanId } from "@inferazo/core/plans";
import {
  cloudDeskLinks,
  cloudDeskPairCodes,
  cloudDeskRuns,
  logActivity,
  organization,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { signView, viewKey } from "@inferazo/desk";
import { SitePace } from "@inferazo/desk/agent";
import { botCheckOf } from "@inferazo/desk/bot-check";
import { isInfraHost, isInternalName, isNeverAddress, isPrivateAddress, parseAllow } from "@inferazo/desk/hosts";
import { parseRobots, type RobotsRule, robotsAllows } from "@inferazo/desk/robots";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { TenantContext } from "../context";
import { deskHomeName, localDeskRunner as deskRunner, deskVolumeName } from "../desk";
import { deskEgress } from "../desk-egress";
import { assertFullAccess, computerUsage, desktopLimit, entitlements } from "../entitlements";
import { HttpError } from "../http";
import { db } from "../services";

/**
 * Cloud desktops, the Inferazo Cloud side (docs/cloud-desktops.md). A self-hosted install linked to a cloud
 * workspace starts its bots' desktops here, on our desk runner, and drives them over /api/cloud-desk/v1 with its
 * link token. Everything that protects other people is decided HERE, whatever the install asks for:
 *
 *   - who: a linked install whose token hashes to a live link; the workspace must have full access on a plan that
 *     includes cloud desktops (any paid plan, or the Cloud desktops add-on);
 *   - how much: the workspace's computer-hours (one allowance for its own bots and every linked install; minutes of
 *     every run, by the minute), desktops at once (the plan's number, across all links), checked at start and on
 *     every call: a run past the allowance is stopped with a message;
 *   - where: our egress proxy with our floors (never private or internal addresses, never our own services, the
 *     install's deny list on top, a transfer budget), robots.txt and a page-load pace per site on open_url, and no
 *     terminal;
 *   - sends: held steps done through confirmed_action count against a sends-a-day cap per account;
 *   - bot checks: when the screen shows a CAPTCHA or bot check, actions are refused until a person takes over
 *     (an interactive live view), the hand-off the install's own loop does too;
 *   - stopping: Unlink, the workspace's "Stop all cloud desktops" switch, and the operator's CLOUD_DESKS=0.
 * Every pair, start, stop, unlink and kill is in the workspace's activity log.
 */

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const PAIR_MINUTES = 10;
const MAX_SECONDS = 3600;
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_QUOTA_BYTES = 1024 * 1024 * 1024;
const BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
const PAGES_PER_MINUTE = 20;
/** Sends a day per account when the plan says nothing else (the add-on's number). */
const SENDS_PER_DAY = 40;

export interface Link {
  tenantId: string;
  linkId: string;
  name: string;
}

export const cloudDesksOn = () => loadConfig().mode === "saas" && process.env.CLOUD_DESKS !== "0";

function assertOn() {
  if (loadConfig().mode !== "saas") throw new HttpError(404, "Not found");
  if (process.env.CLOUD_DESKS === "0")
    throw new HttpError(503, "Hosted desktops are switched off on app.inferazo.com right now", "cloud_desks_off");
}

async function log(tenantId: string, action: string, targetId: string, detail: Record<string, unknown>, by?: string) {
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: null,
      actorEmail: by ?? "cloud desktops",
      action,
      targetType: "cloud_desk",
      targetId,
      detail,
    }),
  ).catch(() => {});
  tenantLogger(tenantId).info(action, { target_id: targetId });
}

/** Plans that may link installs: every paid plan and the Cloud desktops add-on (plan "desktops"). */
export function planHasCloudDesks(plan: string): boolean {
  return plan === "desktops" || isPaidPlanId(plan);
}

async function assertAccount(tenantId: string) {
  const e = await entitlements(tenantId);
  assertFullAccess(e);
  if (!planHasCloudDesks(e.plan))
    throw new HttpError(
      402,
      `Cloud desktops need a plan: add Cloud desktops (or any paid plan) in Settings → Plan & billing: ${loadConfig().appUrl.replace(/\/+$/, "")}/settings/billing`,
      "cloud_desks_plan",
    );
  return e;
}

// ---------------------------------------------------------------------------------------------------------------
// Pairing (the cloud workspace makes a code; the install trades it for a token)

/** A one-use code, valid 10 minutes, that links one install to this workspace. Owners and admins. */
export async function makePairCode(ctx: TenantContext): Promise<{ code: string; expiresAt: string }> {
  assertOn();
  if (ctx.role !== "owner" && ctx.role !== "admin") throw new HttpError(403, "Only an owner or admin can link servers");
  await assertAccount(ctx.tenantId);
  const raw = randomBytes(5).toString("hex").toUpperCase();
  const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
  const expiresAt = new Date(Date.now() + PAIR_MINUTES * 60_000);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(cloudDeskPairCodes)
      .values({ tenantId: ctx.tenantId, codeHash: sha256(code), createdBy: ctx.userId, expiresAt }),
  );
  await log(ctx.tenantId, "cloud_desk.pair_code", "-", {}, ctx.email);
  return { code, expiresAt: expiresAt.toISOString() };
}

/** The install's side of pairing: a valid code becomes a link and its token (shown once, never stored here). */
export async function pair(body: { code?: unknown; name?: unknown }) {
  assertOn();
  const code = String(body.code ?? "")
    .trim()
    .toUpperCase();
  const name =
    String(body.name ?? "")
      .trim()
      .slice(0, 80) || "Server";
  if (!/^[0-9A-F]{5}-[0-9A-F]{5}$/.test(code)) throw new HttpError(400, "That pair code is not valid", "bad_code");
  const hash = sha256(code);
  const found = (
    await db().execute<{ tenant_id: string }>(sql`select tenant_id from cloud_desk_pair_code_tenant(${hash})`)
  ).rows[0];
  if (!found) throw new HttpError(400, "That pair code is not valid or has expired", "bad_code");
  const tenantId = found.tenant_id;
  await assertAccount(tenantId);
  const token = `izcd_${randomBytes(32).toString("base64url")}`;
  const linkId = crypto.randomUUID();
  const out = await withTenant(db(), tenantId, async (tx) => {
    const used = await tx
      .update(cloudDeskPairCodes)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(cloudDeskPairCodes.tenantId, tenantId),
          eq(cloudDeskPairCodes.codeHash, hash),
          isNull(cloudDeskPairCodes.usedAt),
          sql`${cloudDeskPairCodes.expiresAt} > now()`,
        ),
      )
      .returning({ by: cloudDeskPairCodes.createdBy });
    if (!used[0]) return null;
    await tx
      .insert(cloudDeskLinks)
      .values({ id: linkId, tenantId, name, tokenHash: sha256(token), createdBy: used[0].by });
    const [org] = await tx.select({ name: organization.name }).from(organization).where(eq(organization.id, tenantId));
    return { accountName: org?.name ?? "app.inferazo.com" };
  });
  if (!out) throw new HttpError(400, "That pair code is not valid or has expired", "bad_code");
  await log(tenantId, "cloud_desk.link", linkId, { name });
  return { token, linkId, accountName: out.accountName };
}

/** Bearer token → the live link (401 otherwise). Also the workspace's and the operator's kill switches. */
export async function authLink(req: Request): Promise<Link> {
  assertOn();
  const m = /^Bearer\s+(izcd_[A-Za-z0-9_-]{20,})$/.exec(req.headers.get("authorization") ?? "");
  if (!m?.[1]) throw new HttpError(401, "Not linked", "not_linked");
  const row = (
    await db().execute<{ tenant_id: string; id: string; name: string }>(
      sql`select tenant_id, id, name from cloud_desk_link_by_token(${sha256(m[1])})`,
    )
  ).rows[0];
  if (!row) throw new HttpError(401, "This server is no longer linked to app.inferazo.com", "not_linked");
  const link = { tenantId: row.tenant_id, linkId: row.id, name: row.name };
  const off = await withTenant(db(), link.tenantId, async (tx) => {
    const [s] = await tx
      .select({ off: tenantSettings.cloudDesksOff })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, link.tenantId));
    await tx
      .update(cloudDeskLinks)
      .set({ lastSeenAt: new Date() })
      .where(
        and(
          eq(cloudDeskLinks.tenantId, link.tenantId),
          eq(cloudDeskLinks.id, link.linkId),
          sql`(${cloudDeskLinks.lastSeenAt} is null or ${cloudDeskLinks.lastSeenAt} < now() - interval '1 minute')`,
        ),
      );
    return s?.off === true;
  });
  if (off)
    throw new HttpError(403, "Cloud desktops are stopped for this account (Settings → Plan & billing)", "killed");
  return link;
}

// ---------------------------------------------------------------------------------------------------------------
// Metering

async function openRuns(tenantId: string) {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(cloudDeskRuns)
      .where(and(eq(cloudDeskRuns.tenantId, tenantId), isNull(cloudDeskRuns.endedAt))),
  );
}

async function hoursLeft(tenantId: string) {
  const e = await assertAccount(tenantId);
  const u = await computerUsage(tenantId, e);
  return { e, u };
}

/** What the install shows under Settings → Bot's computer → Desktops. */
export async function linkStatus(link: Link) {
  const { e, u } = await hoursLeft(link.tenantId);
  const running = (await openRuns(link.tenantId)).length;
  return {
    account: link.name,
    plan: e.plan,
    hoursIncluded: u.hours.included,
    hoursTopups: u.hours.topups,
    hoursUsed: +(u.minutes / 60).toFixed(2),
    hoursLeft: u.hours.left,
    exhausted: u.hours.exhausted,
    desktopsAtOnce: await desktopLimit(link.tenantId),
    running,
    billingUrl: `${loadConfig().appUrl.replace(/\/+$/, "")}/settings/billing`,
  };
}

function hoursError(plan: string, u: Awaited<ReturnType<typeof computerUsage>>) {
  return new HttpError(
    402,
    hoursUsedUpMessage(plan, +(u.hours.included + u.hours.topups).toFixed(2), loadConfig().appUrl),
    "computer_hours_used_up",
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Desktops

/** The install's computer key → this side's computer id (one persistent home per linked install and computer). */
export function cloudComputerId(linkId: string, homeKey: string): string {
  return `cd-${sha256(`${linkId}:${homeKey}`).slice(0, 24)}`;
}

const cleanKey = (v: unknown) => {
  const k = String(v ?? "");
  if (!/^[a-z0-9-]{8,80}$/.test(k)) throw new HttpError(400, "Bad computer key");
  return k;
};

const cleanUrl = (v: unknown): string => {
  const s = String(v ?? "about:blank");
  if (s === "about:blank") return s;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "about:blank";
    return siteFloor(u.hostname) ? "about:blank" : u.toString();
  } catch {
    return "about:blank";
  }
};

/** Our floor for a host, whatever the install's settings: never our own services, internal names or addresses. */
export function siteFloor(host: string): string | null {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return "no host";
  if (isInfraHost(h, (process.env.DESK_INFRA_HOSTS ?? "").split(",").filter(Boolean))) return "our own service";
  if (isInternalName(h)) return "an internal name";
  if (/^[\d.]+$/.test(h) || h.includes(":")) {
    if (isNeverAddress(h) || isPrivateAddress(h)) return "a private address";
  }
  return null;
}

const strList = (v: unknown, max: number) => (Array.isArray(v) ? v.map(String).slice(0, max) : []);

export interface StartBody {
  computerKey?: unknown;
  name?: unknown;
  homeUrl?: unknown;
  allow?: unknown;
  deny?: unknown;
  open?: unknown;
  record?: unknown;
  maxSeconds?: unknown;
  downloads?: { maxFileBytes?: unknown; types?: unknown; quotaBytes?: unknown } | null;
  /** Keep the browser profile (sign-ins) in the cloud desktop's home. Off unless the person chose it. */
  keepSignIns?: unknown;
  /** Sites whose cookies the egress proxy lets through (the install's saved logins for this bot). */
  cookieHosts?: unknown;
  homeQuotaBytes?: unknown;
  maintenance?: unknown;
}

export async function startDesk(link: Link, b: StartBody) {
  const { e, u } = await hoursLeft(link.tenantId);
  if (u.hours.exhausted) throw hoursError(e.plan, u);
  const max = (await desktopLimit(link.tenantId)) ?? 2;
  const runs = await openRuns(link.tenantId);
  const homeKey = cleanKey(b.computerKey);
  const computerId = cloudComputerId(link.linkId, homeKey);
  // The same computer again (a new task replaces its desktop): stop the old one first.
  for (const r of runs.filter((r) => r.linkId === link.linkId && r.homeKey === homeKey))
    await endRun(link.tenantId, r, "replaced");
  if (runs.filter((r) => !(r.linkId === link.linkId && r.homeKey === homeKey)).length >= max)
    throw new HttpError(
      409,
      `Your plan runs ${max} cloud desktop${max === 1 ? "" : "s"} at once, and that many are busy: try again when one finishes`,
      "computers_full",
    );
  // The same slot accounting as this server's own bot computers (computer-runtime.ts claimSlotFor): the plan's
  // desktops at once cover a workspace's hosted bots and its linked servers together, and the server's cap applies.
  const slots = await import("../computer-runtime");
  await slots.takeSlot(link.tenantId, `cloud-${computerId}`, "try again when one finishes");
  try {
    return await startClaimed(link, b, { e, homeKey, computerId });
  } finally {
    slots.releaseSlot(link.tenantId, `cloud-${computerId}`);
  }
}

async function startClaimed(
  link: Link,
  b: StartBody,
  { e, homeKey, computerId }: { e: Awaited<ReturnType<typeof hoursLeft>>["e"]; homeKey: string; computerId: string },
) {
  const runner = deskRunner();
  const id = crypto.randomUUID();
  const maintenance = b.maintenance === true;
  const home = deskHomeName(link.tenantId, computerId);
  const cap = (e.limits?.storageGb ?? 1) * 1024 * 1024 * 1024;
  await runner.ensureHome(link.tenantId, home, Math.min(Number(b.homeQuotaBytes) || cap, cap));
  const deny = parseAllow(strList(b.deny, 500));
  const allow = parseAllow(strList(b.allow, 500)).filter((h) => !siteFloor(h.replace(/^\*\./, "")));
  const dl = b.downloads && typeof b.downloads === "object" ? b.downloads : null;
  const maxFileBytes = Math.min(Number(dl?.maxFileBytes) || 0, MAX_FILE_BYTES);
  const types = strList(dl?.types, 50);
  const started = await runner.start({
    tenantId: link.tenantId,
    computerId,
    name: String(b.name ?? "Bot computer").slice(0, 80),
    // Blank until our egress proxy knows this desktop; the page opens below once it does (opened at boot it failed
    // with ERR_TUNNEL_CONNECTION_FAILED and the recording began on that error page).
    homeUrl: "about:blank",
    allow: b.open === false ? allow.flatMap((h) => [`https://${h.replace(/^\*\./, "")}`]) : undefined,
    deny: deny.map((h) => h.replace(/^\*\./, "")).slice(0, 500),
    record: b.record === true,
    maxSeconds: Math.min(Math.max(Number(b.maxSeconds) || 600, 60), MAX_SECONDS),
    downloads:
      dl && maxFileBytes > 0
        ? {
            volume: deskVolumeName(link.tenantId, id),
            maxFileBytes,
            types,
            quotaBytes: Math.min(Number(dl.quotaBytes) || 0, MAX_QUOTA_BYTES),
          }
        : undefined,
    home: { volume: home, profile: b.keepSignIns === true },
    maintenance,
  });
  // Our egress proxy, our floors: the install's site policy on top of them, never internal addresses.
  if (started.ip)
    await egressPut({
      ip: started.ip,
      open: b.open !== false,
      deny,
      allow,
      cookieHosts: b.keepSignIns === true ? parseAllow(strList(b.cookieHosts, 200)) : [],
      internal: false,
      maxFileBytes,
      types,
      budgetBytes: BUDGET_BYTES,
    }).catch(() => null);
  const homeUrl = cleanUrl(b.homeUrl);
  if (homeUrl && homeUrl !== "about:blank" && !maintenance)
    await (await runner.session(started.containerId)).call("open_url", { url: homeUrl }).catch(() => null);
  await withTenant(db(), link.tenantId, (tx) =>
    tx.insert(cloudDeskRuns).values({
      id,
      tenantId: link.tenantId,
      linkId: link.linkId,
      homeKey,
      containerId: started.containerId,
      kind: maintenance ? "maintenance" : "task",
    }),
  );
  await log(link.tenantId, "cloud_desk.start", id, { link: link.name, maintenance });
  return { id };
}

async function egressPut(body: Record<string, unknown>) {
  return (await deskEgress("PUT", "/__desk", body)) !== null;
}

async function runOf(link: Link, id: string) {
  const [r] = await withTenant(db(), link.tenantId, (tx) =>
    tx
      .select()
      .from(cloudDeskRuns)
      .where(
        and(eq(cloudDeskRuns.tenantId, link.tenantId), eq(cloudDeskRuns.id, id), eq(cloudDeskRuns.linkId, link.linkId)),
      ),
  );
  if (!r) throw new HttpError(404, "No such cloud desktop", "no_desk");
  return r;
}

async function liveRun(link: Link, id: string) {
  const r = await runOf(link, id);
  if (r.endedAt || !r.containerId)
    throw new HttpError(409, `This cloud desktop was stopped (${r.endReason ?? "stopped"})`, "desk_ended");
  return { ...r, containerId: r.containerId };
}

async function endRun(tenantId: string, r: typeof cloudDeskRuns.$inferSelect, reason: string) {
  if (r.containerId)
    await deskRunner()
      .stop(r.containerId)
      .catch(() => {});
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(cloudDeskRuns)
      .set({ endedAt: new Date(), endReason: reason })
      .where(and(eq(cloudDeskRuns.tenantId, tenantId), eq(cloudDeskRuns.id, r.id), isNull(cloudDeskRuns.endedAt))),
  );
  await log(tenantId, "cloud_desk.stop", r.id, { reason });
}

export async function stopDesk(link: Link, id: string) {
  const r = await runOf(link, id);
  if (!r.endedAt) await endRun(link.tenantId, r, "stopped");
  return { ok: true };
}

export async function deskRunning(link: Link, id: string) {
  const r = await runOf(link, id);
  return { running: !r.endedAt && !!r.containerId && (await deskRunner().running(r.containerId)) };
}

const g = globalThis as {
  __izCloudPace?: Map<string, SitePace>;
  __izCloudRobots?: Map<string, { at: number; rules: RobotsRule[] }>;
};

async function robotsFor(origin: string): Promise<RobotsRule[]> {
  g.__izCloudRobots ??= new Map();
  const hit = g.__izCloudRobots.get(origin);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.rules;
  let rules: RobotsRule[] = [];
  if (process.env.CLOUD_DESKS_ROBOTS !== "0") {
    try {
      const r = await fetch(`${origin}/robots.txt`, { signal: AbortSignal.timeout(4000), redirect: "follow" });
      if (r.ok) rules = parseRobots((await r.text()).slice(0, 200_000));
    } catch {}
  }
  g.__izCloudRobots.set(origin, { at: Date.now(), rules });
  if (g.__izCloudRobots.size > 2000) g.__izCloudRobots.clear();
  return rules;
}

/** Tools an install may call on a cloud desktop (deskctl's own; no terminal). */
const CALLABLE = new Set([
  "screenshot",
  "click",
  "double_click",
  "type",
  "key",
  "scroll",
  "move",
  "wait",
  "open_url",
  "select",
  "confirmed_action",
  "inspect_step",
  "fill_login",
  "export_session",
  "restore_session",
  "set_file",
  "teach_start",
  "teach_stop",
  "teach_events",
  "page_text",
]);
const ACTS = new Set(["click", "double_click", "type", "key", "select", "confirmed_action", "fill_login"]);

/** One deskctl call on a cloud desktop, after our checks. */
export async function callDesk(link: Link, id: string, b: { tool?: unknown; args?: unknown }) {
  const run = await liveRun(link, id);
  const tool = String(b.tool ?? "");
  const args = (b.args && typeof b.args === "object" ? b.args : {}) as Record<string, unknown>;
  if (tool === "run_command" || tool === "read_output")
    throw new HttpError(403, "The terminal is not available on cloud desktops", "no_terminal");
  if (!CALLABLE.has(tool)) throw new HttpError(400, `Unknown desktop tool ${tool}`);
  // The allowance, on every call: a run past it stops here.
  const { e, u } = await hoursLeft(link.tenantId);
  if (u.hours.exhausted) {
    await endRun(link.tenantId, run, "hours");
    throw hoursError(e.plan, u);
  }
  if (run.botCheck && ACTS.has(tool))
    throw new HttpError(
      409,
      "NEEDS PERSON: a CAPTCHA or bot check is on the screen. A person must take over to get past it.",
      "bot_check",
    );
  // A held step a person (or the review) approved arrives as the step itself with confirmed: true (the gateway's
  // confirmed_action): a send, counted against the sends-a-day cap.
  const send = args.confirmed === true && ACTS.has(tool) && tool !== "fill_login";
  if (tool === "open_url") {
    let u2: URL;
    try {
      u2 = new URL(String(args.url ?? ""));
    } catch {
      throw new HttpError(400, "That is not a web address");
    }
    const floor = siteFloor(u2.hostname);
    if (floor) return { text: `Refused: ${u2.hostname} is ${floor}; cloud desktops never open it.`, isError: true };
    if (!robotsAllows(await robotsFor(u2.origin), `${u2.pathname}${u2.search}`))
      return { text: `Refused: ${u2.hostname}'s robots.txt asks bots not to open ${u2.pathname}.`, isError: true };
    g.__izCloudPace ??= new Map();
    const pace = g.__izCloudPace.get(run.id) ?? new SitePace(PAGES_PER_MINUTE, Date.now);
    g.__izCloudPace.set(run.id, pace);
    const wait = pace.waitFor(u2.hostname);
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 15_000)));
    pace.record(u2.hostname);
  }
  if (send) {
    const cap = e.limits?.sendsPerDay ?? SENDS_PER_DAY;
    const [today] = (
      await withTenant(db(), link.tenantId, (tx) =>
        tx.execute<{ n: number }>(
          sql`select coalesce(sum(sends), 0)::int as n from cloud_desk_runs where tenant_id = ${link.tenantId} and started_at > now() - interval '1 day'`,
        ),
      )
    ).rows;
    if ((today?.n ?? 0) >= cap)
      throw new HttpError(
        429,
        `Cloud desktops on this account sent ${cap} things in the last day, the most a day: try again tomorrow`,
        "sends_cap",
      );
  }
  const reply = await (await deskRunner().session(run.containerId)).call(tool, args);
  const updates: Partial<typeof cloudDeskRuns.$inferInsert> = {};
  if (send && !/^HELD|^Refused/i.test(reply.text)) updates.sends = run.sends + 1;
  if (tool === "screenshot") {
    const check = botCheckOf(reply.text);
    if (check && !run.botCheck) {
      updates.botCheck = true;
      reply.meta = { ...(reply.meta ?? {}), botCheck: check };
    }
  }
  if (Object.keys(updates).length)
    await withTenant(db(), link.tenantId, (tx) =>
      tx
        .update(cloudDeskRuns)
        .set(updates)
        .where(and(eq(cloudDeskRuns.tenantId, link.tenantId), eq(cloudDeskRuns.id, run.id))),
    );
  return reply;
}

/** A live-view link to the cloud desktop (10 minutes). Interactive = a person takes over: clears a bot check. */
export async function viewDesk(link: Link, id: string, interactive: boolean) {
  const run = await liveRun(link, id);
  const token = signView(
    {
      t: link.tenantId,
      c: cloudComputerId(link.linkId, run.homeKey),
      k: run.containerId,
      v: !interactive,
      e: Date.now() + 10 * 60_000,
    },
    viewKey({ DESK_VIEW_SECRET: process.env.DESK_VIEW_SECRET, APP_SECRET: process.env.APP_SECRET }),
  );
  const app = loadConfig().appUrl.replace(/\/+$/, "");
  const base = (process.env.DESK_VIEW_BASE ?? "/desk").replace(/\/+$/, "");
  const abs = /^https?:/.test(base) ? base : `${app}${base}`;
  const wsPath = `${base.replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "")}/${token}/websockify`;
  if (interactive && run.botCheck)
    await withTenant(db(), link.tenantId, (tx) =>
      tx
        .update(cloudDeskRuns)
        .set({ botCheck: false })
        .where(and(eq(cloudDeskRuns.tenantId, link.tenantId), eq(cloudDeskRuns.id, run.id))),
    );
  await log(link.tenantId, interactive ? "cloud_desk.take_over" : "cloud_desk.view", run.id, {});
  return {
    url: `${abs}/${token}/vnc.html?autoconnect=1&resize=scale&reconnect=1&path=${encodeURIComponent(wsPath)}`,
  };
}

export async function deskRecording(link: Link, id: string) {
  const r = await runOf(link, id);
  return r.containerId ? deskRunner().recording(r.containerId) : null;
}

export async function deskStatus(link: Link, id: string, after: number) {
  const r = await liveRun(link, id);
  return deskRunner().status(r.containerId, after);
}

export async function deskUpload(link: Link, id: string, name: string, data: Buffer) {
  const r = await liveRun(link, id);
  if (data.length > MAX_FILE_BYTES) throw new HttpError(413, "That file is too big for a cloud desktop");
  return { path: await deskRunner().putUpload(r.containerId, name, data) };
}

export async function deskHome(link: Link, id: string, op: "size" | "clean") {
  const r = await liveRun(link, id);
  if (op === "size") return { bytes: await deskRunner().homeSize(r.containerId) };
  await deskRunner().homeCleanApps(r.containerId);
  return { ok: true };
}

export async function liveContainer(link: Link, id: string) {
  return (await liveRun(link, id)).containerId;
}

/** Delete one computer's home (the install removed the bot or reset its computer). */
export async function removeHomeOf(link: Link, homeKey: string) {
  const key = cleanKey(homeKey);
  for (const r of (await openRuns(link.tenantId)).filter((r) => r.linkId === link.linkId && r.homeKey === key))
    await endRun(link.tenantId, r, "stopped");
  await deskRunner()
    .removeHome(deskHomeName(link.tenantId, cloudComputerId(link.linkId, key)))
    .catch(() => {});
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// The cloud workspace's side: links, unlink, kill switch

async function homesOf(tenantId: string, linkId: string): Promise<string[]> {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .selectDistinct({ k: cloudDeskRuns.homeKey })
      .from(cloudDeskRuns)
      .where(and(eq(cloudDeskRuns.tenantId, tenantId), eq(cloudDeskRuns.linkId, linkId))),
  );
  return rows.map((r) => r.k);
}

/** Unlink an install: its token stops working, its desktops stop and their homes are deleted. */
export async function unlink(tenantId: string, linkId: string, by: string) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(cloudDeskLinks)
      .set({ revokedAt: new Date() })
      .where(
        and(eq(cloudDeskLinks.tenantId, tenantId), eq(cloudDeskLinks.id, linkId), isNull(cloudDeskLinks.revokedAt)),
      ),
  );
  for (const r of (await openRuns(tenantId)).filter((r) => r.linkId === linkId)) await endRun(tenantId, r, "unlinked");
  for (const k of await homesOf(tenantId, linkId))
    await deskRunner()
      .removeHome(deskHomeName(tenantId, cloudComputerId(linkId, k)))
      .catch(() => {});
  await log(tenantId, "cloud_desk.unlink", linkId, {}, by);
  return { ok: true };
}

export async function unlinkByCloud(ctx: TenantContext, linkId: string) {
  if (ctx.role !== "owner" && ctx.role !== "admin") throw new HttpError(403, "Only an owner or admin can unlink");
  return unlink(ctx.tenantId, linkId, ctx.email);
}

/** The workspace's kill switch: stop every cloud desktop now and refuse new ones until switched back. */
export async function setKill(ctx: TenantContext, off: boolean) {
  if (ctx.role !== "owner" && ctx.role !== "admin") throw new HttpError(403, "Only an owner or admin can do this");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.update(tenantSettings).set({ cloudDesksOff: off }).where(eq(tenantSettings.tenantId, ctx.tenantId)),
  );
  if (off) for (const r of await openRuns(ctx.tenantId)) await endRun(ctx.tenantId, r, "killed");
  await log(ctx.tenantId, off ? "cloud_desk.kill" : "cloud_desk.resume", "-", {}, ctx.email);
  return { off };
}

/** Settings → Plan & billing → Linked servers. */
export async function linksOverview(ctx: TenantContext) {
  if (!cloudDesksOn()) return { available: false as const };
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const links = await tx
      .select({
        id: cloudDeskLinks.id,
        name: cloudDeskLinks.name,
        createdAt: cloudDeskLinks.createdAt,
        lastSeenAt: cloudDeskLinks.lastSeenAt,
      })
      .from(cloudDeskLinks)
      .where(and(eq(cloudDeskLinks.tenantId, ctx.tenantId), isNull(cloudDeskLinks.revokedAt)));
    const running = await tx
      .select({ linkId: cloudDeskRuns.linkId })
      .from(cloudDeskRuns)
      .where(and(eq(cloudDeskRuns.tenantId, ctx.tenantId), isNull(cloudDeskRuns.endedAt)));
    const [s] = await tx
      .select({ off: tenantSettings.cloudDesksOff, plan: tenantSettings.plan })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    return {
      available: true as const,
      included: planHasCloudDesks(s?.plan ?? "trial"),
      off: s?.off === true,
      links: links.map((l) => ({ ...l, running: running.filter((r) => r.linkId === l.id).length })),
    };
  });
}

/** Runs whose desktop is gone, or past their time, are ended (the billing loop). */
export async function sweepCloudDesks(): Promise<number> {
  if (!cloudDesksOn()) return 0;
  const rows = (
    await db().execute<{ tenant_id: string; id: string }>(sql`select tenant_id, id from cloud_desk_open_runs()`)
  ).rows;
  let n = 0;
  for (const row of rows) {
    const [r] = await withTenant(db(), row.tenant_id, (tx) =>
      tx
        .select()
        .from(cloudDeskRuns)
        .where(and(eq(cloudDeskRuns.tenantId, row.tenant_id), eq(cloudDeskRuns.id, row.id))),
    );
    if (!r || r.endedAt) continue;
    const old = Date.now() - r.startedAt.getTime() > (MAX_SECONDS + 300) * 1000;
    const gone = !r.containerId || !(await deskRunner().running(r.containerId));
    if (old || gone) {
      await endRun(row.tenant_id, r, old ? "time" : "lost");
      n++;
    }
  }
  return n;
}
