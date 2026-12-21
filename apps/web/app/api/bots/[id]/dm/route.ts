import { openDm, saveDmPrefs } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * My direct conversation with this bot (made on first open): its room slug for the messages and stream routes, the
 * bot, and my choices. ?user=<id> opens someone else's, for an owner/admin when the workspace allows it (logged).
 */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const as = new URL(req.url).searchParams.get("user");
  if (as) assertId(as);
  return json(await openDm(ctx, id, as));
});

/**
 * My call choices for this conversation, any of { voice, speed, language, mode } (mode: "handsfree" or "ptt"); null
 * clears one.
 */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const b = await readJson<Record<string, unknown>>(req);
  return json({ prefs: await saveDmPrefs(ctx, id, b && typeof b === "object" ? b : {}) });
});
