import { createRun } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { assertId, botError } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { assertTrialActive, getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/** Run a bot once now ("Run once now"). The worker picks it up and runs it in its sandbox. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const { input } = await readJson<{ input?: string }>(req);
  const text = (input ?? "").trim();
  if (!text) throw new HttpError(400, "Say what the bot should do");
  const run = await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    return createRun(tx, ctx.tenantId, { botId: id, trigger: "manual", input: text, createdBy: ctx.userId }).catch(
      botError,
    );
  });
  return json({ run: { id: run.id, status: run.status } }, 202);
});
