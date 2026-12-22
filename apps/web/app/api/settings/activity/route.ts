import { randomBytes } from "node:crypto";
import { resetForwardCursor, tenantSettings, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import {
  activitySettings,
  cleanForwardConfig,
  describeDestination,
  type ForwardConfig,
  forwardTarget,
  RETENTION,
  retentionOf,
} from "@/lib/server/activity";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { getFeature, getFeatureSecrets, setFeature } from "@/lib/server/features";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await withTenant(db(), ctx.tenantId, (tx) => activitySettings(tx, ctx.tenantId)));
});

/**
 * { retentionDays?: number, forwarding?: { forwardEnabled, kind, host, port, transport, facility, hostname, caPem, url },
 *   rotateWebhookSecret?: boolean }. A webhook gets a signing secret made here, shown once in this answer.
 */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const body = await readJson<{ retentionDays?: number; forwarding?: ForwardConfig; rotateWebhookSecret?: boolean }>(
    req,
  );
  let newSecret: string | null = null;
  await withTenant(db(), ctx.tenantId, async (tx) => {
    if (body.retentionDays !== undefined) {
      const cur = await retentionOf(tx, ctx.tenantId);
      if (cur.fixed) throw new HttpError(400, `app.inferazo.com keeps the activity log for ${RETENTION.trial} days`);
      const d = Number(body.retentionDays);
      if (!Number.isInteger(d) || d < RETENTION.min || d > RETENTION.max)
        throw new HttpError(400, `Keep the log between ${RETENTION.min} days and 7 years (${RETENTION.max} days)`);
      await tx
        .update(tenantSettings)
        .set({ activityRetentionDays: d, updatedAt: new Date() })
        .where(eq(tenantSettings.tenantId, ctx.tenantId));
    }
    if (body.forwarding !== undefined || body.rotateWebhookSecret) {
      const before = (await getFeature<ForwardConfig & Record<string, unknown>>(tx, ctx.tenantId, "activity")).config;
      const next = body.forwarding !== undefined ? cleanForwardConfig(body.forwarding) : (before as ForwardConfig);
      const secrets = (await getFeatureSecrets(tx, ctx.tenantId, "activity")) ?? {};
      let secretsChanged = false;
      if (next.kind === "webhook" && (!secrets.webhookSecret || body.rotateWebhookSecret)) {
        newSecret = `whsec_${randomBytes(32).toString("base64url")}`;
        secrets.webhookSecret = newSecret;
        secretsChanged = true;
      }
      if (next.forwardEnabled) {
        const target = await forwardTarget(next, secrets).catch((e) => {
          throw new HttpError(400, (e as Error).message);
        });
        if (!target) throw new HttpError(400, "Fill in where to send the log first");
      }
      // Replace the whole config (fields of the other kind are dropped).
      const cleared = Object.fromEntries(Object.keys(before).map((k) => [k, null]));
      await setFeature(
        tx,
        ctx.tenantId,
        "activity",
        { ...cleared, ...next },
        ctx.userId,
        secretsChanged ? secrets : undefined,
      );
      const moved =
        !!next.forwardEnabled &&
        (!before.forwardEnabled || describeDestination(before as ForwardConfig) !== describeDestination(next));
      if (moved) await resetForwardCursor(tx, ctx.tenantId);
    }
  });
  if (body.retentionDays !== undefined)
    await audit(ctx, "admin.activity_retention", "tenant", ctx.tenantId, { retentionDays: body.retentionDays });
  if (body.forwarding !== undefined || body.rotateWebhookSecret)
    await audit(ctx, "admin.activity_forwarding", "tenant", ctx.tenantId, {
      forwardEnabled: !!body.forwarding?.forwardEnabled,
      destination: body.forwarding ? describeDestination(cleanForwardConfig(body.forwarding)) : undefined,
      ...(newSecret ? { secret: "new signing secret made" } : {}),
    });
  const out = await withTenant(db(), ctx.tenantId, (tx) => activitySettings(tx, ctx.tenantId));
  return json({ ...out, ...(newSecret ? { webhookSecret: newSecret } : {}) });
});
