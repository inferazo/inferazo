import { reply } from "@/lib/server/coding/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** A follow-up: the agent continues in the same work tree. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ text?: unknown }>(req);
  await reply(ctx, (await params).id, String(b.text ?? ""));
  return json({ ok: true }, 202);
});
