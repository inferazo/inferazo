import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Memory across chats (gap item 1), over HTTP on the hosted-trial server: off by default, saved only when the person
 * turns it on, secrets dropped, relevant memories put into new chats with the "Used N memories" chip, edit / delete /
 * delete all / pause, the admin switch, and isolation between people and between workspaces. A bot's memory page is
 * admin-only.
 */
const env = inject("saas");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client; // owner of workspace A
let M: Client; // a member of workspace A
let C: Client; // owner of workspace C
let tenantA = "";
let owner: pg.Client;

async function ask(c: Client, question: string, chatId?: string) {
  return c.json("POST", "/api/ask", { question, mode: "general", ...(chatId ? { chatId } : {}) });
}
async function items(c: Client, q = "") {
  return (await c.json("GET", `/api/memory${q}`)).items as { id: string; text: string; sourceId: string | null }[];
}
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  let v = await f();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200));
    v = await f();
  }
  return v;
}
const memoryCalls = async () =>
  (await fakeRequests(fake)).filter((r: any) =>
    String(r.body.messages[0]?.content ?? "").startsWith("You pick out what is worth remembering"),
  );

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "mia@memory-a.example", "Memory A"));
  ({ c: C } = await newTenant(base, outbox, "cal@memory-c.example", "Memory C"));
  await A.json("POST", "/api/admin/invitations", { email: "max@memory-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "max@memory-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "max@memory-a.example") });
});
afterAll(async () => {
  await owner.end();
});

describe("memory across chats", () => {
  let first = "";
  it("is off by default: nothing is read or saved", async () => {
    const m = await A.json("GET", "/api/memory");
    expect(m).toMatchObject({ allowed: true, remember: false, paused: false, items: [] });
    await fetch(`${fake}/__reset`);
    await ask(A, "Please always answer me in bullet points from now on.");
    await new Promise((r) => setTimeout(r, 600));
    expect(await memoryCalls()).toHaveLength(0);
    expect(await items(A)).toEqual([]);
  });

  it("when turned on, proposes a memory after a chat; the log keeps no memory text", async () => {
    await A.json("PATCH", "/api/memory", { remember: true });
    const r = await ask(A, "Please always answer me in bullet points from now on.");
    first = r.chatId;
    const list = await until(
      () => items(A),
      (l) => l.length === 1,
    );
    expect(list.map((x) => x.text)).toEqual(["Prefers answers in bullet points"]);
    expect(list[0]?.sourceId).toBe(first);
    const log = await owner.query(
      "SELECT action, detail::text AS d, prompt_text FROM activity_log WHERE tenant_id = $1 AND action LIKE 'memory.%'",
      [tenantA],
    );
    expect(log.rows.map((x) => x.action)).toEqual(expect.arrayContaining(["memory.settings", "memory.add"]));
    for (const row of log.rows) {
      expect(row.d).not.toMatch(/bullet/i);
      expect(row.prompt_text).toBeNull();
    }
    // The extra model call is metered and logged like any other.
    const calls = await owner.query(
      "SELECT count(*)::int AS n FROM activity_log WHERE tenant_id = $1 AND action = 'model.call' AND detail->>'use' = 'memory'",
      [tenantA],
    );
    expect(calls.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it("never saves a secret, even when the model proposes one", async () => {
    await fetch(`${fake}/__reset`);
    await ask(A, "My email password is Winter2026! can you remember it for me?");
    await until(memoryCalls, (c) => c.length === 1);
    await new Promise((r) => setTimeout(r, 500));
    expect((await items(A)).map((x) => x.text)).toEqual(["Prefers answers in bullet points"]);
    const rows = await owner.query("SELECT text FROM memories WHERE tenant_id = $1", [tenantA]);
    expect(rows.rows.map((x) => x.text).join(" ")).not.toMatch(/Winter2026/);
    // Typing one in is refused too.
    const r = await A.post("/api/memory", { text: "Bank PIN is 4455" });
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("memory_secret");
  });

  it("puts relevant memories into a new chat, with the chip, and leaves unrelated questions alone", async () => {
    await fetch(`${fake}/__reset`);
    const r = await ask(A, "Summarise the leave policy for me");
    expect(r.message.memories.map((m: any) => m.text)).toEqual(["Prefers answers in bullet points"]);
    const reqs = (await fakeRequests(fake)).filter(
      (x: any) => !String(x.body.messages[0]?.content).startsWith("You pick out"),
    );
    expect(String(reqs[0].body.messages[0].content)).toContain("- Prefers answers in bullet points");
    const chat = await A.json("GET", `/api/chats/${r.chatId}`);
    expect(chat.messages.at(-1).memories.map((m: any) => m.text)).toEqual(["Prefers answers in bullet points"]);

    await fetch(`${fake}/__reset`);
    const u = await ask(A, "What is the capital of France?");
    expect(u.message.memories).toEqual([]);
    const reqs2 = (await fakeRequests(fake)).filter(
      (x: any) => !String(x.body.messages[0]?.content).startsWith("You pick out"),
    );
    expect(String(reqs2[0].body.messages[0].content)).not.toContain("bullet points");
  });

  it("is never shared: another person and another workspace see nothing and can't touch it", async () => {
    const [mine] = await items(A);
    expect(await items(M)).toEqual([]);
    expect(await items(C)).toEqual([]);
    for (const c of [M, C]) {
      expect((await c.patch(`/api/memory/${mine!.id}`, { text: "Hijacked memory" })).status).toBe(404);
      expect((await c.del(`/api/memory/${mine!.id}`)).status).toBe(404);
      await c.json("DELETE", "/api/memory");
    }
    expect(await items(A)).toHaveLength(1);
    // Another person's questions never get A's memories, even when they match.
    await M.json("PATCH", "/api/memory", { remember: false });
    const r = await ask(M, "Summarise the leave policy for me");
    expect(r.message.memories).toEqual([]);
    // A deleted chat link from another tenant can't be used to read memories through the chat API either.
    expect((await C.get(`/api/chats/${first}`)).status).toBe(404);
  });

  it("edit, pause, delete one, delete all", async () => {
    const [m] = await items(A);
    await A.json("PATCH", `/api/memory/${m!.id}`, { text: "Prefers short answers in bullet points" });
    expect((await items(A))[0]?.text).toBe("Prefers short answers in bullet points");
    expect((await A.patch(`/api/memory/${m!.id}`, { text: "token sk-abcdefghijklmnop12345" })).status).toBe(400);

    await A.json("PATCH", "/api/memory", { paused: true });
    await fetch(`${fake}/__reset`);
    const p = await ask(A, "Summarise the leave policy for me, and I work on the Smith account.");
    expect(p.message.memories).toEqual([]);
    await new Promise((r) => setTimeout(r, 500));
    expect(await memoryCalls()).toHaveLength(0);
    await A.json("PATCH", "/api/memory", { paused: false });

    await A.json("POST", "/api/memory", { text: "Works on the Smith account" }, 201);
    expect((await A.post("/api/memory", { text: "Works on the Smith account" })).status).toBe(409);
    expect(await items(A)).toHaveLength(2);
    await A.json("DELETE", `/api/memory/${m!.id}`);
    expect((await items(A)).map((x) => x.text)).toEqual(["Works on the Smith account"]);
    await A.json("POST", "/api/memory", { text: "Uses Xero for invoicing" }, 201);
    expect((await A.json("DELETE", "/api/memory")).deleted).toBe(2);
    expect(await items(A)).toEqual([]);
    const left = await owner.query("SELECT count(*)::int AS n FROM memories WHERE tenant_id = $1 AND owner_id <> ''", [
      tenantA,
    ]);
    expect(left.rows[0].n).toBe(0);
  });

  it("the admin can turn memory off for the workspace; members can't", async () => {
    expect((await M.patch("/api/settings/tenant", { allowMemory: false })).status).toBe(403);
    await A.json("POST", "/api/memory", { text: "Works on the Smith account" }, 201);
    await A.json("PATCH", "/api/settings/tenant", { allowMemory: false });
    expect((await A.json("GET", "/api/me")).allowMemory).toBe(false);
    const r = await ask(A, "Draft the Smith renewal email");
    expect(r.message.memories).toEqual([]);
    const on = await A.patch("/api/memory", { remember: true });
    expect(on.status).toBe(403);
    expect((await A.post("/api/memory", { text: "Uses Xero" })).status).toBe(403);
    await A.json("PATCH", "/api/settings/tenant", { allowMemory: true });
    const back = await ask(A, "Draft the Smith renewal email");
    expect(back.message.memories.map((m: any) => m.text)).toEqual(["Works on the Smith account"]);
  });

  it("a bot's memory page is for that workspace's admins only", async () => {
    const { bot } = await A.json("POST", "/api/bots", { name: "Memo", instructions: "Help with accounts." }, 201);
    const q = `?bot=${bot.id}`;
    expect((await A.json("GET", `/api/memory${q}`)).owner).toMatchObject({ type: "bot", name: "Memo" });
    expect((await M.get(`/api/memory${q}`)).status).toBe(403);
    expect((await C.get(`/api/memory${q}`)).status).toBe(404);
    await A.json("POST", `/api/memory${q}`, { text: "Jane is the Smith account's contact" }, 201);
    await A.json("PATCH", `/api/memory${q}`, { remember: true });
    expect((await items(A, q)).map((x) => x.text)).toEqual(["Jane is the Smith account's contact"]);
    // Separate from the admin's own memory.
    expect((await items(A)).map((x) => x.text)).not.toContain("Jane is the Smith account's contact");
    // Deleting the bot deletes its memory.
    await A.json("DELETE", `/api/bots/${bot.id}`);
    const left = await owner.query(
      "SELECT count(*)::int AS n FROM memories WHERE owner_type = 'bot' AND owner_id = $1",
      [bot.id],
    );
    expect(left.rows[0].n).toBe(0);
  });

  it("a question that asks two things uses the memory for each (QA, 18 Dec 2026), and 'about me' uses them all", async () => {
    // Real embedder: "Works in Nairobi." scores 0.491 against the whole question (under the 0.5 bar) and 0.546
    // against its part "where do I work?" (packages/db/src/memory.ts memoryQueries).
    await C.json("POST", "/api/memory", { text: "Favourite colour is teal" }, 201);
    await C.json("POST", "/api/memory", { text: "Works in Nairobi." }, 201);
    await fetch(`${fake}/__reset`);
    const r = await ask(C, "What's my favourite colour and where do I work?");
    expect(r.message.memories.map((m: any) => m.text).sort()).toEqual([
      "Favourite colour is teal",
      "Works in Nairobi.",
    ]);
    const [req] = await fakeRequests(fake);
    const system = String(req.body.messages[0].content);
    expect(system).toContain("- Works in Nairobi.");
    expect(system).toMatch(/never say you can't see something listed here/);
    const all = await ask(C, "What do you know about me?");
    expect(all.message.memories).toHaveLength(2);
    // Unrelated questions still get none.
    expect((await ask(C, "What is the capital of France?")).message.memories).toEqual([]);
  });
});
