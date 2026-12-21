import { deleteCall, endCall, rateCall } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; callId: string }> };

async function ids(req: Request, { params }: P) {
  const ctx = await requireTenant(req);
  const { id, callId } = await params;
  assertId(id);
  assertId(callId);
  return { ctx, id, callId };
}

/** Hang up: { seconds?, interruptions?, avgWaitMs?, mode? } as the browser counted them (logged, no words). */
export const POST = handle(async (req, p: P) => {
  const { ctx, id, callId } = await ids(req, p);
  const b: Record<string, unknown> = await readJson<Record<string, unknown>>(req).catch(() => ({}));
  return json(await endCall(ctx, id, callId, b && typeof b === "object" ? b : {}));
});

/** { feedback: "up" | "down" | null } — thumbs on the call. */
export const PATCH = handle(async (req, p: P) => {
  const { ctx, id, callId } = await ids(req, p);
  const b = await readJson<{ feedback?: unknown }>(req);
  return json(await rateCall(ctx, id, callId, b?.feedback ?? null));
});

/** Delete the call's transcript (its turns); the written follow-up stays. */
export const DELETE = handle(async (req, p: P) => {
  const { ctx, id, callId } = await ids(req, p);
  return json(await deleteCall(ctx, id, callId));
});
