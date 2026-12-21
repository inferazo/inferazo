import { speakAnswer } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * { messageId, from?, to?, sinceTurnMs? } — the bot's answer (or the characters from..to of it, while it streams) as
 * speech (mp3) in my chosen voice and speed; made now and not stored.
 */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const b = await readJson<{ messageId?: unknown; from?: unknown; to?: unknown; sinceTurnMs?: unknown }>(req);
  const out = await speakAnswer(ctx, id, b ?? {});
  return new Response(new Uint8Array(out.bytes), {
    headers: { "content-type": out.mime || "audio/mpeg", "cache-control": "no-store" },
  });
});
