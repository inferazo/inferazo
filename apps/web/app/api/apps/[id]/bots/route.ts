import { setAppBotAccess } from "@/lib/server/apps";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** {botId, access: "none" | "read" | "read_write"}: whether one bot may use this connected account. */
export const PUT = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ botId?: unknown; access?: unknown }>(req);
  return json(await setAppBotAccess(ctx, (await params).id, b.botId, b.access));
});
