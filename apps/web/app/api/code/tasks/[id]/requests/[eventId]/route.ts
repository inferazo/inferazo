import { decideRequest } from "@/lib/server/coding/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Answer the agent's request (a package): {allow: true} uses the package mirror, if the admin set one up. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string; eventId: string }> }) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ allow?: unknown }>(req);
  const p = await params;
  await decideRequest(ctx, p.id, p.eventId, b.allow === true);
  return json({ ok: true }, 202);
});
