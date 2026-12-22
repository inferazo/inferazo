import { loadConfig } from "@inferazo/core";
import { bots, logActivity, withTenant } from "@inferazo/db";
import { DEMO_HOST } from "@inferazo/desk/demo-tasks";
import { cleanTypes, DEFAULT_DOWNLOAD_TYPES, DOWNLOAD_LIMITS, FILE_TYPES } from "@inferazo/desk/file-types";
import { denyProblem, hostAllowed, parseAllow, policyAllows, type SitePolicy, siteProblem } from "@inferazo/desk/hosts";
import { cleanAlwaysAsk } from "@inferazo/desk/terminal";
import { and, eq, inArray } from "drizzle-orm";
import { SEND_LIMITS } from "../send-limit-defaults";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { entitlements } from "./entitlements";
import { getFeature, setFeature } from "./features";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Settings → Bot's computer (was Ask → Computers) an admin sets, in both modes (feature "computers"):
 *
 *   sites            "open" (the open web, as Grok Bot's computer: any public site but the deny list) or "list" (only
 *                    the allow-list). Inferazo Cloud is always open; an install is open unless its admin chose a
 *                    list (an install that saved an allow-list before 18 Dec 2026 keeps "list" until changed).
 *   deny             sites the desktop never opens, open web or not (any name, *.wildcard or address). Our own
 *                    services and the app's own host are always refused besides (hosts.ts INFRA_HOSTS, APP_URL).
 *   allow            sites the desktop may open in "list" mode: host names and *.wildcards, no length limit. Hosted
 *                    trial: public hosts only (no private or internal names or addresses, none of our own services);
 *                    the egress proxy checks the addresses again when the desktop connects. On an install, internal
 *                    names and private addresses too once "Allow internal sites" is ticked. The demo portal is always
 *                    open.
 *   allowInternal    on-prem only (refused in the trial).
 *   maxFileMb        largest download: 100 MB by default; at most 500 MB in the trial, 20 GB on an install.
 *   types            file types that may be downloaded (file-types.ts): PDF, CSV, Excel, Word, text, PNG, JPEG, ZIP
 *                    by default; DICOM and NIfTI only when ticked (the Clinic pack ticks DICOM).
 *   libraryQuotaGb   the workspace's Library storage limit (saved downloads and uploaded files): fixed at 1 GB in the
 *                    trial; 100 GB by default on an install, up to 100,000 GB.
 *   terminalBots     bots whose Terminal switch is on (run_command, read_output in their desktop). Off by default,
 *                    in both modes; the gateway refuses the tools for any other bot.
 *   alwaysAsk        the admin's own "always ask" patterns for terminal commands (text, or /regex/), on top of the
 *                    fixed rules (installs, recursive or large deletes, sending data out).
 *   sendsPerDay      sends through a bot's computer (posts, messages, comments, contact forms, follows, connection
 *                    requests: every step that sends to other people) per bot per day: 40 on an install (up to
 *                    1000), 10 on Inferazo Cloud (an admin may lower it, not raise it). send-limits.ts.
 *   sendsPerTargetDay  sends to one target (the page's host and path) per bot per day: 3 (at most 20; trial 3).
 *   pagesPerSiteMinute page loads per site per minute a bot makes on its own; past it the bot waits: 20 on an
 *                    install (up to 120), 10 in the trial.
 *
 * Every save is in the activity log (computer.settings: what changed, never the list itself beyond its length).
 */
export interface ComputerSettings {
  sites: "open" | "list";
  deny: string[];
  allow: string[];
  allowInternal: boolean;
  maxFileMb: number;
  types: string[];
  libraryQuotaGb: number;
  terminalBots: string[];
  alwaysAsk: string[];
  sendsPerDay: number;
  sendsPerTargetDay: number;
  pagesPerSiteMinute: number;
}

export { SEND_LIMITS };

type LimitKey = keyof (typeof SEND_LIMITS)["saas"];

/**
 * Inferazo Cloud's allow-list before an admin sets one: none. Since 18 Dec 2026 the trial's computers open the
 * public web (sites "open"), minus private addresses, our own services and the deny list; the list is unused there.
 */
export const TRIAL_ALLOW: string[] = [];
export const TRIAL_LIBRARY_GB = 1;
export const ONPREM_LIBRARY_GB = 100;

const saas = () => loadConfig().mode === "saas";
export const infraHosts = () =>
  (process.env.DESK_INFRA_HOSTS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** What the workspace's Inferazo Cloud plan allows here (null = the trial's or an install's fixed numbers). */
export interface PlanCaps {
  sendsPerDay: number;
  libraryGb: number;
}

/** The plan's caps for a hosted workspace on a paid plan; null in the trial and on an install. */
export async function planCaps(tenantId: string): Promise<PlanCaps | null> {
  if (!saas()) return null;
  const e = await entitlements(tenantId);
  if (!e.limits || e.plan === "trial") return null;
  return { sendsPerDay: e.limits.sendsPerDay, libraryGb: e.limits.storageGb };
}

export function settingsFrom(
  config: Partial<ComputerSettings> & Record<string, unknown>,
  trial = saas(),
  plan: PlanCaps | null = null,
): ComputerSettings {
  const max = Number(config.maxFileMb);
  const cap = trial ? DOWNLOAD_LIMITS.trialMaxMb : DOWNLOAD_LIMITS.onpremMaxMb;
  const quota = Number(config.libraryQuotaGb);
  const allow = Array.isArray(config.allow) ? config.allow.map(String) : trial ? [...TRIAL_ALLOW] : [];
  return {
    sites: trial
      ? "open"
      : config.sites === "list" || config.sites === "open"
        ? config.sites
        : allow.length
          ? "list"
          : "open",
    deny: Array.isArray(config.deny)
      ? config.deny.map((x) => String(x).trim().toLowerCase()).filter((x) => x && !denyProblem(x))
      : [],
    allow,
    allowInternal: !trial && config.allowInternal === true,
    maxFileMb: Number.isFinite(max) && max > 0 ? Math.min(max, cap) : DOWNLOAD_LIMITS.defaultMb,
    types: config.types === undefined ? [...DEFAULT_DOWNLOAD_TYPES] : cleanTypes(config.types),
    libraryQuotaGb: plan
      ? plan.libraryGb
      : trial
        ? TRIAL_LIBRARY_GB
        : Number.isFinite(quota) && quota > 0
          ? quota
          : ONPREM_LIBRARY_GB,
    terminalBots: Array.isArray(config.terminalBots) ? config.terminalBots.map(String) : [],
    alwaysAsk: cleanAlwaysAsk(config.alwaysAsk ?? []),
    sendsPerDay: plan
      ? sendsOnPlan(config.sendsPerDay, plan.sendsPerDay)
      : limitOf(config.sendsPerDay, "sendsPerDay", trial),
    sendsPerTargetDay: limitOf(config.sendsPerTargetDay, "sendsPerTargetDay", trial),
    pagesPerSiteMinute: limitOf(config.pagesPerSiteMinute, "pagesPerSiteMinute", trial),
  };
}

/** A paid plan: the admin's number up to the plan's; by default the install default (40) or the plan's, if lower. */
function sendsOnPlan(v: unknown, max: number): number {
  const n = Number(v);
  const def = Math.min(SEND_LIMITS.onprem.sendsPerDay[0], max);
  return v !== undefined && v !== null && Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), max) : def;
}

function limitOf(v: unknown, k: LimitKey, trial: boolean): number {
  const [def, max] = SEND_LIMITS[trial ? "saas" : "onprem"][k];
  const n = Number(v);
  return v !== undefined && v !== null && Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), max) : def;
}

export async function getComputerSettings(tenantId: string): Promise<ComputerSettings> {
  const f = await withTenant(db(), tenantId, (tx) =>
    getFeature<ComputerSettings & Record<string, unknown>>(tx, tenantId, "computers"),
  );
  return settingsFrom(f.config, saas(), await planCaps(tenantId));
}

/** The app's own hosts (APP_URL, PUBLIC_URL): a desktop never opens the server it is driven from. */
export function appHosts(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const v of [env.APP_URL, env.PUBLIC_APP_URL, env.BETTER_AUTH_URL]) {
    try {
      if (v) out.push(new URL(v).hostname.toLowerCase());
    } catch {}
  }
  return [...new Set(out)].filter((h) => h && h !== "127.0.0.1" && h !== "localhost");
}

/** Which sites this workspace's desktops may open (hosts.ts SitePolicy): checked by name here, by address at connect. */
export function sitePolicyOf(cs: ComputerSettings, trial = saas()): SitePolicy {
  return {
    open: trial || cs.sites === "open",
    allow: cs.allow,
    deny: [...cs.deny, ...appHosts()],
    internal: !trial && cs.allowInternal,
    infraHosts: [...infraHosts(), ...appHosts()],
  };
}

export async function sitePolicy(tenantId: string): Promise<SitePolicy> {
  return sitePolicyOf(await getComputerSettings(tenantId));
}

/**
 * May this workspace's computers open a site (a host, or "*.domain" for a playbook's wildcard)? The demo portal
 * always; a list: on it ("*.x" needs "*.x" on the list); the open web: by policyAllows (the egress proxy checks the
 * address again when the desktop connects).
 */
export function openableBy(p: SitePolicy): (domain: string) => boolean {
  return (raw) => {
    const domain = raw.trim().toLowerCase();
    const h = domain.replace(/^\*\./, "");
    if (h === DEMO_HOST) return true;
    if (!p.open)
      return domain.startsWith("*.") ? p.allow.map((a) => a.toLowerCase()).includes(domain) : hostAllowed(h, p.allow);
    return policyAllows(h, p);
  };
}

export async function siteOpenable(tenantId: string): Promise<(domain: string) => boolean> {
  return openableBy(await sitePolicy(tenantId));
}

/** What the page shows next to the settings: the limits of this mode and the types to choose from. */
export function settingsLimits() {
  const trial = saas();
  return {
    mode: trial ? ("saas" as const) : ("onprem" as const),
    maxFileMbCap: trial ? DOWNLOAD_LIMITS.trialMaxMb : DOWNLOAD_LIMITS.onpremMaxMb,
    defaultMaxFileMb: DOWNLOAD_LIMITS.defaultMb,
    libraryQuotaFixed: trial,
    internalAllowed: !trial,
    /** The trial is always the open web (minus private addresses and the deny list); an install chooses. */
    sitesFixed: trial,
    /** Sending and pacing limits: default and the most an admin may set. */
    sendLimits: SEND_LIMITS[trial ? "saas" : "onprem"],
    fileTypes: FILE_TYPES.map((t) => ({ id: t.id, label: t.label, optIn: !!t.optIn })),
  };
}

/** Check and save what an admin changed (any subset of the fields). */
export async function saveComputerSettings(ctx: TenantContext, body: Record<string, unknown>) {
  if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role))
    throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  const trial = saas();
  const caps = await planCaps(ctx.tenantId);
  const cur = await getComputerSettings(ctx.tenantId);
  const next: ComputerSettings = { ...cur };
  const changed: Record<string, unknown> = {};

  if (body.allowInternal !== undefined) {
    if (trial && body.allowInternal === true)
      throw new HttpError(403, "app.inferazo.com opens public sites only", "public_sites_only");
    next.allowInternal = body.allowInternal === true;
    if (next.allowInternal !== cur.allowInternal) changed.allowInternal = next.allowInternal;
  }
  if (body.allow !== undefined) {
    const list = parseAllow(body.allow);
    const rules = { publicOnly: trial, allowInternal: next.allowInternal, infraHosts: infraHosts() };
    const bad = list.map((s) => [s, siteProblem(s, rules)] as const).filter(([, why]) => why);
    if (bad.length) {
      const shown = bad.slice(0, 5).map(([s, why]) => `${s} ${why}`);
      throw new HttpError(
        400,
        `${shown.join("; ")}${bad.length > 5 ? `; and ${bad.length - 5} more` : ""}`,
        "bad_sites",
      );
    }
    next.allow = list;
    changed.sites = list.length;
    // On an install, saving a list (without saying sites) means "only these", as it always did; clearing it means
    // any public site again (an empty list is not "nothing").
    const mode = list.length ? "list" : "open";
    if (!trial && body.sites === undefined && next.sites !== mode) {
      next.sites = mode;
      changed.sites_mode = mode;
    }
  } else if (body.allowInternal === false && cur.allowInternal) {
    // Unticking "Allow internal sites" takes internal entries off the list with it.
    next.allow = cur.allow.filter(
      (s) => !siteProblem(s, { publicOnly: trial, allowInternal: false, infraHosts: infraHosts() }),
    );
    changed.sites = next.allow.length;
  }
  if (body.sites !== undefined) {
    if (body.sites !== "open" && body.sites !== "list") throw new HttpError(400, 'sites is "open" or "list"');
    if (trial && body.sites !== "open")
      throw new HttpError(403, "Computers on app.inferazo.com open public websites only", "fixed_in_trial");
    next.sites = body.sites;
    if (next.sites !== cur.sites) changed.sites_mode = next.sites;
  }
  if (body.deny !== undefined) {
    const list = parseAllow(body.deny);
    const bad = list.map((s) => [s, denyProblem(s)] as const).filter(([, why]) => why);
    if (bad.length)
      throw new HttpError(
        400,
        bad
          .slice(0, 5)
          .map(([s, why]) => `${s} ${why}`)
          .join("; "),
        "bad_sites",
      );
    next.deny = list;
    changed.deny = list.length;
  }
  if (body.maxFileMb !== undefined) {
    const mb = Number(body.maxFileMb);
    const cap = trial ? DOWNLOAD_LIMITS.trialMaxMb : DOWNLOAD_LIMITS.onpremMaxMb;
    if (!Number.isFinite(mb) || mb < 1) throw new HttpError(400, "Give the largest file in MB (1 or more)");
    if (mb > cap)
      throw new HttpError(
        400,
        trial
          ? `app.inferazo.com allows files up to ${cap} MB`
          : `Files up to ${cap / 1024} GB (${cap.toLocaleString("en-GB")} MB)`,
        "file_too_big",
      );
    next.maxFileMb = Math.round(mb);
    if (next.maxFileMb !== cur.maxFileMb) changed.maxFileMb = next.maxFileMb;
  }
  if (body.types !== undefined) {
    if (!Array.isArray(body.types)) throw new HttpError(400, "types is a list of file type ids");
    const unknown = body.types.map(String).filter((t) => !FILE_TYPES.some((f) => f.id === t));
    if (unknown.length) throw new HttpError(400, `Unknown file types: ${unknown.join(", ")}`);
    next.types = cleanTypes(body.types);
    changed.types = next.types.join(",");
  }
  for (const k of ["sendsPerDay", "sendsPerTargetDay", "pagesPerSiteMinute"] as const) {
    if (body[k] === undefined) continue;
    const max = k === "sendsPerDay" && caps ? caps.sendsPerDay : SEND_LIMITS[trial ? "saas" : "onprem"][k][1];
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw new HttpError(
        400,
        `${k} is a whole number from 1 to ${max}${caps ? " on your plan" : trial ? " on app.inferazo.com" : ""}`,
        "bad_limit",
      );
    next[k] = n;
    if (n !== cur[k]) changed[k] = n;
  }
  if (body.libraryQuotaGb !== undefined) {
    if (trial)
      throw new HttpError(
        403,
        caps
          ? `Your plan's Library holds ${caps.libraryGb} GB`
          : `The Library on app.inferazo.com holds ${TRIAL_LIBRARY_GB} GB`,
        "fixed_in_trial",
      );
    const gb = Number(body.libraryQuotaGb);
    if (!Number.isFinite(gb) || gb < 1 || gb > 100_000)
      throw new HttpError(400, "Give the Library limit in GB (1 to 100,000)");
    next.libraryQuotaGb = Math.round(gb);
    if (next.libraryQuotaGb !== cur.libraryQuotaGb) changed.libraryQuotaGb = next.libraryQuotaGb;
  }

  if (body.terminalBots !== undefined) {
    if (!Array.isArray(body.terminalBots)) throw new HttpError(400, "terminalBots is a list of bot ids");
    const ids = [...new Set(body.terminalBots.map(String))];
    const known = ids.length
      ? await withTenant(db(), ctx.tenantId, (tx) =>
          tx
            .select({ id: bots.id })
            .from(bots)
            .where(and(eq(bots.tenantId, ctx.tenantId), inArray(bots.id, ids))),
        )
      : [];
    if (known.length !== ids.length) throw new HttpError(400, "Unknown bot");
    next.terminalBots = ids;
    const on = ids.filter((b) => !cur.terminalBots.includes(b));
    const off = cur.terminalBots.filter((b) => !ids.includes(b));
    if (on.length) changed.terminalOn = on;
    if (off.length) changed.terminalOff = off;
  }
  if (body.alwaysAsk !== undefined) {
    next.alwaysAsk = cleanAlwaysAsk(body.alwaysAsk);
    if (JSON.stringify(next.alwaysAsk) !== JSON.stringify(cur.alwaysAsk)) changed.alwaysAsk = next.alwaysAsk.length;
  }
  const terminalOnly =
    Object.keys(changed).length > 0 &&
    Object.keys(changed).every((k) => ["terminalOn", "terminalOff", "alwaysAsk"].includes(k));

  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(
      tx,
      ctx.tenantId,
      "computers",
      {
        sites: next.sites,
        deny: next.deny,
        allow: next.allow,
        allowInternal: next.allowInternal,
        maxFileMb: next.maxFileMb,
        types: next.types,
        ...(trial ? {} : { libraryQuotaGb: next.libraryQuotaGb }),
        terminalBots: next.terminalBots,
        alwaysAsk: next.alwaysAsk,
        sendsPerDay: next.sendsPerDay,
        sendsPerTargetDay: next.sendsPerTargetDay,
        pagesPerSiteMinute: next.pagesPerSiteMinute,
      },
      ctx.userId,
    );
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: terminalOnly
        ? "computer.terminal_settings"
        : changed.sites !== undefined && Object.keys(changed).length === 1
          ? "computer.allow_list"
          : "computer.settings",
      targetType: "computer_session",
      targetId: ctx.tenantId,
      detail: changed,
    });
  });
  return next;
}

/** Bytes a session's downloads folder may hold: twice the largest file (at least 256 MB). */
export function sessionQuotaBytes(s: Pick<ComputerSettings, "maxFileMb">): number {
  return Math.max(256, s.maxFileMb * 2) * 1024 * 1024;
}

/** Bytes a desktop may receive in all: its downloads quota plus 1 GB for pages. */
export function sessionBudgetBytes(s: Pick<ComputerSettings, "maxFileMb">): number {
  return sessionQuotaBytes(s) + 1024 * 1024 * 1024;
}
