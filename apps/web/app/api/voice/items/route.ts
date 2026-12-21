import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { clipsById } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  return json({ clips: await clipsById(ctx, ids) });
});
