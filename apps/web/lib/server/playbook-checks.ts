import { sendMail } from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import { botSkills, computerSessions, computers, member, type SkillCheckResult, user, withTenant } from "@inferazo/db";
import { type CheckStep, parseSkillMd, renderSkillMd, runCheck, type SkillDoc } from "@inferazo/desk/playbooks";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { claimSlot, kickQueue, releaseSlot } from "./computer-runtime";
import {
  ACTIVE,
  activity,
  browserAllow,
  egress,
  egressDesk,
  reapOrphans,
  running,
  setSession,
  workspaceComputer,
} from "./computer-sessions";
import { getComputerSettings, siteOpenable } from "./computer-settings";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { runsHere } from "./features";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Site playbook checks: a playbook's check script (read-only steps: open, expect, find, type, choose, click) runs in
 * a throwaway desktop that may open only the playbook's own sites, with no saved logins, no downloads and no model.
 * deskctl holds anything that would send, and the check never confirms it, so a check cannot submit, sign in or
 * delete. Weekly (the scheduler below) and on "Check now":
 *   passed  -> Verified, with the date;
 *   failed  -> a Verified playbook becomes Broken (the site changed): the admins are emailed, the activity log says
 *              so, and a bot on that site asks a person instead of guessing (packages/desk/src/agent.ts). A draft that
 *              fails stays a draft with the reason shown.
 * One desktop per workspace: when the computer is busy the check waits an hour.
 */

export const CHECK_EVERY_MS = 7 * 24 * 3600 * 1000;
const CHECK_RETRY_MS = 3600 * 1000;
const CHECK_SECONDS = Number(process.env.PLAYBOOK_CHECK_SECONDS ?? 150);

type Row = typeof botSkills.$inferSelect;
type Actor = { id: string | null; email: string | null };

async function row(tenantId: string, id: string): Promise<Row | null> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(botSkills)
      .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.id, id))),
  );
  return r ?? null;
}

async function update(tenantId: string, id: string, v: Partial<Row>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(botSkills)
      .set(v)
      .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.id, id))),
  );
}

/** The workspace's computer row, if one was ever set up (the scheduler never makes one). */
async function anyComputer(tenantId: string) {
  const [c] = await withTenant(db(), tenantId, (tx) =>
    tx.select().from(computers).where(eq(computers.tenantId, tenantId)).orderBy(asc(computers.createdAt)).limit(1),
  );
  return c ?? null;
}

async function busy(tenantId: string): Promise<boolean> {
  await reapOrphans(tenantId);
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id })
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), inArray(computerSessions.status, ACTIVE))),
  );
  return rows.length > 0;
}

/** Workspace owners and admins, for the Broken email. */
async function adminEmails(tenantId: string): Promise<string[]> {
  const rows = await db()
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), inArray(member.role, [...ADMIN_ROLES])));
  return rows.map((r) => r.email).filter(Boolean);
}

async function notifyBroken(tenantId: string, d: SkillDoc, r: SkillCheckResult) {
  const to = await adminEmails(tenantId);
  const base = loadConfig().appUrl.replace(/\/+$/, "");
  for (const email of to.slice(0, 20)) {
    await sendMail({
      tenantId,
      to: email,
      subject: `Playbook broken: ${d.title}`,
      text: [
        `The weekly check of the playbook "${d.title}" (${d.domains.join(", ")}) failed at step ${r.failedAt}: ${r.reason}.`,
        "",
        "The site has probably changed. Until the playbook is fixed and checked again, bots on that site ask a person instead of following it.",
        "",
        `Open Settings → Bot's computer to edit it and press Check now: ${base}/settings/computer`,
      ].join("\n"),
    }).catch(() => {});
  }
}

/**
 * Run one playbook's check now. Returns the result, or {skipped} when it cannot run here (busy computer, no
 * computer yet, the feature off). `ctx` (Check now) may set up the workspace's computer; the scheduler does not.
 */
export async function runPlaybookCheck(
  tenantId: string,
  id: string,
  actor: Actor,
  ctx?: TenantContext,
): Promise<SkillCheckResult | { skipped: string }> {
  const r = await row(tenantId, id);
  if (!r) return { skipped: "not found" };
  let d: SkillDoc;
  try {
    d = parseSkillMd(r.skillMd);
  } catch {
    return { skipped: "the playbook cannot be read" };
  }
  if (d.kind !== "playbook" || !d.check.length) return { skipped: "this playbook has no check" };
  const later = (why: string) =>
    update(tenantId, id, { nextCheckAt: new Date(Date.now() + CHECK_RETRY_MS) }).then(() => ({ skipped: why }));
  if (!runsHere("computers")) return later("agent computers are off here");
  if (await busy(tenantId)) return later("the computer is busy");
  const pc = ctx ? (await workspaceComputer(ctx)).computer : await anyComputer(tenantId);
  if (!pc) return later("no computer is set up yet");

  const openable = await siteOpenable(tenantId);
  const off = d.domains.filter((x) => !openable(x));
  const started = Date.now();
  const at = new Date().toISOString();
  let result: SkillCheckResult;
  if (off.length) {
    result = {
      ok: false,
      at,
      failedAt: 1,
      reason: `not on the list of sites the computer may open: ${off.join(", ")}`,
      steps: [],
    };
  } else {
    // Desktops are capped server-wide (computer-runtime.ts): a full server puts the check off, like a busy computer.
    if (!(await claimSlot(tenantId, pc.id))) return later("every computer on this server is busy");
    const sid = crypto.randomUUID();
    await withTenant(db(), tenantId, (tx) =>
      tx.insert(computerSessions).values({
        id: sid,
        tenantId,
        computerId: pc.id,
        botId: r.botId ?? "playbook-check",
        task: `Check the playbook "${d.title}" (read-only)`,
        status: "checking",
        mode: "check",
        skillId: id,
        startedBy: actor.id ?? "scheduler",
        deadline: new Date(Date.now() + CHECK_SECONDS * 1000),
      }),
    );
    const work = (async (): Promise<SkillCheckResult> => {
      let containerId: string | null = null;
      let ip: string | null = null;
      try {
        if (pc.containerId)
          await deskRunner()
            .stop(pc.containerId)
            .catch(() => {});
        const cs = await getComputerSettings(tenantId);
        // Only the playbook's own sites, no logins, no downloads.
        const sites = d.domains;
        const s = await deskRunner().start({
          tenantId,
          computerId: pc.id,
          name: "Playbook check",
          homeUrl: "about:blank",
          allow: browserAllow(sites),
          record: false,
          maxSeconds: CHECK_SECONDS + 30,
        });
        containerId = s.containerId;
        ip = s.ip;
        if (ip) await egress("PUT", "/__desk", egressDesk(ip, cs, [], sites)).catch(() => null);
        await setSession(tenantId, sid, { containerId, deskIp: ip });
        const desk = await deskRunner().session(containerId);
        const call = async (tool: string, args: Record<string, unknown>) => {
          try {
            const x = await desk.call(tool, args);
            return { text: x.text, meta: x.meta };
          } catch (e) {
            return { text: (e as Error).message, isError: true };
          }
        };
        const timeout = new Promise<SkillCheckResult>((res) =>
          setTimeout(() => res({ ok: false, at, reason: "the check took too long", steps: [] }), CHECK_SECONDS * 1000),
        );
        const out = await Promise.race([
          runCheck(call, d.check as CheckStep[], { domains: d.domains }).then((o) => ({ ...o, at })),
          timeout,
        ]);
        return out;
      } catch (e) {
        return {
          ok: false,
          at,
          reason: `the computer could not run the check: ${(e as Error).message.slice(0, 160)}`,
          steps: [],
        };
      } finally {
        if (containerId)
          await deskRunner()
            .stop(containerId)
            .catch(() => {});
        if (ip) await egress("DELETE", "/__desk", { ip }).catch(() => null);
        await withTenant(db(), tenantId, (tx) =>
          tx
            .update(computers)
            .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
            .where(and(eq(computers.tenantId, tenantId), eq(computers.id, pc.id))),
        );
      }
    })();
    running().set(
      sid,
      work.then(() => {}),
    );
    try {
      result = await work;
    } finally {
      running().delete(sid);
      releaseSlot(tenantId, pc.id);
      kickQueue();
    }
    await setSession(tenantId, sid, {
      status: result.ok ? "done" : "failed",
      answer: result.ok ? "The site still works the way the playbook says." : `Check failed: ${result.reason}`,
      steps: result.steps.length,
      finishedAt: new Date(),
    });
  }
  result.seconds = Math.round((Date.now() - started) / 1000);

  // A check that could not reach the site because of the allow-list says nothing about the site: no Broken.
  const wasVerified = r.status === "verified";
  const status: SkillDoc["status"] = result.ok
    ? "verified"
    : wasVerified && !off.length
      ? "broken"
      : (r.status as SkillDoc["status"]);
  const day = new Date().toISOString().slice(0, 10);
  const doc: SkillDoc = {
    ...d,
    status,
    lastVerified: result.ok ? day : status === "broken" ? d.lastVerified : d.lastVerified,
  };
  await update(tenantId, id, {
    status,
    skillMd: renderSkillMd(doc),
    lastCheckAt: new Date(),
    lastCheck: result,
    ...(result.ok ? { lastVerifiedAt: new Date() } : {}),
    nextCheckAt: new Date(Date.now() + CHECK_EVERY_MS),
  });
  await activity(tenantId, actor, "playbook.check", id, {
    name: d.name,
    passed: result.ok,
    ...(result.ok ? {} : { step: result.failedAt, why: (result.reason ?? "").slice(0, 200) }),
    seconds: result.seconds,
  });
  if (status === "broken" && r.status !== "broken") {
    await activity(tenantId, actor, "playbook.broken", id, {
      name: d.name,
      sites: d.domains,
      why: (result.reason ?? "").slice(0, 200),
    });
    await notifyBroken(tenantId, d, result);
  }
  return result;
}

/** "Check now" (admins). */
export async function checkNow(ctx: TenantContext, id: string) {
  if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role))
    throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  const r = await row(ctx.tenantId, id);
  if (!r) throw new HttpError(404, "Not found");
  const out = await runPlaybookCheck(ctx.tenantId, id, { id: ctx.userId, email: ctx.email }, ctx);
  if ("skipped" in out) throw new HttpError(409, `The check did not run: ${out.skipped}`, "check_skipped");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The weekly scheduler (in the web process, where desktops are started): every few minutes, the playbooks whose
// check is due, one at a time.

const g = globalThis as unknown as { __izPlaybookTimer?: ReturnType<typeof setInterval> };

export async function playbookCheckTick(): Promise<number> {
  if (!runsHere("computers")) return 0;
  const due = await db().execute<{ id: string; tenant_id: string }>(sql`select * from due_playbook_checks()`);
  let n = 0;
  for (const d of due.rows) {
    const out = await runPlaybookCheck(d.tenant_id, d.id, { id: null, email: "Playbook checks" }).catch(() => null);
    if (out && !("skipped" in out)) n++;
  }
  return n;
}

export function startPlaybookCheckLoop() {
  if (process.env.PLAYBOOK_CHECK_LOOP === "0" || g.__izPlaybookTimer) return;
  let busyTick = false;
  g.__izPlaybookTimer = setInterval(
    () => {
      if (busyTick) return;
      busyTick = true;
      playbookCheckTick()
        .catch(() => {})
        .finally(() => {
          busyTick = false;
        });
    },
    Number(process.env.PLAYBOOK_CHECK_INTERVAL_MS ?? 10 * 60_000),
  );
  g.__izPlaybookTimer.unref();
}
