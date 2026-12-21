import {
  cancelFormRow,
  enqueueJob,
  FormError,
  filledLine,
  fillFormRow,
  pendingForms,
  postRoomMessage,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { bots, type FormField, formRequests, withTenant } from "@inferazo/db";
import { and, eq, inArray } from "drizzle-orm";
import { loadSession, setSession } from "./computer-sessions";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { HttpError, notFound } from "./http";
import { db } from "./services";

/**
 * Secure in-chat forms, the web side (packages/bots/src/forms.ts has the rules). A person sees a pending form in the
 * conversation, on Approvals and in Needs attention; filling it sends the values to the bot's next step (sealed for
 * at most 10 minutes) or, for a Computers session at a 2-step code page, types the code into the page at once and
 * keeps nothing. No route ever returns a value.
 */

const admin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);

/** A form as a card shows it: never a value. */
export interface FormCard {
  id: string;
  source: string;
  title: string;
  fields: FormField[];
  status: string;
  who: string;
  roomId: string | null;
  sessionId: string | null;
  expiresAt: string;
  createdAt: string;
  canFill: boolean;
}

const mayFill = (ctx: TenantContext, f: { forUserId: string | null }) => admin(ctx) || f.forUserId === ctx.userId;

async function botNames(tenantId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), inArray(bots.id, ids))),
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

function card(
  ctx: TenantContext,
  f: {
    id: string;
    source: string;
    title: string;
    fields: FormField[];
    status: string;
    botId: string | null;
    roomId: string | null;
    sessionId: string | null;
    forUserId: string | null;
    expiresAt: Date;
    createdAt: Date;
  },
  names: Map<string, string>,
): FormCard {
  return {
    id: f.id,
    source: f.source,
    title: f.title,
    fields: f.fields,
    status: f.status === "pending" && f.expiresAt.getTime() < Date.now() ? "expired" : f.status,
    who: (f.botId && names.get(f.botId)) || (f.source === "computer" ? "Computer" : "A bot"),
    roomId: f.roomId,
    sessionId: f.sessionId,
    expiresAt: f.expiresAt.toISOString(),
    createdAt: f.createdAt.toISOString(),
    canFill: mayFill(ctx, f),
  };
}

/** Pending forms this person may fill (admins: all of the workspace's). */
export async function myPendingForms(ctx: TenantContext): Promise<FormCard[]> {
  const rows = (await withTenant(db(), ctx.tenantId, (tx) => pendingForms(tx, ctx.tenantId))).filter((f) =>
    mayFill(ctx, f),
  );
  const names = await botNames(ctx.tenantId, [...new Set(rows.map((r) => r.botId).filter((x): x is string => !!x))]);
  return rows.map((r) => card(ctx, r, names));
}

/** The cards for these form ids (a conversation's messages): the caller has already checked the room. */
export async function formCards(ctx: TenantContext, ids: string[]): Promise<FormCard[]> {
  if (!ids.length) return [];
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(formRequests)
      .where(and(eq(formRequests.tenantId, ctx.tenantId), inArray(formRequests.id, ids))),
  );
  const names = await botNames(ctx.tenantId, [...new Set(rows.map((r) => r.botId).filter((x): x is string => !!x))]);
  return rows.map((r) => card(ctx, r, names));
}

/** The open 2-step-code form of a Computers session, if any (its "Needs you" card). */
export async function sessionForm(ctx: TenantContext, sessionId: string): Promise<FormCard | null> {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(formRequests)
      .where(
        and(
          eq(formRequests.tenantId, ctx.tenantId),
          eq(formRequests.sessionId, sessionId),
          eq(formRequests.status, "pending"),
        ),
      ),
  );
  return r ? card(ctx, r, await botNames(ctx.tenantId, r.botId ? [r.botId] : [])) : null;
}

/** Computers: a session waits at a 2-step code page. Admins may type the code here instead of taking over. */
export async function openCodeForm(tenantId: string, sessionId: string, botId: string, reason: string, until: number) {
  const id = crypto.randomUUID();
  const host = reason.split(" ")[0] ?? "The site";
  await withTenant(db(), tenantId, (tx) =>
    tx.insert(formRequests).values({
      id,
      tenantId,
      source: "computer",
      botId,
      sessionId,
      forUserId: null,
      title: `${host} asks for a 2-step verification code`,
      fields: [
        {
          key: "code",
          label: "2-step verification code",
          kind: "code",
          why: "Typed into the sign-in page for you; it is not kept",
        },
      ],
      expiresAt: new Date(until),
    }),
  );
  return id;
}

/** The session went on (a person took over, it stopped or timed out): its code form is no longer wanted. */
export async function closeCodeForm(tenantId: string, id: string) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(formRequests)
      .set({ status: "expired", valuesEnc: null })
      .where(and(eq(formRequests.tenantId, tenantId), eq(formRequests.id, id), eq(formRequests.status, "pending"))),
  );
}

async function loadForm(ctx: TenantContext, id: string) {
  const [f] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(formRequests)
      .where(and(eq(formRequests.tenantId, ctx.tenantId), eq(formRequests.id, id))),
  );
  if (!f) throw notFound();
  if (!mayFill(ctx, f)) throw new HttpError(403, "Only admins, or the person who asked the bot, can fill this");
  if (f.status !== "pending") throw new HttpError(409, `Already ${f.status}`, "decided");
  if (f.expiresAt.getTime() < Date.now()) throw new HttpError(409, "This form expired", "expired");
  return f;
}

/**
 * Fill a form. A bot's form: values sealed for its next step, and the bot resumes. A Computers form: the code is
 * typed into the session's sign-in page now (recording paused), nothing kept, and the bot goes on.
 */
export async function fillForm(ctx: TenantContext, id: string, values: unknown) {
  const f = await loadForm(ctx, id);
  const user = { id: ctx.userId, email: ctx.email };
  const secret = loadConfig().appSecret;
  if (f.source === "computer") {
    if (!admin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
    const s = f.sessionId ? await loadSession(ctx.tenantId, f.sessionId) : null;
    if (!s || s.status !== "waiting_person" || !s.containerId)
      throw new HttpError(409, "The computer is no longer waiting for a code", "not_waiting");
    let out: Awaited<ReturnType<typeof fillFormRow>>;
    try {
      out = await withTenant(db(), ctx.tenantId, (tx) =>
        fillFormRow(tx, ctx.tenantId, id, values, user, secret, { keep: false }),
      );
    } catch (e) {
      if (e instanceof FormError) throw new HttpError(400, e.message, "invalid_value");
      throw e;
    }
    if (!out) throw new HttpError(409, "Already filled", "decided");
    let state = "";
    try {
      const desk = await deskRunner().session(s.containerId);
      const r = await desk.call("fill_code", { code: out.values.code });
      state = String(r.meta?.state ?? "");
    } catch {
      // never pass on a desk error text here: it could carry what was typed
      state = "error";
    }
    // The bot looks at the screen again either way: a new code page asks again, with a new form.
    await setSession(ctx.tenantId, s.id, { status: "running", needs: null });
    return { status: "used", state };
  }
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    let r: Awaited<ReturnType<typeof fillFormRow>>;
    try {
      r = await fillFormRow(tx, ctx.tenantId, id, values, user, secret, { keep: true });
    } catch (e) {
      if (e instanceof FormError) throw new HttpError(400, e.message, "invalid_value");
      throw e;
    }
    if (!r) return null;
    if (r.row.roomId)
      await postRoomMessage(tx, ctx.tenantId, {
        roomId: r.row.roomId,
        authorType: "system",
        authorName: "Forms",
        body: `${ctx.email} filled the secure form (${filledLine(r.row.fields.length).replace("form filled: ", "")}).`,
        runId: r.row.runId,
        formId: r.row.id,
      });
    if (r.row.runId) await enqueueJob(tx, ctx.tenantId, "resume", r.row.runId);
    return r.row;
  });
  if (!out) throw new HttpError(409, "Already filled", "decided");
  return { status: out.status };
}

/** Say no: the bot is told nobody filled it (a Computers form just closes; the session keeps waiting). */
export async function cancelForm(ctx: TenantContext, id: string) {
  await loadForm(ctx, id);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await cancelFormRow(tx, ctx.tenantId, id, { id: ctx.userId, email: ctx.email });
    if (!r) return null;
    if (r.roomId)
      await postRoomMessage(tx, ctx.tenantId, {
        roomId: r.roomId,
        authorType: "system",
        authorName: "Forms",
        body: `${ctx.email} said no to the secure form.`,
        runId: r.runId,
        formId: r.id,
      });
    if (r.runId) await enqueueJob(tx, ctx.tenantId, "resume", r.runId);
    return r;
  });
  if (!out) throw new HttpError(409, "Already decided", "decided");
  return { status: out.status };
}
