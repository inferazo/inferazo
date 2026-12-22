import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, FIX, fakeRequests, inviteLink, newTenant, signIn, uploadFile } from "./helpers";

/**
 * End-to-end over HTTP against `next start` in saas mode. Covers tenant isolation through every API
 * route (tenant B holding A's ids), the RAG smoke test with citations, ZDR routing on the wire,
 * the spend cap, the trial end and the activity log.
 */
const env = inject("saas");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let tenantA = "";
let tenantB = "";
let docA = "";
let chatA = "";
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@firm-a.example", "Firm A"));
  ({ c: B, tenantId: tenantB } = await newTenant(base, outbox, "bob@firm-b.example", "Firm B"));
});
afterAll(async () => {
  await owner.end();
});

describe("saas: sign-up and trial", () => {
  it("anyone can sign up by magic link and gets a 7-day trial with a $2 cap", async () => {
    const me = await A.json("GET", "/api/me");
    expect(me.mode).toBe("saas");
    expect(me.role).toBe("owner");
    expect(me.plan).toBe("trial");
    expect(me.spend.capUsd).toBe(2);
    const days = (new Date(me.trialEndsAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
  });

  it("unauthenticated API calls get 401", async () => {
    const r = await fetch(`${base}/api/documents`);
    expect(r.status).toBe(401);
  });
});

describe("RAG smoke test with citations", () => {
  it("indexes an upload and answers with a citation to it", async () => {
    const up = await uploadFile(A, path.join(FIX, "lease.pdf"));
    docA = up.document.id;
    expect(up.document.status).toBe("ready");
    expect(up.document.chunks).toBeGreaterThan(0);
    await fetch(`${fake}/__reset`);
    const r = await A.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    chatA = r.chatId;
    expect(r.message.content).toContain("[1]");
    expect(r.message.content).toContain("90 days");
    expect(r.message.citations[0]).toMatchObject({ n: 1, documentId: docA, filename: "lease.pdf", page: 1 });
  });

  it("streams the answer while the model writes it, then the saved message (ZDR routing kept)", async () => {
    await fetch(`${fake}/__reset`);
    const res = await A.req("POST", "/api/ask", {
      question: "What notice period does the lease require?",
      stream: true,
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = [...text.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map(([, e, d]) => [e, JSON.parse(d!)] as const);
    const deltas = events.filter(([e]) => e === "delta").map(([, d]) => d.text as string);
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    const done = events.find(([e]) => e === "done")![1];
    expect(deltas.join("")).toBe(done.message.content);
    expect(done.message.content).toContain("90 days");
    expect(done.message.citations[0]).toMatchObject({ n: 1, documentId: docA });
    const reqs = await fakeRequests(fake);
    expect(reqs[0].body).toMatchObject({ stream: true, provider: { data_collection: "deny", zdr: true } });
    // Code chats stream too.
    const code = await (
      await A.req("POST", "/api/ask", { question: "const x = 1; why?", mode: "code", stream: true })
    ).text();
    expect(code).toContain("event: delta");
    expect(code).toContain("event: done");
    // A refused question arrives as an error event, not a hang.
    const bad = await (await A.req("POST", "/api/ask", { question: "", stream: true })).text();
    expect(bad).toContain("event: error");
    expect(bad).toContain("Ask a question");
    await fetch(`${fake}/__reset`);
    await A.json("POST", "/api/ask", { question: "What notice period does the lease require?", chatId: chatA });
  });

  it("sends OpenRouter the ZDR routing on the wire, for the open default model", async () => {
    const reqs = await fakeRequests(fake);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].body.provider).toEqual({ data_collection: "deny", zdr: true });
    expect(reqs[0].body.model).toBe("qwen/qwen4-35b-a3b");
  });

  it("switching to the alternative model still sends ZDR routing", async () => {
    await A.json("PATCH", "/api/settings/tenant", { askModel: "google/gemma-4-26b-a4b-it" });
    await fetch(`${fake}/__reset`);
    await A.json("POST", "/api/ask", { question: "Is there a break fee?", chatId: chatA });
    const reqs = await fakeRequests(fake);
    expect(reqs[0].body.model).toBe("google/gemma-4-26b-a4b-it");
    expect(reqs[0].body.provider).toEqual({ data_collection: "deny", zdr: true });
    await A.json("PATCH", "/api/settings/tenant", { askModel: null });
  });

  it("offers Mistral 5 Nano (never the default), sent with ZDR routing", async () => {
    const pick = await A.json("GET", "/api/models?use=ask");
    expect(pick.options.map((o: any) => o.model)).toEqual([
      "qwen/qwen4-35b-a3b",
      "google/gemma-4-26b-a4b-it",
      "mistralai/mistral-5-nano",
      "deepseek/deepseek-v4.1-flash-1214",
      "google/gemma-4-31b-it",
      "mistralai/mistral-5-flash",
      "moonshotai/kimi-k3.1-pro",
      "moonshotai/kimi-k3",
    ]);
    expect(pick.current).toBe("builtin::qwen/qwen4-35b-a3b");
    await fetch(`${fake}/__reset`);
    await A.json("POST", "/api/ask", {
      question: "Is there a break fee?",
      chatId: chatA,
      model: "builtin::mistralai/mistral-5-nano",
    });
    const reqs = await fakeRequests(fake);
    expect(reqs[0].body.model).toBe("mistralai/mistral-5-nano");
    expect(reqs[0].body.provider).toEqual({ data_collection: "deny", zdr: true });
  });

  it("refuses models outside the trial list", async () => {
    const r = await A.patch("/api/settings/tenant", { askModel: "anthropic/claude-opus-5.5" });
    expect(r.status).toBe(400);
  });

  it("records model, tokens and cost in the activity log; no question text by default", async () => {
    await signIn(base, outbox, "ann@firm-a.example"); // a sign-in once the tenant exists is logged to it
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    const call = log.find((l) => l.action === "model.call");
    expect(call).toMatchObject({ model: expect.any(String), promptTokens: 100, completionTokens: 20 });
    expect(call.costUsd).toBeCloseTo(0.0004, 8);
    const q = log.find((l) => l.action === "ask.question");
    expect(q.promptText).toBeNull();
    for (const a of ["auth.sign_in", "document.upload", "tenant.create"])
      expect(log.some((l) => l.action === a)).toBe(true);
  });

  it("stores question text only after the tenant turns it on", async () => {
    await A.json("PATCH", "/api/settings/tenant", { logPromptText: true });
    await A.json("POST", "/api/ask", { question: "Who signs the lease?" });
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    expect(log.find((l) => l.action === "ask.question").promptText).toBe("Who signs the lease?");
    await A.json("PATCH", "/api/settings/tenant", { logPromptText: false });
  });
});

describe("Ask chat modes", () => {
  let generalChat = "";

  it("general: answers from the model alone, never searches the documents, keeps the conversation", async () => {
    await fetch(`${fake}/__reset`);
    const r = await A.json("POST", "/api/ask", {
      question: "What notice period does the lease require?",
      mode: "general",
    });
    generalChat = r.chatId;
    expect(r.mode).toBe("general");
    expect(r.message).toMatchObject({ answerKind: "general", citations: [] });
    expect(r.message.content).toContain("You asked: What notice period does the lease require? (history: 0)");
    // The lease's text was never retrieved, so it never reached the model.
    const sent = JSON.stringify(await fakeRequests(fake));
    expect(sent).not.toContain("Sources:");
    expect(sent).not.toContain("Notice period");
    const second = await A.json("POST", "/api/ask", { question: "And a follow-up?", chatId: generalChat });
    expect(second.message.content).toContain("(history: 2)");
    const reqs = await fakeRequests(fake);
    expect(reqs.at(-1).body.provider).toEqual({ data_collection: "deny", zdr: true }); // same ZDR routing as Ask
    const chat = await A.json("GET", `/api/chats/${generalChat}`);
    expect(chat.chat).toMatchObject({ mode: "general", readOnly: false });
    expect(chat.messages.filter((m: any) => m.role === "assistant").map((m: any) => m.answerKind)).toEqual([
      "general",
      "general",
    ]);
    const list = (await A.json("GET", "/api/chats")).chats;
    expect(list.find((c: any) => c.id === generalChat).mode).toBe("general");
  });

  it("documents first: cites the documents when they cover it, otherwise a labelled general answer", async () => {
    const covered = await A.json("POST", "/api/ask", {
      question: "What notice period does the lease require?",
      mode: "documents_first",
    });
    expect(covered.message.answerKind).toBe("documents");
    expect(covered.message.citations[0]).toMatchObject({ n: 1, filename: "lease.pdf" });
    const off = await A.json("POST", "/api/ask", { question: "Zebra migration facts?", chatId: covered.chatId });
    expect(off.message.answerKind).toBe("general_fallback");
    expect(off.message.content).toContain("You asked: Zebra migration facts?");
  });

  it("changing mode mid-chat applies from the next question and is stored on the chat", async () => {
    const r = await A.json("POST", "/api/ask", {
      question: "Is there a break fee?",
      chatId: generalChat,
      mode: "documents",
    });
    expect(r.message.answerKind).toBe("documents");
    expect((await A.json("GET", `/api/chats/${generalChat}`)).chat.mode).toBe("documents");
    await A.json("POST", "/api/ask", { question: "Back to general", chatId: generalChat, mode: "general" });
    expect((await A.json("GET", `/api/chats/${generalChat}`)).chat.mode).toBe("general");
    expect((await A.post("/api/ask", { question: "x", mode: "web" })).status).toBe(400);
  });

  it("logs the mode on every question and model call, without question text by default", async () => {
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    const q = log.find((l) => l.action === "ask.question" && l.detail?.mode === "general");
    expect(q.detail).toMatchObject({ mode: "general", answer: "general", sources_found: 0 });
    expect(q.promptText).toBeNull();
    expect(log.some((l) => l.action === "model.call" && l.detail?.mode === "general")).toBe(true);
  });

  it("with general chat turned off: me reports it, the API refuses with 403, general chats are read-only", async () => {
    expect((await A.json("GET", "/api/me")).allowGeneralChat).toBe(true);
    await A.json("PATCH", "/api/settings/tenant", { allowGeneralChat: false });
    expect((await A.json("GET", "/api/me")).allowGeneralChat).toBe(false); // the Ask page hides the switch on this
    for (const mode of ["general", "documents_first"]) {
      const r = await A.post("/api/ask", { question: "Hello", mode });
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe("general_chat_off");
    }
    expect((await A.json("GET", `/api/chats/${generalChat}`)).chat.readOnly).toBe(true);
    expect((await A.post("/api/ask", { question: "More?", chatId: generalChat })).status).toBe(403);
    expect((await A.post("/api/ask", { question: "More?", chatId: generalChat, mode: "documents" })).status).toBe(403);
    // Document answers still work.
    const docs = await A.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    expect(docs.message.answerKind).toBe("documents");
    await A.json("PATCH", "/api/settings/tenant", { allowGeneralChat: true });
    expect((await A.json("GET", `/api/chats/${generalChat}`)).chat.readOnly).toBe(false);
  });
});

describe("Ask tabs: code chat, chat rename and delete, deleted sources", () => {
  let C: Client;
  let tenantC = "";
  beforeAll(async () => {
    ({ c: C, tenantId: tenantC } = await newTenant(base, outbox, "cy@firm-c.example", "Firm C"));
  });

  it("old pages and ?tab= links redirect to their Ask tab's own address", async () => {
    for (const [from, to] of [
      ["/voice", "/ask/voice"],
      ["/media", "/ask/images"],
      ["/code", "/ask/code"],
      ["/scribe", "/ask/scribe"],
      ["/bots", "/ask/bots/manage"],
      ["/ask/bots", "/ask/bots/room/general"],
      ["/bots/routines", "/ask/bots/routines"],
      ["/routines", "/ask/bots/routines"],
      ["/bots/room/general", "/ask/bots/room/general"],
      // Ask → Computers was removed: a bot uses its computer from its chat.
      ["/computers", "/ask/bots"],
      ["/ask/computers", "/ask/bots"],
      ["/ask?tab=voice", "/ask/voice"],
      ["/ask?tab=media", "/ask/images"],
    ]) {
      const r = await C.get(from as string);
      expect([303, 307, 308], from).toContain(r.status);
      expect(new URL(r.headers.get("location") ?? "", "http://x").pathname, from).toBe(to);
    }
    for (const p of [
      "/ask",
      "/ask/scribe",
      "/ask/voice",
      "/ask/images",
      "/ask/library",
      "/ask/code",
      "/ask/bots/manage",
      "/ask/bots/routines",
      "/ask/bots/approvals",
      "/ask/bots/email",
      "/ask/bots/chat",
      "/ask/bots/room/general",
      "/settings/computer",
      "/scribe/record",
    ]) {
      expect((await C.get(p)).status, p).toBe(200);
    }
  });

  it("code chat: the coding prompt with ZDR routing, never the documents, logged and listed as a code chat", async () => {
    await uploadFile(C, path.join(FIX, "lease.pdf"), "lease-c.pdf");
    await fetch(`${fake}/__reset`);
    const pasted = "Why does this fail?\nconst x: number = 'a';\n".padEnd(6000, " ");
    const r = await C.json("POST", "/api/ask", { question: pasted, mode: "code" });
    expect(r.mode).toBe("code");
    expect(r.message).toMatchObject({ answerKind: "code", citations: [] });
    expect(r.message.content).toContain("```ts");
    const reqs = await fakeRequests(fake);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].body.messages[0].content).toMatch(/^You are a careful programming assistant/);
    expect(reqs[0].body.provider).toEqual({ data_collection: "deny", zdr: true });
    expect(JSON.stringify(reqs)).not.toContain("Notice period");
    const follow = await C.json("POST", "/api/ask", { question: "And now?", chatId: r.chatId, mode: "code" });
    expect(follow.message.content).toContain("(history: 2)");
    const list = (await C.json("GET", "/api/chats")).chats;
    expect(list.find((c: any) => c.id === r.chatId)).toMatchObject({ mode: "code", title: "Why does this fail?" });
    // A code chat stays a code chat; a documents chat can't become one.
    expect((await C.post("/api/ask", { question: "x", chatId: r.chatId, mode: "documents" })).status).toBe(400);
    const docs = await C.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    expect((await C.post("/api/ask", { question: "x", chatId: docs.chatId, mode: "code" })).status).toBe(400);
    const log = (await C.json("GET", "/api/activity")).activity as any[];
    expect(log.some((l) => l.action === "model.call" && l.detail?.use === "code" && l.costUsd > 0)).toBe(true);
    // Longer than a question may be, within the code limit; over it is refused.
    expect((await C.post("/api/ask", { question: "y".repeat(16_001), mode: "code" })).status).toBe(413);
  });

  it("code chat is metered against the cap and follows the general-chat switch", async () => {
    await owner.query("update tenant_settings set spent_usd = 2 where tenant_id = $1", [tenantC]);
    await fetch(`${fake}/__reset`);
    const r = await C.post("/api/ask", { question: "fix", mode: "code" });
    expect(r.status).toBe(402);
    expect(await fakeRequests(fake)).toHaveLength(0);
    await owner.query("update tenant_settings set spent_usd = 0 where tenant_id = $1", [tenantC]);
    await C.json("PATCH", "/api/settings/tenant", { allowGeneralChat: false });
    expect((await C.post("/api/ask", { question: "fix", mode: "code" })).status).toBe(403);
    await C.json("PATCH", "/api/settings/tenant", { allowGeneralChat: true });
  });

  it("chats can be renamed and deleted by their owner only", async () => {
    const r = await C.json("POST", "/api/ask", { question: "Rename me", mode: "general" });
    const renamed = await C.json("PATCH", `/api/chats/${r.chatId}`, { title: "  Lease   notes  " });
    expect(renamed.title).toBe("Lease notes");
    expect((await C.json("GET", `/api/chats/${r.chatId}`)).chat.title).toBe("Lease notes");
    expect((await C.patch(`/api/chats/${r.chatId}`, { title: "   " })).status).toBe(400);
    expect((await A.patch(`/api/chats/${r.chatId}`, { title: "mine now" })).status).toBe(404);
    expect((await A.del(`/api/chats/${r.chatId}`)).status).toBe(404);
    await C.json("DELETE", `/api/chats/${r.chatId}`);
    expect((await C.get(`/api/chats/${r.chatId}`)).status).toBe(404);
    expect((await C.json("GET", "/api/chats")).chats.some((c: any) => c.id === r.chatId)).toBe(false);
  });

  it("deleting a document removes its passage text from old answers", async () => {
    const up = await uploadFile(C, path.join(FIX, "lease.pdf"), "to-delete.pdf");
    const docs = (await C.json("GET", "/api/documents")).documents as any[];
    for (const d of docs) if (d.id !== up.document.id) await C.json("DELETE", `/api/documents/${d.id}`);
    const r = await C.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    const cite = r.message.citations[0];
    expect(cite).toMatchObject({ documentId: up.document.id, filename: "to-delete.pdf" });
    expect(cite.snippet).toMatch(/notice/i);
    await C.json("DELETE", `/api/documents/${up.document.id}`);
    const chat = await C.json("GET", `/api/chats/${r.chatId}`);
    const shown = chat.messages.find((m: any) => m.role === "assistant").citations[0];
    expect(shown).toMatchObject({ n: 1, filename: "to-delete.pdf", snippet: "", deleted: true });
    // Not kept in the database either.
    const stored = await owner.query("select citations::text as c from messages where tenant_id = $1", [tenantC]);
    for (const row of stored.rows) expect(row.c).not.toContain(cite.snippet.slice(0, 40));
  });
});

describe("tenant isolation over the API: B holds A's ids", () => {
  it("documents: list, read, download and delete", async () => {
    expect((await B.json("GET", "/api/documents")).documents).toEqual([]);
    expect((await B.get(`/api/documents/${docA}`)).status).toBe(404);
    expect((await B.get(`/api/documents/${docA}/file`)).status).toBe(404);
    expect((await B.del(`/api/documents/${docA}`)).status).toBe(404);
    expect((await A.json("GET", `/api/documents/${docA}`)).document.status).toBe("ready");
  });

  it("chats: list, read, delete, and continuing A's chat", async () => {
    expect((await B.json("GET", "/api/chats")).chats).toEqual([]);
    expect((await B.get(`/api/chats/${chatA}`)).status).toBe(404);
    expect((await B.del(`/api/chats/${chatA}`)).status).toBe(404);
    expect((await B.post("/api/ask", { question: "x", chatId: chatA })).status).toBe(404);
    expect((await A.json("GET", `/api/chats/${chatA}`)).messages.length).toBeGreaterThan(0);
  });

  it("vectors: B asking A's question gets no A passages and A's text is never sent to the model", async () => {
    await fetch(`${fake}/__reset`);
    const r = await B.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    expect(r.message.citations).toEqual([]);
    expect(r.message.content).toBe("not in the documents");
    const sent = JSON.stringify(await fakeRequests(fake));
    expect(sent).not.toContain("Notice period");
  });

  it("vectors: B's own upload is searchable by B but its answers cite only B's file", async () => {
    await uploadFile(B, path.join(FIX, "policy.docx"));
    const r = await B.json("POST", "/api/ask", { question: "What is the hotel limit?" });
    for (const c of r.message.citations) expect(c.filename).toBe("policy.docx");
  });

  it("activity log: B sees none of A's rows", async () => {
    const rows = (await B.json("GET", "/api/activity")).activity as any[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.tenantId).toBe(tenantB);
      expect(row.actorEmail ?? "").not.toBe("ann@firm-a.example");
      expect(row.targetId ?? "").not.toBe(docA);
    }
  });

  it("admin routes: B cannot change, remove or cancel A's members or invitations", async () => {
    await A.json("POST", "/api/admin/invitations", { email: "carol@firm-a.example", role: "member" }, 201);
    const { members, invitations } = await A.json("GET", "/api/admin/members");
    const annMember = members[0].id;
    expect((await B.patch(`/api/admin/members/${annMember}`, { role: "member" })).status).toBe(404);
    expect((await B.del(`/api/admin/members/${annMember}`)).status).toBe(404);
    expect((await B.del(`/api/admin/invitations/${invitations[0].id}`)).status).toBe(404);
    const bList = await B.json("GET", "/api/admin/members");
    expect(bList.members.map((m: any) => m.email)).toEqual(["bob@firm-b.example"]);
    expect(bList.invitations).toEqual([]);
  });

  it("better-auth's own organization endpoints don't let B into A's workspace", async () => {
    const r = await B.post("/api/auth/organization/set-active", { organizationId: tenantA });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await B.json("GET", "/api/me")).tenant.id).toBe(tenantB);
    const full = await B.get(`/api/auth/organization/get-full-organization?organizationId=${tenantA}`);
    const body = full.status === 200 ? await full.text() : "";
    expect(body).not.toContain("ann@firm-a.example");
  });

  it("the tenant comes from the session, never the request", async () => {
    const r = await B.json("POST", "/api/ask", {
      question: "notice period",
      tenantId: tenantA,
      organizationId: tenantA,
    });
    for (const c of r.message.citations) expect(c.documentId).not.toBe(docA);
    expect(r.message.content).not.toContain("90 days");
  });
});

describe("roles", () => {
  it("an invited member can ask but cannot read the activity log or manage users", async () => {
    const before = await A.json("GET", "/api/admin/members");
    const inv = before.invitations.find((i: any) => i.email === "carol@firm-a.example");
    const C = await signIn(base, outbox, "carol@firm-a.example");
    expect(inviteLink(outbox, "carol@firm-a.example")).toBe(inv.id);
    // Onboarding offers the waiting invitation (only to the invited address) before making a new workspace.
    const waiting = await C.json("GET", "/api/auth/organization/list-user-invitations");
    expect(waiting.map((i: any) => [i.id, i.organizationName])).toEqual([[inv.id, expect.any(String)]]);
    expect(await B.json("GET", "/api/auth/organization/list-user-invitations")).toEqual([]);
    await C.json("POST", "/api/invitations/accept", { id: inv.id });
    expect((await C.json("GET", "/api/me")).role).toBe("member");
    expect((await C.get("/api/activity")).status).toBe(403);
    expect((await C.post("/api/admin/invitations", { email: "x@y.example" })).status).toBe(403);
    // Same tenant, but chats are private to their author.
    expect((await C.get(`/api/chats/${chatA}`)).status).toBe(404);
    // Members can read workspace documents.
    expect((await C.get(`/api/documents/${docA}`)).status).toBe(200);
  });
});

describe("spend cap and trial end over the API", () => {
  it("refuses questions with 402 once the tenant's spend reaches the cap, without calling the model", async () => {
    await owner.query("update tenant_settings set spent_usd = 2 where tenant_id = $1", [tenantB]);
    await fetch(`${fake}/__reset`);
    const r = await B.post("/api/ask", { question: "What is the hotel limit?" });
    expect(r.status).toBe(402);
    expect((await r.json()).code).toBe("spend_cap_reached");
    expect(await fakeRequests(fake)).toHaveLength(0);
    await owner.query("update tenant_settings set spent_usd = 0 where tenant_id = $1", [tenantB]);
  });

  it("refuses questions after the trial ends", async () => {
    await owner.query("update tenant_settings set trial_ends_at = now() - interval '1 minute' where tenant_id = $1", [
      tenantB,
    ]);
    const r = await B.post("/api/ask", { question: "x" });
    expect(r.status).toBe(402);
    expect((await r.json()).code).toBe("trial_ended");
  });

  it("general chat is metered against the same cap: refused with 402 at the cap, without calling the model", async () => {
    await owner.query("update tenant_settings set spent_usd = 2 where tenant_id = $1", [tenantA]);
    await fetch(`${fake}/__reset`);
    const r = await A.post("/api/ask", { question: "Hello", mode: "general" });
    expect(r.status).toBe(402);
    expect((await r.json()).code).toBe("spend_cap_reached");
    expect(await fakeRequests(fake)).toHaveLength(0);
    await owner.query("update tenant_settings set spent_usd = 0 where tenant_id = $1", [tenantA]);
  });

  it("Inferazo Cloud cannot add its own model sources (no outbound URLs from tenants)", async () => {
    expect(
      (await A.post("/api/settings/model-sources", { kind: "local", name: "x", baseUrl: "http://169.254.169.254/v1" }))
        .status,
    ).toBe(403);
    expect((await A.post("/api/settings/model-sources/test", { baseUrl: "http://169.254.169.254/v1" })).status).toBe(
      403,
    );
  });
});

describe("file storage", () => {
  it("stores files under the tenant's prefix", async () => {
    const r = await owner.query("select tenant_id, storage_key from documents");
    for (const row of r.rows) expect(row.storage_key.startsWith(`tenants/${row.tenant_id}/`)).toBe(true);
  });
});
