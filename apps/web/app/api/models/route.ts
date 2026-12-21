import { withTenant } from "@inferazo/db";
import { pickerOption } from "@/lib/server/ask-initial";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { pickableModels } from "@/lib/server/models";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/**
 * The models a person may pick for one message (the model picker under Ask and Code): the models the use allows, by
 * the same rules as the main model (on-prem, OpenRouter only where an admin allowed it for the use). ?use=ask|code
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const use = new URL(req.url).searchParams.get("use") ?? "ask";
  if (use !== "ask" && use !== "code") throw new HttpError(400, "use must be ask or code");
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await getSettings(tx, ctx.tenantId);
    return pickableModels(tx, ctx.tenantId, settings, use);
  });
  return json({
    current: out.current,
    options: out.options.map(pickerOption),
  });
});
