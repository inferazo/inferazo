/**
 * Account check before signing up (Grok Bot's changelog feature). When the bot's computer reaches a sign-up form
 * (deskctl reads it from the page: a confirm-password box, a "new-password" box, or the form's own "Sign up" /
 * "Create account" button; never the model's words), the task waits for a person (packages/desk/src/agent.ts 1a):
 *
 * - it first looks for an account the bot already has there: a Vault login it may use (shared, or the person's own)
 *   or an account it made there before (activity "computer.account_created"); then the chat offers "Sign in instead";
 * - otherwise the chat asks "Create an account on <site>? Uses <email>" [Create] [Not now]. Creating an account
 *   always asks, in every approval mode (a hard floor); without a person to ask (Inferazo Cloud) the task stops.
 *
 * On Create the server makes a strong password, saves it to the Vault (the bot's, for an admin; the person's own
 * when an admin lets members keep logins) and types it into the form itself (deskctl fill_signup, recording paused).
 * The password never reaches the model, the chat, the step log or the activity log. The email is the bot's own
 * address when it has one, else the person's.
 */
import { randomBytes, randomInt } from "node:crypto";
import { activityLog, botAddresses, user, withTenant } from "@inferazo/db";
import type { SignupOutcome } from "@inferazo/desk/agent";
import { and, desc, eq, sql } from "drizzle-orm";
import { isAdmin } from "./bots";
import {
  allowed,
  cookieHosts,
  loginsOn,
  normaliseSite,
  passwordSites,
  savePersonalLogin,
  saveVaultLogin,
} from "./computer-logins";
import { activity, egress, loadSession, setSession, signInCard } from "./computer-sessions";
import type { TenantContext } from "./context";
import { deskRunner } from "./desk";
import { HttpError } from "./http";
import { db } from "./services";

/** The needs line while a sign-up waits (computer-chat.ts reads it back with signupSiteOf). */
export const signupNeed = (host: string, existing: boolean) =>
  existing ? `${host} asks to create an account, and there is one already` : `${host} asks to create an account`;

type SignupState = {
  site: string;
  existing: "vault" | "earlier" | null;
  decision: "created" | "signin" | "skip" | null;
};

const signupOf = (teach: unknown): SignupState | null =>
  ((teach as { signup?: SignupState } | null)?.signup as SignupState | undefined) ?? null;

async function setSignup(tenantId: string, id: string, v: SignupState) {
  const { computerSessions } = await import("@inferazo/db");
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerSessions)
      .set({
        teach: sql`jsonb_set(coalesce(${computerSessions.teach}, '{}'::jsonb), '{signup}', ${JSON.stringify(v)}::jsonb, true)`,
      })
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
  );
}

const hostIs = (a: string, b: string) =>
  a.toLowerCase().replace(/^www\./, "") === b.toLowerCase().replace(/^www\./, "");

/** An account the bot already has on `host`: a Vault login it may use, or one it made there before. */
export async function existingAccount(
  tenantId: string,
  botId: string,
  host: string,
): Promise<{ kind: "vault" | "earlier"; at?: string } | null> {
  if ((await passwordSites(tenantId, botId)).some((s) => hostIs(s.replace(/^\*\./, ""), host)))
    return { kind: "vault" };
  const [made] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ at: activityLog.createdAt })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.tenantId, tenantId),
          eq(activityLog.action, "computer.account_created"),
          sql`${activityLog.detail}->>'bot' = ${botId}`,
          sql`lower(${activityLog.detail}->>'site') = ${host.toLowerCase()}`,
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(1),
  );
  return made ? { kind: "earlier", at: new Date(made.at).toISOString() } : null;
}

/**
 * The task loop's side (LoopDeps.needSignup): say what is needed, wait for the person's decision (or Stop, or the
 * deadline), and hand the decision back to the loop.
 */
export async function waitForSignup(
  tenantId: string,
  id: string,
  botId: string,
  host: string,
  until: number,
  actor: { id: string | null; email: string | null },
): Promise<SignupOutcome> {
  const found = await existingAccount(tenantId, botId, host).catch(() => null);
  await setSignup(tenantId, id, { site: host, existing: found?.kind ?? null, decision: null });
  await setSession(tenantId, id, { status: "waiting_person", needs: signupNeed(host, !!found) });
  await activity(tenantId, actor, "computer.needs_person", id, { why: `sign-up form on ${host}` });
  for (;;) {
    const cur = await loadSession(tenantId, id);
    if (!cur || cur.status === "stopping" || cur.status === "stopped") return "stop";
    if (cur.status === "running") {
      const d = signupOf(cur.teach)?.decision;
      // a person who took control and gave it back without deciding here did whatever was needed on the screen
      return d === "skip" ? "skip" : d === "signin" ? "signin" : "created";
    }
    if (Date.now() > until) return "timeout";
    await new Promise((r) => setTimeout(r, 800));
  }
}

/** A strong new password: 18 random characters plus one of each kind most sites ask for. */
export function newPassword(): string {
  const pick = (set: string) => set[randomInt(set.length)]!;
  const parts = [
    ...randomBytes(14).toString("base64url").slice(0, 18),
    pick("ABCDEFGHJKLMNPQRSTUVWXYZ"),
    pick("abcdefghijkmnpqrstuvwxyz"),
    pick("23456789"),
    pick("!#%+-=?@_"),
  ];
  for (let i = parts.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [parts[i], parts[j]] = [parts[j]!, parts[i]!];
  }
  return parts.join("");
}

/** The address an account is made with: the bot's own (Bot email), else the person's. */
async function signupEmail(ctx: TenantContext, botId: string, startedBy: string | null): Promise<string> {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [a] = await tx
      .select({ address: botAddresses.address })
      .from(botAddresses)
      .where(
        and(
          eq(botAddresses.tenantId, ctx.tenantId),
          eq(botAddresses.botId, botId),
          eq(botAddresses.enabled, true),
          sql`${botAddresses.address} not like 'pending-%'`,
        ),
      )
      .limit(1);
    if (a?.address) return a.address;
    if (startedBy && startedBy !== ctx.userId) {
      const [u] = await tx.select({ email: user.email }).from(user).where(eq(user.id, startedBy));
      if (u?.email) return u.email;
    }
    return ctx.email;
  });
}

async function mineWaiting(ctx: TenantContext, id: string) {
  if (!(await loginsOn(ctx.tenantId)))
    throw new HttpError(403, "Accounts are created on your own server", "not_available");
  const s = await loadSession(ctx.tenantId, id);
  if (!s) throw new HttpError(404, "Not found");
  if (!isAdmin(ctx) && s.startedBy !== ctx.userId)
    throw new HttpError(403, "Only an admin or the person who asked the bot", "forbidden");
  const st = signupOf(s.teach);
  return { s, st };
}

/** What the chat's sign-up card shows (GET .../sign-up). */
export async function signupCard(ctx: TenantContext, id: string) {
  if (!(await loginsOn(ctx.tenantId))) return { available: false as const };
  const { s, st } = await mineWaiting(ctx, id);
  if (!st) throw new HttpError(404, "This task is not at a sign-up form");
  const opts = await signInCard(ctx, id);
  return {
    available: true as const,
    site: st.site,
    email: await signupEmail(ctx, s.botId, s.startedBy),
    existing: st.existing,
    decision: st.decision,
    waiting: s.status === "waiting_person" && !st.decision,
    /** Create needs somewhere to keep the password: the bot's Vault (admins) or the person's own (when allowed). */
    canCreate: opts.canSave,
    saveTo: opts.saveTo,
  };
}

/**
 * The person's answer (POST .../sign-up {decision: create | signin | skip}). Create fills the form on the server:
 * a new password, saved to the Vault first, then typed by deskctl. Answers {state} (created, needs_code, captcha,
 * still_signup) for create.
 */
export async function decideSignup(ctx: TenantContext, id: string, b: { decision?: unknown }) {
  const { s, st } = await mineWaiting(ctx, id);
  if (!st || s.status !== "waiting_person" || st.decision)
    throw new HttpError(409, "The bot is not waiting at a sign-up form", "not_waiting");
  const decision = b.decision;
  if (decision !== "create" && decision !== "signin" && decision !== "skip")
    throw new HttpError(400, "decision is create, signin or skip");
  const actor = { id: ctx.userId, email: ctx.email };
  if (decision !== "create") {
    if (decision === "signin" && !st.existing) throw new HttpError(400, "There is no account to sign in with");
    await setSignup(ctx.tenantId, id, { ...st, decision });
    await activity(ctx.tenantId, actor, "computer.signup_decided", id, { site: st.site, decision });
    await setSession(ctx.tenantId, id, { status: "running", needs: null });
    return { site: st.site, decision };
  }
  const opts = await signInCard(ctx, id);
  if (!opts.canSave || !opts.saveTo)
    throw new HttpError(
      403,
      "There is nowhere to keep the new password: an admin can create it, or let members save their own logins (Settings → Vault)",
      "save_off",
    );
  if (!s.containerId) throw new HttpError(409, "The computer is not running", "not_running");
  const site = normaliseSite(st.site);
  if (!(await allowed(ctx.tenantId, site)))
    throw new HttpError(400, "Only a site on the computer's allow-list", "site_not_allowed");
  const email = await signupEmail(ctx, s.botId, s.startedBy);
  const password = newPassword();
  // saved before it is typed, so an account the site made is never left without its password
  if (opts.saveTo === "bot")
    await saveVaultLogin(ctx, {
      botIds: [s.botId],
      site,
      value: { username: email, password },
      linked: null,
      loginUrl: null,
      autoSubmit: false,
    });
  else await savePersonalLogin(ctx, site, { username: email, password });
  // the form's POST must pass the egress proxy (it lets forms through only for hosts the bot has a login for)
  if (s.deskIp)
    await egress("PATCH", "/__desk", {
      ip: s.deskIp,
      cookieHosts: [...new Set([...(await cookieHosts(ctx.tenantId, s.botId)), site])],
    }).catch(() => null);
  let state = "unknown";
  try {
    const r = await (await deskRunner().session(s.containerId)).call("fill_signup", { site, email, password });
    state = String(r.meta?.state ?? "unknown");
  } catch (e) {
    const msg = String((e as Error).message ?? "")
      .split(password)
      .join("[hidden]");
    await activity(ctx.tenantId, actor, "computer.account_created", id, { site, bot: s.botId, outcome: "error" });
    throw new HttpError(
      409,
      `Could not fill the sign-up form of ${site}: ${msg.replace(/^Error:\s*/, "").slice(0, 200)}`,
    );
  }
  await activity(ctx.tenantId, actor, "computer.account_created", id, {
    site,
    bot: s.botId,
    outcome: state,
    savedToVault: opts.saveTo,
  });
  await setSignup(ctx.tenantId, id, { ...st, decision: "created" });
  await setSession(ctx.tenantId, id, { status: "running", needs: null });
  return { site, decision: "created" as const, state, saved: opts.saveTo };
}
