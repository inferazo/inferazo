/**
 * Secure in-chat forms (form_requests in packages/db/src/forms-schema.ts).
 *
 * A bot that needs a 2-step code, a one-off password, an account or ID number calls form.request with the fields it
 * needs. The run pauses (like an approval) and the person sees a small card in the conversation and on Approvals.
 * What they type is sealed into the row; the bot is told only "the form was filled" and the placeholders to use,
 * e.g. {{form:code}}. When the bot puts a placeholder in a later tool call's arguments, the broker puts the value in
 * just before the call goes to the gateway, hides it in the gateway's call log, and removes it from the tool's
 * answer. The step log, the approval card and the saved transcript keep the placeholder. Each value is used once;
 * whatever is left is wiped 10 minutes after the form was filled.
 *
 * The activity log says only "form filled: 2 fields".
 */
import { decryptSecret, encryptSecret } from "@inferazo/core";
import { type FormField, type FormFieldKind, formRequests, logActivity, type Tx } from "@inferazo/db";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { ToolDef } from "./types";

export const FORM_TOOL_NAME = "form.request";
/** A filled form's values live this long (and each one only until it is used). */
export const FORM_VALUES_TTL_MS = 10 * 60_000;
/** A person has this long to fill a form before the bot is told nobody did. */
export const FORM_PENDING_TTL_MS = 60 * 60_000;
export const FORM_MAX_FIELDS = 6;
const VALUE_MAX = 500;
const KINDS: FormFieldKind[] = ["text", "secret", "code", "number", "choice"];

export const FORM_TOOL: ToolDef = {
  name: FORM_TOOL_NAME,
  connector: "form",
  effect: "read",
  description:
    "Ask the person for something you must not see or store: a 2-step verification code, a one-off password, an " +
    "account, policy or ID number, a PIN. They get a small secure form; you are told only that it was filled. To use " +
    "a value, write {{form:<key>}} in a later tool call's arguments (e.g. the text to type) and the server puts the " +
    "value in; you never see it and must not ask the person to type it in the chat. Each value works once and for " +
    "10 minutes. Stop after calling this; you are told when the form is filled.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "One line saying what it is for, e.g. 'Sign in to the tax portal'" },
      fields: {
        type: "array",
        maxItems: FORM_MAX_FIELDS,
        items: {
          type: "object",
          properties: {
            key: { type: "string", description: "Short name for the placeholder, e.g. code (letters, digits, _)" },
            label: { type: "string", description: "What the person sees, e.g. '6-digit code from your phone'" },
            kind: { type: "string", enum: KINDS, description: "text | secret (hidden) | code | number | choice" },
            why: { type: "string", description: "Why you need it, in a few words" },
            choices: { type: "array", items: { type: "string" }, description: "For kind choice: the options" },
          },
          required: ["label", "kind"],
        },
      },
    },
    required: ["title", "fields"],
    additionalProperties: false,
  },
};

export class FormError extends Error {}

const keyOf = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);

/** The bot's fields, checked and given unique keys. Throws FormError with a sentence the bot can act on. */
export function normaliseFormFields(raw: unknown): FormField[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new FormError("Give at least one field.");
  if (raw.length > FORM_MAX_FIELDS) throw new FormError(`A form has at most ${FORM_MAX_FIELDS} fields.`);
  const seen = new Set<string>();
  return raw.map((f, i) => {
    const o = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
    const label = String(o.label ?? "")
      .trim()
      .slice(0, 80);
    if (!label) throw new FormError(`Field ${i + 1} needs a label.`);
    const kind = String(o.kind ?? "text") as FormFieldKind;
    if (!KINDS.includes(kind)) throw new FormError(`Field ${i + 1}: kind must be one of ${KINDS.join(", ")}.`);
    let key = keyOf(String(o.key ?? "")) || keyOf(label) || `field_${i + 1}`;
    for (let n = 2; seen.has(key); n++) key = `${key.replace(/_\d+$/, "")}_${n}`;
    seen.add(key);
    const why = String(o.why ?? "")
      .trim()
      .slice(0, 200);
    const field: FormField = { key, label, kind, ...(why ? { why } : {}) };
    if (kind === "choice") {
      const choices = (Array.isArray(o.choices) ? o.choices : [])
        .map((c) => String(c).trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 10);
      if (choices.length < 2) throw new FormError(`Field ${i + 1}: a choice needs at least two choices.`);
      field.choices = choices;
    }
    return field;
  });
}

/** What the person typed, checked against the fields. Throws FormError with a sentence for the card. */
export function checkFormValues(fields: FormField[], input: unknown): Record<string, string> {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = String(o[f.key] ?? "").trim();
    if (!v) throw new FormError(`Fill in "${f.label}".`);
    if (v.length > VALUE_MAX) throw new FormError(`"${f.label}" is too long.`);
    if (f.kind === "number" && !/^[0-9][0-9 .,-]*$/.test(v)) throw new FormError(`"${f.label}" takes digits only.`);
    if (f.kind === "code" && !/^[A-Za-z0-9 -]{3,20}$/.test(v))
      throw new FormError(`"${f.label}" should be a short code (letters and digits).`);
    if (f.kind === "choice" && !f.choices?.includes(v))
      throw new FormError(`Pick one of the choices for "${f.label}".`);
    out[f.key] = f.kind === "code" ? v.replace(/[\s-]/g, "") : v;
  }
  return out;
}

/** Sealed values, bound to the workspace and the form: a blob copied to another row does not open. */
export function sealFormValues(appSecret: string, tenantId: string, id: string, values: Record<string, string>) {
  return encryptSecret(JSON.stringify({ t: tenantId, f: id, v: values }), appSecret);
}

export function openFormValues(appSecret: string, tenantId: string, id: string, blob: string): Record<string, string> {
  const o = JSON.parse(decryptSecret(blob, appSecret)) as { t: string; f: string; v: Record<string, string> };
  if (o.t !== tenantId || o.f !== id) throw new Error("form values belong to another form");
  return o.v;
}

const PLACEHOLDER = /\{\{\s*form:([a-z0-9_]{1,30})\s*\}\}/g;

/** The placeholder keys in a call's arguments, anywhere in its strings. */
export function placeholderKeys(args: unknown): string[] {
  const keys = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") for (const m of v.matchAll(PLACEHOLDER)) keys.add(m[1]!);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(args);
  return [...keys];
}

/** A copy of args with each {{form:key}} replaced by its value. */
export function fillPlaceholders(args: Record<string, unknown>, values: Record<string, string>) {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(PLACEHOLDER, (all, k: string) => values[k] ?? all);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(args) as Record<string, unknown>;
}

/** Text with every given value replaced by "[form value]" (a tool's answer, an error message). */
export function hideFormValues(text: string, values: string[]): string {
  let out = text;
  for (const v of [...values].sort((a, b) => b.length - a.length)) if (v) out = out.split(v).join("[form value]");
  return out;
}

/** What the bot is told when its form was filled: the placeholders, never the values. */
export function filledText(fields: FormField[]): string {
  const list = fields.map((f) => `{{form:${f.key}}} (${f.label})`).join(", ");
  return (
    `The person filled the form. You cannot see the values. Use them by writing these placeholders in a tool call's ` +
    `arguments: ${list}. Each works once, for 10 minutes.`
  );
}

/** The plain line the activity log keeps: never a value or a label the person typed. */
export const filledLine = (n: number) => `form filled: ${n} field${n === 1 ? "" : "s"}`;

/**
 * The unused values of this run's filled forms, newest form first per key, with the rows they came from. Values past
 * their 10 minutes are not returned (and the worker wipes them).
 */
export async function runFormValues(tx: Tx, tenantId: string, runId: string, appSecret: string) {
  const rows = await tx
    .select({ id: formRequests.id, valuesEnc: formRequests.valuesEnc })
    .from(formRequests)
    .where(
      and(
        eq(formRequests.tenantId, tenantId),
        eq(formRequests.runId, runId),
        eq(formRequests.status, "filled"),
        isNotNull(formRequests.valuesEnc),
        sql`${formRequests.expiresAt} > now()`,
      ),
    )
    .orderBy(desc(formRequests.filledAt));
  const byKey = new Map<string, { formId: string; value: string }>();
  for (const r of rows) {
    let v: Record<string, string>;
    try {
      v = openFormValues(appSecret, tenantId, r.id, r.valuesEnc!);
    } catch {
      continue;
    }
    for (const [k, value] of Object.entries(v)) if (!byKey.has(k)) byKey.set(k, { formId: r.id, value });
  }
  return byKey;
}

/** Remove used values from their forms; a form with nothing left becomes "used" and holds nothing. */
export async function useFormValues(
  tx: Tx,
  tenantId: string,
  appSecret: string,
  used: { formId: string; key: string }[],
) {
  const ids = [...new Set(used.map((u) => u.formId))];
  if (!ids.length) return;
  const rows = await tx
    .select({ id: formRequests.id, valuesEnc: formRequests.valuesEnc })
    .from(formRequests)
    .where(and(eq(formRequests.tenantId, tenantId), inArray(formRequests.id, ids)));
  for (const r of rows) {
    if (!r.valuesEnc) continue;
    let v: Record<string, string>;
    try {
      v = openFormValues(appSecret, tenantId, r.id, r.valuesEnc);
    } catch {
      v = {};
    }
    for (const u of used) if (u.formId === r.id) delete v[u.key];
    const left = Object.keys(v).length;
    await tx
      .update(formRequests)
      .set(
        left
          ? { valuesEnc: sealFormValues(appSecret, tenantId, r.id, v) }
          : { valuesEnc: null, status: "used" as const },
      )
      .where(and(eq(formRequests.tenantId, tenantId), eq(formRequests.id, r.id)));
  }
}

/** Forms waiting for a person in this workspace (Approvals, the Needs-attention inbox). Never the values. */
export async function pendingForms(tx: Tx, tenantId: string) {
  return tx
    .select({
      id: formRequests.id,
      source: formRequests.source,
      botId: formRequests.botId,
      runId: formRequests.runId,
      roomId: formRequests.roomId,
      sessionId: formRequests.sessionId,
      forUserId: formRequests.forUserId,
      title: formRequests.title,
      fields: formRequests.fields,
      status: formRequests.status,
      expiresAt: formRequests.expiresAt,
      createdAt: formRequests.createdAt,
    })
    .from(formRequests)
    .where(
      and(
        eq(formRequests.tenantId, tenantId),
        eq(formRequests.status, "pending"),
        sql`${formRequests.expiresAt} > now()`,
      ),
    )
    .orderBy(desc(formRequests.createdAt));
}

export type FormCardRow = Awaited<ReturnType<typeof pendingForms>>[number];

/**
 * A person fills a pending form: the values are checked and sealed, the row now expires in 10 minutes, and the
 * activity log says how many fields. Returns the row and the checked values (the caller may use them right away, as
 * Computers does), or null if it is no longer pending.
 */
export async function fillFormRow(
  tx: Tx,
  tenantId: string,
  id: string,
  input: unknown,
  user: { id: string; email: string },
  appSecret: string,
  opts: { keep: boolean },
) {
  const [row] = await tx
    .select()
    .from(formRequests)
    .where(and(eq(formRequests.tenantId, tenantId), eq(formRequests.id, id)));
  if (!row || row.status !== "pending" || row.expiresAt.getTime() < Date.now()) return null;
  const values = checkFormValues(row.fields, input);
  const [done] = await tx
    .update(formRequests)
    .set({
      status: opts.keep ? "filled" : "used",
      valuesEnc: opts.keep ? sealFormValues(appSecret, tenantId, id, values) : null,
      filledBy: user.id,
      filledAt: new Date(),
      expiresAt: new Date(Date.now() + FORM_VALUES_TTL_MS),
    })
    .where(and(eq(formRequests.tenantId, tenantId), eq(formRequests.id, id), eq(formRequests.status, "pending")))
    .returning();
  if (!done) return null;
  await logActivity(tx, {
    tenantId,
    actorId: user.id,
    actorEmail: user.email,
    action: "form.filled",
    targetType: "form_request",
    targetId: id,
    detail: { what: filledLine(row.fields.length), fields: row.fields.length },
  });
  return { row: done, values };
}

/** Say no to a form: the bot is told nobody filled it. */
export async function cancelFormRow(tx: Tx, tenantId: string, id: string, user: { id: string; email: string }) {
  const [done] = await tx
    .update(formRequests)
    .set({ status: "cancelled", valuesEnc: null, filledBy: user.id, filledAt: new Date() })
    .where(and(eq(formRequests.tenantId, tenantId), eq(formRequests.id, id), eq(formRequests.status, "pending")))
    .returning();
  if (!done) return null;
  await logActivity(tx, {
    tenantId,
    actorId: user.id,
    actorEmail: user.email,
    action: "form.cancelled",
    targetType: "form_request",
    targetId: id,
    detail: { fields: done.fields.length },
  });
  return done;
}
