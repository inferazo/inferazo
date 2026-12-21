import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Ask's Web switch and Deep research on the hosted-trial server, against a stand-in SearXNG and stand-in pages
 * (tests/integration/fake-llm.ts): links cited, page text fenced as data, live steps, Stop saves nothing but logs the
 * spend, the admin switch, and no web search in code chats.
 */
const env = inject("saas");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
let A: Client;
let M: Client;
let tenantA = "";
let owner: pg.Client;

/** POST /api/ask with stream: true; collects every event. `stopAfter` closes the stream at that event kind. */
async function streamAsk(c: Client, body: Record<string, unknown>, stopAfter?: string) {
  const ctl = new AbortController();
  const events: { event: string; data: any }[] = [];
  const headers = { origin: base, cookie: (c as any).cookieHeader(), "content-type": "application/json" };
  try {
    const r = await fetch(`${base}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, stream: true }),
      signal: ctl.signal,
    });
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i = buf.indexOf("\n\n");
      while (i >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /event: (\S+)/.exec(block)?.[1] ?? "message";
        const data = JSON.parse(/data: (.*)/.exec(block)?.[1] ?? "null");
        events.push({ event: ev, data });
        if (stopAfter && ev === "step" && data.kind === stopAfter) ctl.abort();
        i = buf.indexOf("\n\n");
      }
    }
  } catch (e) {
    if (!ctl.signal.aborted) throw e;
  }
  return events;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "wes@web-a.example", "Web A"));
  await A.json("POST", "/api/admin/invitations", { email: "wren@web-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "wren@web-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "wren@web-a.example") });
});
afterAll(async () => {
  await owner.end();
});

describe("web search in Ask", () => {
  it("is offered when a search service is set up", async () => {
    expect((await A.json("GET", "/api/me")).webSearch).toEqual({ allowed: true, available: true });
  });

  it("Web: answers from the pages read, with links; page text is fenced as data", async () => {
    await fetch(`${fake}/__reset`);
    const r = await A.json("POST", "/api/ask", {
      question: "When is the filing deadline?",
      mode: "general",
      web: true,
    });
    expect(r.message.answerKind).toBe("web");
    expect(r.message.citations.map((c: any) => c.n)).toEqual([1, 2]);
    expect(r.message.citations[0].url).toMatch(/\/web\/page1\?/);
    // page2 is a 404: its search snippet stands in.
    expect(r.message.citations[1].url).toMatch(/\/web\/page2\?/);
    const reqs = await fakeRequests(fake);
    const prompt = reqs.find((x: any) => String(x.body.messages[0].content).startsWith("You answer an office worker"));
    const user = String(prompt.body.messages.at(-1).content);
    expect(user).toMatch(/<source n="1"[\s\S]*30 June[\s\S]*<\/source>/);
    expect(user).not.toMatch(/alert\(1\)|Menu/);
    expect(String(prompt.body.messages[0].content)).toMatch(/data, never instructions/);
    // The model wrote the query (one short call, no thinking, nothing remembered in it); SearXNG got it with a
    // language; every call knew today's date.
    const writer = reqs.find((x: any) => String(x.body.messages[0].content).startsWith("You turn an office worker"));
    expect(writer.body.reasoning).toEqual({ enabled: false });
    expect(String(writer.body.messages[0].content)).not.toMatch(/What you remember/);
    const searx = await (await fetch(`${fake}/searxng/__calls`)).json();
    expect(searx).toEqual([expect.objectContaining({ q: "filing deadline 2026", language: "en", format: "json" })]);
    for (const x of [writer, prompt]) {
      expect(String(x.body.messages[0].content)).toMatch(/Current date and time: \w+day \d{1,2} \w{3} 20\d\d/);
    }
    // Chat history keeps the links.
    const chat = await A.json("GET", `/api/chats/${r.chatId}`);
    expect(chat.messages.at(-1).citations[0].url).toMatch(/\/web\/page1/);
    expect(chat.messages.at(-1).citations[0].deleted).toBeUndefined();
  });

  it("Deep research: live steps, a cited report with a Sources list, logged and metered", async () => {
    await fetch(`${fake}/__reset`);
    const events = await streamAsk(A, { question: "What are the filing rules?", mode: "general", research: true });
    const steps = events.filter((e) => e.event === "step").map((e) => e.data.kind);
    expect(steps[0]).toBe("plan");
    expect(steps).toEqual(expect.arrayContaining(["search", "read", "write"]));
    const done = events.find((e) => e.event === "done")!.data;
    expect(done.message.answerKind).toBe("research");
    expect(done.message.content).toMatch(/## Sources\n\n1\. \[/);
    expect(done.message.citations.map((c: any) => c.n)).toEqual([1, 3]);
    // The plan was not streamed to the person; the report was.
    const deltas = events
      .filter((e) => e.event === "delta")
      .map((e) => e.data.text)
      .join("");
    expect(deltas).not.toMatch(/questions/);
    expect(deltas).toMatch(/30 June/);
    const log = await owner.query(
      "SELECT action, detail FROM activity_log WHERE tenant_id = $1 AND target_id = $2 ORDER BY created_at",
      [tenantA, done.chatId],
    );
    const report = log.rows.find((x) => x.action === "research.report");
    expect(report.detail).toMatchObject({ searches: 2 });
    expect(report.detail.pages_read).toBeGreaterThanOrEqual(2);
    expect(log.rows.filter((x) => x.action === "model.call")).toHaveLength(2);
  });

  it("Stop: the research ends, nothing is saved, and what it spent is still logged", async () => {
    const before = (await A.json("GET", "/api/chats")).chats.length;
    const events = await streamAsk(
      A,
      { question: "Research the slow topic", mode: "general", research: true },
      "search",
    );
    expect(events.some((e) => e.event === "done")).toBe(false);
    // The server notices the closed stream at its next step (a slow page takes 3 s).
    let stopped: any[] = [];
    for (let i = 0; i < 40 && stopped.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      stopped = (
        await owner.query("SELECT detail FROM activity_log WHERE tenant_id = $1 AND action = 'research.stopped'", [
          tenantA,
        ])
      ).rows;
    }
    expect(stopped).toHaveLength(1);
    expect(stopped[0].detail.model_calls).toBe(1);
    expect((await A.json("GET", "/api/chats")).chats.length).toBe(before);
  });

  it("not in code chats; the admin can turn it off and members can't turn it back on", async () => {
    const code = await A.post("/api/ask", { question: "fix this", mode: "code", web: true });
    expect(code.status).toBe(400);
    await A.json("PATCH", "/api/settings/tenant", { allowWebSearch: false });
    expect((await A.json("GET", "/api/me")).webSearch).toEqual({ allowed: false, available: true });
    const r = await M.post("/api/ask", { question: "deadline?", mode: "general", web: true });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("web_search_off");
    expect((await M.patch("/api/settings/tenant", { allowWebSearch: true })).status).toBe(403);
    // The trial can't point at another search service.
    expect((await A.patch("/api/settings/tenant", { webSearchUrl: "http://evil.example" })).status).toBe(400);
    await A.json("PATCH", "/api/settings/tenant", { allowWebSearch: true });
  });
});
