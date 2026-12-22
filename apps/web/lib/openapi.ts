/**
 * The public API's OpenAPI 3.1 description, built here and served at /api/openapi.json (and as a readable page at
 * /api/docs). A unit test checks that every route under app/api/v1 is described and every described path exists.
 */
type Schema = Record<string, unknown>;

const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const jsonBody = (schema: Schema, description?: string) => ({
  required: true,
  ...(description ? { description } : {}),
  content: { "application/json": { schema } },
});
const ok = (schema: Schema, description = "OK") => ({ description, content: { "application/json": { schema } } });
const errors = {
  "401": { description: "Missing, invalid or revoked key", content: { "application/json": { schema: ref("Error") } } },
  "403": { description: "The key lacks this scope", content: { "application/json": { schema: ref("Error") } } },
  "429": {
    description: "Rate limit reached (see Retry-After)",
    headers: { "Retry-After": { schema: { type: "integer" } } },
    content: { "application/json": { schema: ref("Error") } },
  },
};
const idParam = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });

export function openApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Inferazo API",
      version: "1.0.0",
      description:
        "Your workspace's models, documents, bots and activity log. Authenticate with a workspace API key (Settings → API keys): `Authorization: Bearer izapi.…`. Each key has scopes (chat, documents, bots, activity:read) and a per-minute rate limit. Model calls are metered like Ask and appear in the Activity log. The chat endpoints are OpenAI-compatible: point an OpenAI client's base URL at `<server>/api/v1`.",
    },
    servers: [{ url: `${serverUrl.replace(/\/+$/, "")}/api/v1` }],
    security: [{ apiKey: [] }],
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "A workspace API key, izapi.…" } },
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: { message: { type: "string" }, type: { type: "string" }, code: { type: ["string", "null"] } },
            },
          },
        },
        Message: {
          type: "object",
          required: ["role", "content"],
          properties: { role: { enum: ["system", "user", "assistant"] }, content: { type: "string" } },
        },
        Citation: {
          type: "object",
          properties: {
            n: { type: "integer" },
            documentId: { type: "string" },
            filename: { type: "string" },
            page: { type: ["integer", "null"] },
            chunkIndex: { type: "integer" },
            snippet: { type: "string" },
          },
        },
        Usage: {
          type: "object",
          properties: {
            prompt_tokens: { type: "integer" },
            completion_tokens: { type: "integer" },
            total_tokens: { type: "integer" },
            cost_usd: { type: ["number", "null"] },
          },
        },
        Document: {
          type: "object",
          properties: {
            id: { type: "string" },
            filename: { type: "string" },
            status: { type: "string" },
            createdAt: { type: "string", format: "date-time" },
          },
        },
        Run: {
          type: "object",
          properties: {
            id: { type: "string" },
            botId: { type: "string" },
            status: { type: "string", description: "queued, running, waiting, done, failed …" },
            result: { type: ["string", "null"] },
            error: { type: ["string", "null"] },
          },
        },
      },
    },
    paths: {
      "/models": {
        get: {
          summary: "List the models this workspace's chat completions use",
          tags: ["Chat"],
          "x-scope": "chat",
          responses: {
            "200": ok({
              type: "object",
              properties: {
                object: { const: "list" },
                data: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } },
              },
            }),
            ...errors,
          },
        },
      },
      "/chat/completions": {
        post: {
          summary: "OpenAI-compatible chat completion",
          description:
            "Uses the workspace's model (app.inferazo.com: one of the two zero-data-retention models; on-prem: the Ask model). `stream: true` answers as server-sent events in OpenAI's chunk format. `use_workspace_documents: true` answers the last user message from the workspace's documents, with numbered citations (or says it is not in the documents).",
          tags: ["Chat"],
          "x-scope": "chat",
          requestBody: jsonBody({
            type: "object",
            required: ["messages"],
            properties: {
              model: { type: "string", description: "Omit or 'default' for the workspace's model" },
              messages: { type: "array", items: ref("Message"), maxItems: 60 },
              max_tokens: { type: "integer" },
              temperature: { type: "number" },
              stream: { type: "boolean" },
              use_workspace_documents: { type: "boolean" },
            },
          }),
          responses: {
            "200": ok({
              type: "object",
              properties: {
                id: { type: "string" },
                object: { const: "chat.completion" },
                model: { type: "string" },
                choices: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      message: {
                        type: "object",
                        properties: {
                          role: { const: "assistant" },
                          content: { type: "string" },
                          citations: { type: "array", items: ref("Citation") },
                        },
                      },
                      finish_reason: { type: "string" },
                    },
                  },
                },
                usage: ref("Usage"),
                citations: { type: "array", items: ref("Citation") },
              },
            }),
            "402": { description: "The workspace's spend cap is reached" },
            "404": { description: "Unknown model" },
            ...errors,
          },
        },
      },
      "/ask": {
        post: {
          summary: "Ask the workspace's documents (answer with citations)",
          tags: ["Chat"],
          "x-scope": "chat",
          requestBody: jsonBody({
            type: "object",
            required: ["question"],
            properties: { question: { type: "string", maxLength: 4000 } },
          }),
          responses: {
            "200": ok({
              type: "object",
              properties: {
                answer: { type: "string" },
                citations: { type: "array", items: ref("Citation") },
                model: { type: "string" },
                usage: ref("Usage"),
              },
            }),
            ...errors,
          },
        },
      },
      "/documents": {
        get: {
          summary: "List documents",
          tags: ["Documents"],
          "x-scope": "documents",
          responses: {
            "200": ok({ type: "object", properties: { documents: { type: "array", items: ref("Document") } } }),
            ...errors,
          },
        },
        post: {
          summary: "Upload a document (PDF, DOCX or image, up to 25 MB); parsed and indexed before the answer",
          tags: ["Documents"],
          "x-scope": "documents",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: { type: "object", properties: { file: { type: "string", format: "binary" } } },
              },
            },
          },
          responses: { "201": ok({ type: "object", properties: { document: ref("Document") } }, "Created"), ...errors },
        },
      },
      "/documents/{id}": {
        get: {
          summary: "One document",
          tags: ["Documents"],
          "x-scope": "documents",
          parameters: [idParam("id")],
          responses: { "200": ok({ type: "object", properties: { document: ref("Document") } }), ...errors },
        },
        delete: {
          summary: "Delete a document and its search index entries",
          tags: ["Documents"],
          "x-scope": "documents",
          parameters: [idParam("id")],
          responses: { "200": ok({ type: "object", properties: { deleted: { const: true } } }), ...errors },
        },
      },
      "/bots": {
        get: {
          summary: "List bots",
          tags: ["Bots"],
          "x-scope": "bots",
          responses: { "200": ok({ type: "object", properties: { bots: { type: "array" } } }), ...errors },
        },
      },
      "/bots/{id}/runs": {
        post: {
          summary: "Start a bot run (trigger it); poll /bots/runs/{id}",
          tags: ["Bots"],
          "x-scope": "bots",
          parameters: [idParam("id")],
          requestBody: jsonBody({
            type: "object",
            required: ["input"],
            properties: { input: { type: "string", maxLength: 8000 } },
          }),
          responses: { "202": ok({ type: "object", properties: { run: ref("Run") } }, "Queued"), ...errors },
        },
      },
      "/bots/runs/{id}": {
        get: {
          summary: "A run's status and result",
          tags: ["Bots"],
          "x-scope": "bots",
          parameters: [idParam("id")],
          responses: { "200": ok({ type: "object", properties: { run: ref("Run") } }), ...errors },
        },
      },
      "/activity": {
        get: {
          summary: "The workspace's Activity log, newest first",
          tags: ["Activity"],
          "x-scope": "activity:read",
          parameters: [
            { name: "since", in: "query", schema: { type: "string", format: "date-time" } },
            { name: "action", in: "query", schema: { type: "string" }, description: "Prefix, e.g. connector." },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000 } },
          ],
          responses: { "200": ok({ type: "object", properties: { activity: { type: "array" } } }), ...errors },
        },
      },
    },
  };
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** A self-contained, script-free reference page built from the spec. */
export function apiDocsHtml(spec: ReturnType<typeof openApiSpec>): string {
  const base = spec.servers[0]?.url ?? "";
  const rows = Object.entries(spec.paths)
    .flatMap(([p, ops]) =>
      Object.entries(ops as Record<string, { summary: string; description?: string; "x-scope": string }>).map(
        ([m, o]) =>
          `<tr><td><code>${m.toUpperCase()}</code></td><td><code>${esc(p)}</code></td><td>${esc(o.summary)}${o.description ? `<div class="d">${esc(o.description)}</div>` : ""}</td><td><code>${esc(o["x-scope"])}</code></td></tr>`,
      ),
    )
    .join("\n");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inferazo API</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:.5rem;text-align:left;vertical-align:top}code,pre{font-family:ui-monospace,monospace;font-size:13px}pre{background:#f5f5f5;padding:.8rem;overflow:auto}.d{color:#555;font-size:13px;margin-top:.2rem}</style></head><body>
<h1>Inferazo API</h1>
<p>${esc(spec.info.description)}</p>
<p>Base URL: <code>${esc(base)}</code> · Machine-readable: <a href="/api/openapi.json">/api/openapi.json</a> (OpenAPI 3.1).</p>
<h2>Quick start</h2>
<pre>curl ${esc(base)}/chat/completions \\
  -H "Authorization: Bearer $INFERAZO_API_KEY" -H "content-type: application/json" \\
  -d '{"messages":[{"role":"user","content":"What is our notice period?"}],"use_workspace_documents":true}'</pre>
<pre>from openai import OpenAI
client = OpenAI(base_url="${esc(base)}", api_key=os.environ["INFERAZO_API_KEY"])
client.chat.completions.create(model="default", messages=[{"role": "user", "content": "Hello"}])</pre>
<h2>Endpoints</h2>
<table><thead><tr><th>Method</th><th>Path</th><th>What</th><th>Scope</th></tr></thead><tbody>
${rows}
</tbody></table>
<h2>Limits and errors</h2>
<p>Each key has a per-minute limit (set when it is made, 1–600); past it you get 429 with Retry-After. Model calls count against the workspace's spend cap (402 once reached). Errors have the OpenAI shape <code>{"error":{"message","type","code"}}</code>. A key acts as the admin who made it and stops working when it is revoked or that person stops being an admin.</p>
</body></html>`;
}
