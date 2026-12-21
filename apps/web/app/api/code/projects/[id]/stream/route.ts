import { withTenant } from "@inferazo/db";
import { bus } from "@/lib/server/codespace/runtime";
import { projectOf } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Server-sent events for one project: agent steps as they start and end, the thinking line, the agent's draft answer,
 * files changed, approvals, the sandbox and preview state, terminal output. The project is checked against the
 * session's tenant before anything is sent.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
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
      const off = bus.on(id, (e) => send(`data: ${JSON.stringify(e)}\n\n`));
      const ping = setInterval(() => send(": ping\n\n"), 20_000);
      cleanup = () => {
        clearInterval(ping);
        off();
      };
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {}
      });
      send('retry: 3000\ndata: {"type":"ready"}\n\n');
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
