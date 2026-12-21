import { sendToSiem } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import { type ForwardConfig, forwardTarget } from "@/lib/server/activity";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { getFeature, getFeatureSecrets } from "@/lib/server/features";
import { HttpError, handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** "Send test event": one made-up event to the saved destination, now, whether or not forwarding is switched on. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { cfg, secrets } = await withTenant(db(), ctx.tenantId, async (tx) => ({
    cfg: (await getFeature<ForwardConfig & Record<string, unknown>>(tx, ctx.tenantId, "activity")).config,
    secrets: await getFeatureSecrets(tx, ctx.tenantId, "activity"),
  }));
  let error: string | null = null;
  try {
    const target = await forwardTarget(cfg as ForwardConfig, secrets);
    if (!target) throw new HttpError(400, "Save where to send the log first");
    const now = new Date().toISOString();
    await sendToSiem(
      target,
      [
        {
          id: `test-${crypto.randomUUID()}`,
          seq: 0,
          hash: "",
          prevHash: "",
          time: now,
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          actorEmail: ctx.email,
          action: "admin.activity_forwarding_test",
          label: "Test event from Inferazo",
          details: ["This is a test. Nothing happened in the workspace."],
          detail: { test: true },
          targetType: null,
          targetId: null,
          model: null,
          promptTokens: null,
          completionTokens: null,
          costUsd: null,
          promptText: null,
        },
      ],
      { test: true },
    );
  } catch (e) {
    if (e instanceof HttpError) throw e;
    error = (e as Error).message.slice(0, 300);
  }
  await audit(
    ctx,
    "admin.activity_forwarding_test",
    "tenant",
    ctx.tenantId,
    error ? { ok: false, error } : { ok: true },
  );
  return json(error ? { ok: false, error } : { ok: true });
});
