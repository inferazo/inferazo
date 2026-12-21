import { createRun } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { assertId, botError } from "@/lib/server/bots";
import { HttpError, readJson } from "@/lib/server/http";
import { apiAuth, apiHandle } from "@/lib/server/public-api";
import { db } from "@/lib/server/services";
import { assertTrialActive, getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/**
 * Start a bot run (trigger "api"). The worker runs it in its sandbox with the bot's own tools and approval rules;
 * poll GET /api/v1/bots/runs/{id}. Tool calls that need approval wait for a person, as in the app.
 */
export const POST = apiHandle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await apiAuth(req, "bots");
  const { id } = await params;
  assertId(id);
  const b = await readJson<{ input?: unknown }>(req);
  const text = typeof b?.input === "string" ? b.input.trim().slice(0, 8000) : "";
  if (!text) throw new HttpError(400, "input is required: what the bot should do");
  const run = await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    return createRun(tx, ctx.tenantId, { botId: id, trigger: "api", input: text, createdBy: ctx.userId }).catch(
      botError,
    );
  });
  return Response.json({ run: { id: run.id, status: run.status } }, { status: 202 });
});
