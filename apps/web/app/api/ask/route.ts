import { runAnswerCheck } from "@/lib/server/answer-check";
import { ask } from "@/lib/server/ask";
import { requireTenant } from "@/lib/server/context";
import { errorPayload, handle, json, readJson } from "@/lib/server/http";
import { languageFromHeader } from "@/lib/server/web-search";

export const dynamic = "force-dynamic";
/** Deep research runs up to 150 s of searching and reading, then writes the report. */
export const maxDuration = 300;

/**
 * Ask a question. With "stream": true the answer arrives as server-sent events while the model writes:
 * "delta" {text} pieces, "reset" when a second model call starts over (Documents first falling back to General),
 * then "done" with the same body the plain JSON reply has, or "error" {error, code}. With a checker model set, "done"
 * is followed by "checking" {messageId} and "check" {messageId, check} (its review, shown under the answer). Web answers and Deep research
 * also send "step" {kind, text, url?, title?} as they search and read. Stop: the client closes the stream (or aborts
 * the request); the search stops between steps and nothing is saved.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const body = await readJson<{
    question?: string;
    chatId?: string;
    mode?: string;
    stream?: boolean;
    web?: boolean;
    research?: boolean;
    model?: string;
    timeZone?: string;
  }>(req);
  const input = {
    question: body.question ?? "",
    chatId: body.chatId || undefined,
    mode: body.mode || undefined,
    web: body.web === true,
    research: body.research === true,
    model: typeof body.model === "string" && body.model ? body.model : undefined,
    timeZone: typeof body.timeZone === "string" ? body.timeZone.slice(0, 64) : undefined,
    language: languageFromHeader(req.headers.get("accept-language")),
  };
  const stop = new AbortController();
  req.signal?.addEventListener("abort", () => stop.abort());
  if (body.stream !== true) {
    const out = await ask(ctx, input, undefined, stop.signal);
    if (!out.checkPending) return json(out);
    const check = await runAnswerCheck(ctx, out.chatId as string, out.message.id, stop.signal);
    return json({ ...out, message: { ...out.message, check } });
  }

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {}
      };
      try {
        const out = await ask(
          ctx,
          input,
          (e) =>
            e.type === "delta"
              ? send("delta", { text: e.text })
              : e.type === "step"
                ? send("step", e.step)
                : send("reset", {}),
          stop.signal,
        );
        send("done", out);
        // Second opinion: the answer is already shown; the checker's issues follow under it.
        if (out.checkPending) {
          send("checking", { messageId: out.message.id });
          const check = await runAnswerCheck(ctx, out.chatId as string, out.message.id, stop.signal);
          send("check", { messageId: out.message.id, check });
        }
      } catch (e) {
        const { status, body: err } = errorPayload(e);
        send("error", { ...err, status });
      } finally {
        try {
          controller.close();
        } catch {}
      }
    },
    // The person pressed Stop (the client closed the stream): stop searching and reading.
    cancel() {
      stop.abort();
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
