import { chmod, rm } from "node:fs/promises";
import http from "node:http";
import { detectLocalServer, withNoThinking } from "@inferazo/models";

/**
 * The coding sandbox's only way out: an OpenAI-compatible endpoint on a unix socket in the turn's folder (mounted
 * at /sock; socat in the container exposes it as 127.0.0.1:11434). Every request is pinned to the configured
 * model, gets the source's key added here (the container never holds it), gets ZDR routing forced on OpenRouter
 * (same fields as packages/models' buildOpenRouterBody, set last), and is counted: a reservation before the call
 * and the reported usage after, so Inferazo Cloud's $2 cap holds for the agent too. Only /v1/models and
 * /v1/chat/completions exist; anything else is 404.
 */
export interface RelayTarget {
  baseUrl: string;
  apiKey?: string;
  model: string;
  openrouter: boolean;
}

export interface RelayUsage {
  model: string;
  provider?: string;
  id?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
}

export interface RelayHooks {
  /** Throw to refuse the call (e.g. the spend cap). Returns a token passed back to after/failed. */
  before?(): Promise<unknown>;
  after?(token: unknown, u: RelayUsage): Promise<void>;
  failed?(token: unknown): Promise<void>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BODY = 8 * 1024 * 1024;

export function relayBody(raw: Record<string, unknown>, t: RelayTarget): Record<string, unknown> {
  const body: Record<string, unknown> = { ...raw, model: t.model };
  if (body.stream === true) body.stream_options = { include_usage: true };
  if (t.openrouter) {
    // The local-server "no thinking" switch becomes OpenRouter's own (as buildOpenRouterBody does).
    const k = body.chat_template_kwargs as { enable_thinking?: boolean } | undefined;
    if (k && k.enable_thinking === false) {
      delete body.chat_template_kwargs;
      body.reasoning = { enabled: false };
    }
    const p = typeof body.provider === "object" && body.provider ? (body.provider as Record<string, unknown>) : {};
    body.provider = { ...p, data_collection: "deny", zdr: true };
  }
  return body;
}

/**
 * A local server gets its own "no thinking" switch when the task asked for none: Ollama ignores the chat-template
 * field and needs reasoning_effort "none" (packages/models/src/thinking.ts has the measurements).
 */
export async function localNoThinking(
  body: Record<string, unknown>,
  t: RelayTarget,
  f: FetchLike,
): Promise<Record<string, unknown>> {
  const k = body.chat_template_kwargs as { enable_thinking?: boolean } | undefined;
  if (t.openrouter || !k || k.enable_thinking !== false) return body;
  return withNoThinking(body, await detectLocalServer(t.baseUrl, { fetch: f, apiKey: t.apiKey }));
}

/** Last "usage" object in a JSON body or an SSE stream. */
export function findUsage(text: string, fallbackModel: string): RelayUsage | null {
  const objs: Record<string, any>[] = [];
  const t = text.trim();
  if (t.startsWith("{")) {
    try {
      objs.push(JSON.parse(t));
    } catch {}
  } else {
    for (const l of text.split("\n")) {
      const d = l.startsWith("data:") ? l.slice(5).trim() : "";
      if (!d || d === "[DONE]") continue;
      try {
        objs.push(JSON.parse(d));
      } catch {}
    }
  }
  const last = [...objs].reverse().find((o) => o?.usage);
  if (!last) return null;
  const u = last.usage;
  return {
    model: String(last.model ?? fallbackModel),
    provider: last.provider ? String(last.provider) : undefined,
    id: last.id ? String(last.id) : undefined,
    promptTokens: Number(u.prompt_tokens ?? 0),
    completionTokens: Number(u.completion_tokens ?? 0),
    costUsd: typeof u.cost === "number" ? u.cost : null,
  };
}

export async function startRelay(
  socketPath: string,
  target: RelayTarget,
  hooks: RelayHooks = {},
  f: FetchLike = fetch,
  maxCalls = 300,
): Promise<{ close(): Promise<void>; calls(): number }> {
  await rm(socketPath, { force: true });
  let calls = 0;
  const server = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: target.model, object: "model" }] });
    }
    if (req.method !== "POST" || url !== "/v1/chat/completions") return send(404, { error: "not found" });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on("end", async () => {
      if (++calls > maxCalls) return send(429, { error: "This task reached its model-call limit" });
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, { error: "body must be JSON" });
      }
      let token: unknown;
      try {
        token = await hooks.before?.();
      } catch (e) {
        return send(402, { error: (e as Error).message });
      }
      try {
        const up = await f(`${target.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
          },
          body: JSON.stringify(await localNoThinking(relayBody(raw, target), target, f)),
          signal: AbortSignal.timeout(600_000),
        });
        res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
        let seen = "";
        if (up.body) {
          const reader = up.body.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            seen += dec.decode(value, { stream: true });
            if (seen.length > 4_000_000) seen = seen.slice(-200_000);
            res.write(value);
          }
        }
        res.end();
        const u = up.ok ? findUsage(seen, target.model) : null;
        if (u) await hooks.after?.(token, u);
        else await hooks.failed?.(token);
      } catch (e) {
        await hooks.failed?.(token);
        if (!res.headersSent) send(502, { error: `model server did not answer: ${(e as Error).message}` });
        else res.end();
      }
    });
  });
  await new Promise<void>((ok, bad) => {
    server.once("error", bad);
    server.listen(socketPath, ok);
  });
  // The sandbox runs as uid 65534; the socket lives in this turn's private folder.
  await chmod(socketPath, 0o666);
  return {
    calls: () => calls,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections?.();
      }).then(() => rm(socketPath, { force: true })),
  };
}
