import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { type ChatTurn, proposeRoutineChange } from "@/lib/server/routine-chat";

export const dynamic = "force-dynamic";

/**
 * Ask for changes: { messages: [{role, content}] } → { reply, proposal: { diff, patch } | null }. Nothing is saved;
 * accepting sends `patch` to PATCH /api/bots/routines/{id}.
 */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const { messages } = await readJson<{ messages?: ChatTurn[] }>(req);
  return json(await proposeRoutineChange(ctx, id, Array.isArray(messages) ? messages : []));
});
