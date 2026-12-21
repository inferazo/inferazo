import http from "node:http";

/**
 * A scripted OpenAI-compatible model for bot tests. It streams (pi always streams) and can answer with
 * text or with tool calls. `script(body)` decides each reply from the request, so tests can make a
 * "hijacked" model that obeys an instruction planted in a tool result.
 */
export type Reply = { text: string } | { toolCalls: { name: string; args: Record<string, unknown> }[] };

export interface FakeAgentLlm {
  url: string;
  requests: any[];
  script: (body: any) => Reply;
  /** Models that answer 503 (overloaded), to test backup models; the request is still recorded. */
  failModels?: Set<string>;
  /** When set, a text reply streams word by word with this pause between words (to watch streaming). */
  wordDelayMs?: number;
  close(): Promise<void>;
}

/** Tool results so far in the conversation, newest last. */
export function toolResults(body: any): string[] {
  return (body.messages ?? [])
    .filter((m: any) => m.role === "tool")
    .map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
}

export function lastUser(body: any): string {
  const u = [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user");
  return typeof u?.content === "string" ? u.content : JSON.stringify(u?.content ?? "");
}

/** Tool name as the model sees it: "mail.send" -> "mail__send" (OpenAI names allow no dots). */
export const fn = (n: string) => n.replace(/[^a-zA-Z0-9_-]/g, "__");

export async function startFakeAgentLlm(): Promise<FakeAgentLlm> {
  const state: FakeAgentLlm = {
    url: "",
    requests: [],
    script: () => ({ text: "Done." }),
    close: async () => {},
  };
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const path = (req.url ?? "").replace(/^\/(api\/)?v1/, "");
      if (path === "/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            data: [{ id: "qwen/qwen4-35b-a3b", pricing: { prompt: "0.0000001", completion: "0.0000004" } }],
          }),
        );
      }
      if (path !== "/chat/completions") {
        res.writeHead(404);
        return res.end();
      }
      const body = JSON.parse(raw);
      state.requests.push({ url: req.url, auth: req.headers.authorization ?? null, body });
      if (state.failModels?.has(body.model)) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end('{"error":{"message":"overloaded"}}');
      }
      const reply = state.script(body);
      const id = `gen-${++n}`;
      const base = { id, object: "chat.completion.chunk", created: 0, model: body.model, provider: "FakeZDR" };
      const usage = {
        prompt_tokens: 50,
        completion_tokens: 10,
        total_tokens: 60,
        ...((req.url ?? "").startsWith("/api/v1") ? { cost: 0.0001 } : {}),
      };
      const chunks: unknown[] = [];
      if ("text" in reply && state.wordDelayMs) {
        const words = reply.text.split(/(?<= )/);
        for (const w of words)
          chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: w } }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else if ("text" in reply) {
        chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else {
        chunks.push({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: reply.toolCalls.map((t, i) => ({
                  index: i,
                  id: `call_${n}_${i}`,
                  type: "function",
                  function: { name: fn(t.name), arguments: JSON.stringify(t.args) },
                })),
              },
            },
          ],
        });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      }
      chunks.push({ ...base, choices: [], usage });
      if (body.stream && state.wordDelayMs) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delay = state.wordDelayMs;
        void (async () => {
          for (const c of chunks) {
            res.write(`data: ${JSON.stringify(c)}\n\n`);
            await new Promise((r) => setTimeout(r, delay));
          }
          res.end("data: [DONE]\n\n");
        })();
      } else if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            model: body.model,
            choices: [{ message: { role: "assistant", content: "text" in reply ? reply.text : "" } }],
            usage,
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return state;
}
