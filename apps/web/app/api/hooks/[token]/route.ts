import { fireRoutine, hashHookToken, maxHookBytes, recordSkipped, verifyHookSignature } from "@inferazo/bots/web";
import { accessOf, loadConfig } from "@inferazo/core";
import { routines, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { HttpError, handle, json } from "@/lib/server/http";
import { hookSigningSecret } from "@/lib/server/routines";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/**
 * Incoming webhook of a "Webhook" trigger: POST https://<app>/api/hooks/<token>. The token in the address is the
 * only thing that names the trigger (and its tenant, through routine_by_hook()). A signed trigger also needs
 * `X-Inferazo-Signature: sha256=<hex HMAC-SHA256 of the raw body>` (or GitHub's X-Hub-Signature-256). The body (JSON,
 * else text) reaches the bot as data, never as instructions. Answers 202 when a run started, 429 over the hourly
 * limit, 409 when the last run is still going, 401 for a bad signature, 404 for an unknown address.
 */
export const POST = handle(async (req, { params }: { params: Promise<{ token: string }> }) => {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HttpError(404, "Not found");
  const mode = loadConfig().mode;
  const limit = maxHookBytes(mode);
  if (Number(req.headers.get("content-length") ?? 0) > limit)
    throw new HttpError(413, `Bodies up to ${limit / 1024} KB`);
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.byteLength > limit) throw new HttpError(413, `Bodies up to ${limit / 1024} KB`);

  const found = await db().execute<{ id: string; tenant_id: string }>(
    sql`select * from routine_by_hook(${hashHookToken(token)})`,
  );
  const hit = found.rows[0];
  if (!hit) throw new HttpError(404, "Not found");

  const out = await withTenant(db(), hit.tenant_id, async (tx) => {
    const [r] = await tx
      .select()
      .from(routines)
      .where(and(eq(routines.tenantId, hit.tenant_id), eq(routines.id, hit.id)));
    if (!r) return { status: 404, body: { error: "Not found" } };
    if (r.hookSecretEnc) {
      const secret = hookSigningSecret(hit.tenant_id, r.id, r.hookSecretEnc);
      const sig = req.headers.get("x-inferazo-signature") ?? req.headers.get("x-hub-signature-256");
      if (!verifyHookSignature(secret, raw, sig)) {
        await recordSkipped(tx, hit.tenant_id, r.id, "bad_signature", "A call with a missing or wrong signature");
        return { status: 401, body: { error: "Bad signature" } };
      }
    }
    if (!r.enabled) return { status: 409, body: { error: "This trigger is paused" } };
    const s = await getSettings(tx, hit.tenant_id);
    // The shared rule (packages/core plans.ts accessOf): until 21 Dec 2026 this looked only at an ended trial, so a
    // workspace whose paid plan had lapsed still ran its webhooks.
    const access = s.plan === "onprem" ? null : accessOf(s);
    if (access && access.level !== "full")
      return { status: 402, body: { error: access.reason ?? "This workspace is read-only" } };

    const text = new TextDecoder().decode(raw);
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON: passed on as text.
    }
    const o = await fireRoutine(
      tx,
      hit.tenant_id,
      r,
      { summary: `Webhook call (${raw.byteLength} bytes)`, data },
      mode,
    );
    if (o.status === "fired") return { status: 202, body: { status: "started", runId: o.run.id } };
    if (o.status === "rate_limited") return { status: 429, body: { error: "Too many calls this hour" } };
    if (o.status === "busy") return { status: 409, body: { error: "The last run has not finished" } };
    return { status: 409, body: { error: o.detail ?? (o.status === "error" ? "Could not start" : o.status) } };
  });
  return json(out.body, out.status);
});

export const GET = handle(async () => {
  throw new HttpError(405, "Send a POST");
});
