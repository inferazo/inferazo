import { withTenant } from "@inferazo/db";
import { roomForUser } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { roomBus } from "@/lib/server/room-events";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Server-sent events for one room: a "change" event whenever something is posted there (by a person,
 * a bot, or an approval). The client then fetches messages after the last seq it has, through the
 * normal tenant-scoped route. The bus key includes the tenant id from the session, never the client.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ slug: string }> }) => {
  const ctx = await requireTenant(req);
  const { slug } = await params;
  const room = await withTenant(db(), ctx.tenantId, (tx) => roomForUser(tx, ctx, slug));
  const key = `${ctx.tenantId}:${room.id}`;
  const bus = roomBus();
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (s: string) => {
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          cleanup();
        }
      };
      const onChange = () => send("event: change\ndata: {}\n\n");
      const ping = setInterval(() => send(": ping\n\n"), 25_000);
      bus.on(key, onChange);
      cleanup = () => {
        clearInterval(ping);
        bus.off(key, onChange);
      };
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {}
      });
      send("retry: 3000\nevent: ready\ndata: {}\n\n");
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
});
