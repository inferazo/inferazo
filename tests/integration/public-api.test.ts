import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, FIX, newTenant, signIn } from "./helpers";

/**
 * The public API over HTTP (hosted-trial server, fake OpenRouter): admin-made keys (shown once, hashed), scopes,
 * rate limits, OpenAI-compatible models and chat completions (plain, streamed, with workspace documents and
 * citations), Ask, documents, bot runs, the activity log, tenant isolation and revocation; the OpenAPI spec.
 */
const saas = inject("saas");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;

const call = (key: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/v1${p}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body instanceof FormData || body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });

describe("saas: public API", () => {
  let A: Client;
  let B: Client;
  let keyA = "";
  let keyB = "";
  let docA = "";

  beforeAll(async () => {
    ({ c: A } = await newTenant(base, outbox, "ann@api-a.example", "API A"));
    ({ c: B } = await newTenant(base, outbox, "bob@api-b.example", "API B"));
  });

  it("admins make keys; the key is shown once and only its hint is listed", async () => {
    const made = await A.json(
      "POST",
      "/api/settings/api-keys",
      { name: "Intranet", scopes: ["chat", "documents", "bots", "activity:read"], ratePerMinute: 100 },
      201,
    );
    keyA = made.key;
    expect(keyA).toMatch(/^izapi\./);
    const list = await A.json("GET", "/api/settings/api-keys");
    expect(JSON.stringify(list)).not.toContain(keyA);
    expect(list.keys[0].tokenHint).toMatch(/^izapi\.…/);
    await A.json("POST", "/api/settings/api-keys", { name: "x", scopes: ["root"] }, 400);
    keyB = (await B.json("POST", "/api/settings/api-keys", { name: "B", scopes: ["documents"] }, 201)).key;
    // A member cannot make keys.
    const member = await signIn(base, outbox, "nobody@api-c.example");
    expect((await member.post("/api/settings/api-keys", { name: "m", scopes: ["chat"] })).status).toBe(403);
  });

  it("refuses missing and wrong keys with OpenAI-shaped errors", async () => {
    const r = await fetch(`${base}/api/v1/models`);
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe("invalid_api_key");
    expect((await call(`${keyA}x`, "GET", "/models")).status).toBe(401);
    expect((await call(keyB, "GET", "/models")).status).toBe(403);
  });

  it("lists models and answers OpenAI-compatible chat completions, metered and logged", async () => {
    const m = await (await call(keyA, "GET", "/models")).json();
    expect(m.object).toBe("list");
    expect(m.data.length).toBeGreaterThan(0);
    const r = await call(keyA, "POST", "/chat/completions", {
      model: m.data[0].id,
      messages: [
        { role: "system", content: "You are a helpful assistant for an office team." },
        { role: "user", content: "Hello there" },
      ],
    });
    expect(r.status).toBe(200);
    const c = await r.json();
    expect(c.object).toBe("chat.completion");
    expect(c.choices[0].message.content).toContain("Hello there");
    expect(c.usage.prompt_tokens).toBeGreaterThan(0);
    expect(
      (await call(keyA, "POST", "/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "x" }] }))
        .status,
    ).toBe(404);
    expect((await call(keyA, "POST", "/chat/completions", { messages: [] })).status).toBe(400);
    const act = await A.json("GET", "/api/activity?action=model.call");
    expect(act.activity.some((a: any) => a.targetType === "api_key")).toBe(true);
  });

  it("streams in OpenAI's chunk format", async () => {
    const r = await call(keyA, "POST", "/chat/completions", {
      stream: true,
      messages: [
        { role: "system", content: "You are a helpful assistant for an office team." },
        { role: "user", content: "Stream me" },
      ],
    });
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const text = await r.text();
    const chunks = text
      .split("\n\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)));
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    expect(content).toContain("Stream me");
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
  });

  it("documents: upload, list, ask with citations, delete; another workspace's key sees none of it", async () => {
    const fd = new FormData();
    fd.append("file", new Blob([readFileSync(path.join(FIX, "lease.pdf"))]), "lease.pdf");
    const up = await call(keyA, "POST", "/documents", fd);
    expect(up.status).toBe(201);
    docA = (await up.json()).document.id;
    const list = await (await call(keyA, "GET", "/documents")).json();
    expect(list.documents.map((d: any) => d.id)).toContain(docA);
    expect(JSON.stringify(list)).not.toContain("storageKey");

    const ask = await (
      await call(keyA, "POST", "/ask", { question: "What notice period does the lease require?" })
    ).json();
    expect(ask.citations[0]).toMatchObject({ n: 1, documentId: docA, filename: "lease.pdf" });
    const withDocs = await (
      await call(keyA, "POST", "/chat/completions", {
        use_workspace_documents: true,
        messages: [{ role: "user", content: "What notice period does the lease require?" }],
      })
    ).json();
    expect(withDocs.citations[0].documentId).toBe(docA);

    expect((await call(keyB, "GET", `/documents/${docA}`)).status).toBe(404);
    expect((await (await call(keyB, "GET", "/documents")).json()).documents).toEqual([]);
    expect((await call(keyB, "DELETE", `/documents/${docA}`)).status).toBe(404);
    expect((await call(keyA, "DELETE", `/documents/${docA}`)).status).toBe(200);
    expect((await call(keyA, "GET", `/documents/${docA}`)).status).toBe(404);
  });

  it("bots: list, start a run, read its status", async () => {
    const bot = await A.json("POST", "/api/bots", { name: "API helper", instructions: "Answer briefly." }, 201);
    const botId = bot.bot?.id ?? bot.id;
    const bots = await (await call(keyA, "GET", "/bots")).json();
    expect(bots.bots.map((b: any) => b.id)).toContain(botId);
    const r = await call(keyA, "POST", `/bots/${botId}/runs`, { input: "Say hi" });
    expect(r.status).toBe(202);
    const run = (await r.json()).run;
    const got = await (await call(keyA, "GET", `/bots/runs/${run.id}`)).json();
    expect(got.run).toMatchObject({ id: run.id, botId, trigger: "api" });
    expect((await call(keyB, "GET", `/bots/runs/${run.id}`)).status).toBe(403); // B's key has no bots scope
  });

  it("activity log reads with the activity:read scope", async () => {
    const a = await (await call(keyA, "GET", "/activity?action=admin.api_key&limit=5")).json();
    expect(a.activity.some((x: any) => x.action === "admin.api_key_create")).toBe(true);
    expect((await call(keyA, "GET", "/activity?since=nope")).status).toBe(400);
  });

  it("rate limit gives 429 with Retry-After", async () => {
    const slow = (
      await A.json("POST", "/api/settings/api-keys", { name: "slow", scopes: ["documents"], ratePerMinute: 2 }, 201)
    ).key;
    expect((await call(slow, "GET", "/documents")).status).toBe(200);
    expect((await call(slow, "GET", "/documents")).status).toBe(200);
    const r = await call(slow, "GET", "/documents");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("revoked keys stop at once", async () => {
    const list = await A.json("GET", "/api/settings/api-keys");
    const k = list.keys.find((x: any) => x.name === "Intranet");
    await A.json("DELETE", `/api/settings/api-keys/${k.id}`);
    expect((await call(keyA, "GET", "/documents")).status).toBe(401);
    await B.json("DELETE", `/api/settings/api-keys/${k.id}`, undefined, 404);
  });

  it("serves the OpenAPI spec and a docs page", async () => {
    const spec = await (await fetch(`${base}/api/openapi.json`)).json();
    expect(spec.openapi).toBe("3.1.0");
    expect(Object.keys(spec.paths)).toContain("/chat/completions");
    const html = await (await fetch(`${base}/api/docs`)).text();
    expect(html).toContain("Inferazo API");
  });
});
