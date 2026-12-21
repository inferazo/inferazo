import { readFileSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { LocalStorage, loadConfig } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter, packInstalls, withTenant } from "@inferazo/db";
import { createOpenRouterProvider } from "@inferazo/models";
import { processScribeNote } from "@inferazo/scribe";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, lastUser, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Bots, rooms, routines, approvals and the scribe over HTTP against `next start` (saas, two tenants),
 * with an in-process worker on the same database so runs complete. Tenant B always holds A's ids.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const here = path.dirname(fileURLToPath(import.meta.url));
const CLIP = path.resolve(here, "../fixtures/scribe/s00_sore_throat.webm");

let A: Client;
let B: Client;
let tenantA = "";
let sam: Client;
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
const cfg = () => ({
  ...loadConfig(),
  mode: "saas" as const,
  openrouter: {
    apiKey: "test-key-not-real",
    baseUrl: `${llm.url}/api/v1`,
    defaultModel: "qwen/qwen4-35b-a3b",
    altModel: "google/gemma-4-26b-a4b-it",
  },
});

let botId = "";

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@bots-a.example", "Bots A"));
  ({ c: B } = await newTenant(base, outbox, "bob@bots-b.example", "Bots B"));
  await A.json("POST", "/api/admin/invitations", { email: "sam@bots-a.example", role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@bots-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });

  llm = await startFakeAgentLlm();
  app = createDb(env.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: cfg() as any,
    gateway: new RoutinesGateway(app.db, new StubGateway()),
    meter: new PgSpendMeter(app.db),
  });
  server = await broker.listen(0, "127.0.0.1");
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  });
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

describe("bots API", () => {
  it("admins create bots; members can see but not change them", async () => {
    const r = await A.json(
      "POST",
      "/api/bots",
      {
        name: "Mail Helper",
        instructions: "Answer questions about the shared mailbox.",
        scopes: { mail: "read_write" },
      },
      201,
    );
    botId = r.bot.id;
    expect(r.bot.approvalEffects).toEqual(expect.arrayContaining(["send", "submit", "buy", "delete"]));
    await A.json("POST", "/api/bots", { name: "Mail Helper", instructions: "x" }, 409);
    await A.json("POST", "/api/bots", { name: "Bad", instructions: "x", scopes: { nope: "read" } }, 400);
    expect((await sam.json("GET", "/api/bots")).bots).toHaveLength(1);
    // Members make their own bots unless an admin keeps it to admins (bot-models-members.test.ts covers members' bots).
    await A.json("PATCH", "/api/bots/settings", { botCreators: "admins" });
    await sam.json("POST", "/api/bots", { name: "Mine", instructions: "x" }, 403);
    await sam.json("PATCH", `/api/bots/${botId}`, { name: "Renamed" }, 403);
    const tools = (await A.json("GET", "/api/bots/tools")).tools.map((t: any) => t.name);
    expect(tools).toContain("mail.send");
    expect(tools.slice(0, 2)).toEqual(["workspace.search_documents", "workspace.read_passage"]);
    // A new bot that doesn't say what it may reach can read the workspace documents by default.
    const d = await A.json("POST", "/api/bots", { name: "Docs Default", instructions: "Answer from documents." }, 201);
    expect(d.bot.scopes).toEqual({
      workspace: "read",
      routines: "read_write",
      docs: "read_write",
      tasks: "read_write",
      vault: "read",
    });
    await A.json("DELETE", `/api/bots/${d.bot.id}`);
  });

  it("tenant B cannot see, change, run or delete A's bot", async () => {
    expect((await B.json("GET", "/api/bots")).bots).toEqual([]);
    expect((await B.get(`/api/bots/${botId}`)).status).toBe(404);
    expect((await B.patch(`/api/bots/${botId}`, { name: "x" })).status).toBe(404);
    expect((await B.post(`/api/bots/${botId}/run`, { input: "hi" })).status).toBe(400);
    expect((await B.del(`/api/bots/${botId}`)).status).toBe(404);
    expect((await A.json("GET", `/api/bots/${botId}`)).bot.name).toBe("Mail Helper");
  });

  it("an @mention in a room runs the bot; the reply and live events reach only that tenant", async () => {
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "mail.list", args: {} }] }
        : { text: `There is one email, about ${toolResults(body)[0]!.includes("4471") ? "invoice 4471" : "?"}.` };

    // Live stream for A's room; B listens to its own "general".
    const events: string[] = [];
    const ac = new AbortController();
    const sse = await fetch(`${base}/api/bots/rooms/general/stream`, {
      headers: { cookie: A.cookieHeader(), origin: base },
      signal: ac.signal,
    });
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    const pump = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const m of dec.decode(value).matchAll(/event: (\w+)/g)) events.push(m[1]!);
        }
      } catch {}
    })();
    const bEvents: string[] = [];
    const bac = new AbortController();
    const bsse = await fetch(`${base}/api/bots/rooms/general/stream`, {
      headers: { cookie: B.cookieHeader(), origin: base },
      signal: bac.signal,
    });
    const breader = bsse.body!.getReader();
    const bpump = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await breader.read();
          if (done) break;
          for (const m of dec.decode(value).matchAll(/event: (\w+)/g)) bEvents.push(m[1]!);
        }
      } catch {}
    })();

    const r = await sam.json("POST", "/api/bots/rooms/general/messages", { body: "@Mail Helper what came in?" }, 201);
    expect(r.runs).toEqual([{ id: expect.any(String), bot: "Mail Helper" }]);
    await worker.drain();
    const msgs = (await A.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(msgs.map((m: any) => [m.authorType, m.authorName])).toEqual([
      ["user", "sam@bots-a.example"],
      ["bot", "Mail Helper"],
    ]);
    expect(msgs[1].body).toContain("invoice 4471");
    // The bot saw who asked and the room, and room text is marked as data.
    expect(lastUser(llm.requests[0].body)).toContain("sam@bots-a.example asked you in #general");
    // The run went to OpenRouter (the fake) with ZDR routing forced by the broker.
    expect(llm.requests[0].body.provider).toMatchObject({ data_collection: "deny", zdr: true });

    await new Promise((res) => setTimeout(res, 300));
    ac.abort();
    bac.abort();
    await Promise.all([pump, bpump]);
    expect(events[0]).toBe("ready");
    expect(events.filter((e) => e === "change").length).toBeGreaterThanOrEqual(2);
    expect(bEvents).toEqual(["ready"]);

    // B's "general" is its own, and empty.
    expect((await B.json("GET", "/api/bots/rooms/general/messages")).messages).toEqual([]);
    expect((await B.post("/api/bots/rooms/general/messages", { body: "@Mail Helper hi" })).status).toBe(201);
    expect((await B.json("GET", "/api/bots/rooms/general/messages")).messages).toHaveLength(1);
  });

  it("a send waits for approval; B cannot decide it; a member who didn't ask cannot either; the asker can", async () => {
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "mail.send", args: { to: "a.reyes@example.com", subject: "Re", body: "Paid" } }] }
        : { text: `Result: ${toolResults(body).at(-1)}` };
    const run = (await A.json("POST", `/api/bots/${botId}/run`, { input: "Tell Ana it's paid" }, 202)).run;
    await worker.drain();
    const { approvals } = await A.json("GET", "/api/bots/approvals");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ runId: run.id, tool: "mail.send", effect: "send", botName: "Mail Helper" });
    expect((await B.json("GET", "/api/bots/approvals")).approvals).toEqual([]);
    expect((await B.post(`/api/bots/approvals/${approvals[0].id}`, { decision: "approve" })).status).toBe(404);
    expect((await sam.post(`/api/bots/approvals/${approvals[0].id}`, { decision: "approve" })).status).toBe(403);
    await A.json("POST", `/api/bots/approvals/${approvals[0].id}`, { decision: "approve" });
    expect((await A.post(`/api/bots/approvals/${approvals[0].id}`, { decision: "reject" })).status).toBe(409);
    await worker.drain();
    const detail = await A.json("GET", `/api/bots/runs/${run.id}`);
    expect(detail.run.status).toBe("done");
    expect(detail.run.messages).toBeUndefined();
    expect(detail.run.tokenHash).toBeUndefined();
    expect(detail.steps.map((s: any) => s.kind)).toEqual(expect.arrayContaining(["model", "approval", "tool"]));
    expect((await B.get(`/api/bots/runs/${run.id}`)).status).toBe(404);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["bot.approval.request", "bot.approval.approve", "bot.step"]));
  });
});

describe("routines API", () => {
  let rid = "";
  it("validates and saves a schedule with its next run time", async () => {
    await A.json("POST", "/api/bots/routines", { botId, name: "R", instructions: "x", cron: "not cron" }, 400);
    const r = await A.json(
      "POST",
      "/api/bots/routines",
      { botId, name: "Morning check", instructions: "Check the mailbox.", cron: "0 7 * * 1-5", room: "general" },
      201,
    );
    rid = r.routine.id;
    expect(new Date(r.routine.nextRunAt).getUTCHours()).toBe(7);
    await sam.json("POST", "/api/bots/routines", { botId, name: "S", instructions: "x", cron: "0 7 * * *" }, 403);
  });

  it("saves a plain-language schedule in the editor's time zone and shows it in words", async () => {
    const bad = { botId, name: "TZ", instructions: "x", schedule: { kind: "weekdays", time: "10:00" } };
    await A.json("POST", "/api/bots/routines", { ...bad, timezone: "Mars/Olympus" }, 400);
    const r = await A.json("POST", "/api/bots/routines", { ...bad, timezone: "Africa/Nairobi" }, 201);
    expect(r.routine).toMatchObject({ cron: "0 10 * * 1-5", timezone: "Africa/Nairobi" });
    // 10:00 in Nairobi (UTC+3) is 07:00 UTC.
    expect(new Date(r.routine.nextRunAt).getUTCHours()).toBe(7);
    const p = await A.json("PATCH", `/api/bots/routines/${r.routine.id}`, {
      schedule: { kind: "weekly", days: [1, 4], time: "08:30" },
    });
    expect(p.routine).toMatchObject({ cron: "30 8 * * 1,4", when: "Mondays and Thursdays at 08:30 (Africa/Nairobi)" });
    const { routines } = await A.json("GET", "/api/bots/routines");
    expect(routines.find((x: any) => x.id === r.routine.id).when).toBe(
      "Mondays and Thursdays at 08:30 (Africa/Nairobi)",
    );
    await A.json("DELETE", `/api/bots/routines/${r.routine.id}`);
  });

  it("a one-off routine: once at a date and time in the editor's zone, no past dates", async () => {
    const at = new Date(Date.now() + 2 * 86_400_000);
    const p = (n: number) => String(n).padStart(2, "0");
    const local = `${at.getUTCFullYear()}-${p(at.getUTCMonth() + 1)}-${p(at.getUTCDate())}T09:30`;
    const r = await A.json(
      "POST",
      "/api/bots/routines",
      { botId, name: "Once", instructions: "x", schedule: { kind: "once", at: local }, timezone: "Africa/Nairobi" },
      201,
    );
    expect(r.routine).toMatchObject({ cron: null, timezone: "Africa/Nairobi" });
    expect(new Date(r.routine.runAt).toISOString()).toBe(new Date(`${local}:00+03:00`).toISOString());
    expect(r.routine.nextRunAt).toBe(r.routine.runAt);
    const { routines } = await A.json("GET", "/api/bots/routines");
    const row = routines.find((x: any) => x.id === r.routine.id);
    expect(row.when).toMatch(/^Once, on \w+ \d+ \w{3} \d{4} at 09:30 \(Africa\/Nairobi\)$/);
    expect(row.finished).toBe(false);
    await A.json(
      "PATCH",
      `/api/bots/routines/${r.routine.id}`,
      { schedule: { kind: "once", at: "2020-01-01T09:00" } },
      400,
    );
    // Switching back to a repeating schedule clears the one-off time.
    const back = await A.json("PATCH", `/api/bots/routines/${r.routine.id}`, {
      schedule: { kind: "daily", time: "08:00" },
    });
    expect(back.routine).toMatchObject({ cron: "0 8 * * *", runAt: null, finished: false });
    await A.json("DELETE", `/api/bots/routines/${r.routine.id}`);
  });

  it("run once now shows in the history; B sees and touches nothing", async () => {
    llm.script = () => ({ text: "Nothing new." });
    await A.json("POST", `/api/bots/routines/${rid}/run`, undefined, 202);
    await worker.drain();
    const { routines, history } = await A.json("GET", "/api/bots/routines");
    expect(routines[0]).toMatchObject({ name: "Morning check", botName: "Mail Helper" });
    expect(history[0]).toMatchObject({ routineId: rid, status: "done", result: "Nothing new." });
    expect(await B.json("GET", "/api/bots/routines")).toEqual({
      routines: [],
      paused: false,
      history: [],
      events: [],
      connectors: [],
    });
    expect((await B.post(`/api/bots/routines/${rid}/run`)).status).toBe(404);
    expect((await B.patch(`/api/bots/routines/${rid}`, { enabled: false })).status).toBe(404);
  });
});

describe("chat room fixes", () => {
  it("a room with one bot answers without an @mention; with two, the sender gets a hint and nobody runs", async () => {
    llm.script = () => ({ text: "I can read the shared mailbox." });
    const r = await A.json("POST", "/api/bots/rooms/general/messages", { body: "what can you do" }, 201);
    expect(r.runs).toEqual([{ id: expect.any(String), bot: "Mail Helper" }]);
    expect(r.hint ?? null).toBeNull();
    // The reply's place shows at once (the page says "Mail Helper is thinking…").
    let msgs = (await A.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(msgs.at(-1)).toMatchObject({ authorType: "bot", authorName: "Mail Helper", state: "thinking" });
    await worker.drain();
    msgs = (await A.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(msgs.at(-1)).toMatchObject({ authorType: "bot", state: null, body: "I can read the shared mailbox." });

    const two = await A.json("POST", "/api/bots", { name: "Deadline Watch", instructions: "Watch deadlines." }, 201);
    const h = await A.json("POST", "/api/bots/rooms/general/messages", { body: "anyone there?" }, 201);
    expect(h.runs).toEqual([]);
    expect(h.hint).toBe("No bot was mentioned. Type @ to pick one: @Deadline Watch, @Mail Helper");
    // The hint is not stored.
    msgs = (await A.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(msgs.some((m: any) => String(m.body).startsWith("No bot was mentioned"))).toBe(false);
    await A.json("DELETE", `/api/bots/${two.bot.id}`);
  });

  it("deleting messages: members their own only, admins any; B cannot; everyone's view updates", async () => {
    const mine = (await sam.json("POST", "/api/bots/rooms/general/messages", { body: "@Nobody typo" }, 201)).message;
    await worker.drain();
    const { messages, me } = await sam.json("GET", "/api/bots/rooms/general/messages");
    expect(me).toEqual({ id: expect.any(String), admin: false });
    const botMsg = messages.find((m: any) => m.authorType === "bot");
    const annMsg = messages.find((m: any) => m.authorType === "user" && m.authorName === "ann@bots-a.example");
    expect((await sam.del(`/api/bots/rooms/general/messages/${botMsg.id}`)).status).toBe(403);
    expect((await sam.del(`/api/bots/rooms/general/messages/${annMsg.id}`)).status).toBe(403);
    expect((await B.del(`/api/bots/rooms/general/messages/${mine.id}`)).status).toBe(404);
    await sam.json("DELETE", `/api/bots/rooms/general/messages/${mine.id}`);
    await A.json("DELETE", `/api/bots/rooms/general/messages/${botMsg.id}`);
    expect((await A.del(`/api/bots/rooms/general/messages/${botMsg.id}`)).status).toBe(404);
    const after = (await A.json("GET", "/api/bots/rooms/general/messages")).messages.map((m: any) => m.id);
    expect(after).not.toContain(mine.id);
    expect(after).not.toContain(botMsg.id);
    expect(after).toContain(annMsg.id);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toContain("room.message.delete");
  });

  it("a member can ask a bot for a routine, only an admin can approve it, and then it exists", async () => {
    const helper = await A.json("POST", "/api/bots", { name: "Planner", instructions: "Plan things." }, 201);
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              {
                name: "routines.create_routine",
                args: {
                  name: "Weekday digest",
                  instructions: "Summarise new documents.",
                  schedule: { kind: "weekdays", time: "09:00" },
                },
              },
            ],
          }
        : { text: `Done: ${toolResults(body).at(-1)}` };
    await sam.json(
      "POST",
      "/api/bots/rooms/general/messages",
      { body: "@Planner every weekday at 9 summarise new documents here" },
      201,
    );
    await worker.drain();
    const { approvals } = await A.json("GET", "/api/bots/approvals");
    const ap = approvals.find((a: any) => a.tool === "routines.create_routine");
    expect(ap.summary).toMatch(/^New routine "Weekday digest": Weekdays at 09:00 \(.+\)\. Posts in #general\./);
    expect((await sam.post(`/api/bots/approvals/${ap.id}`, { decision: "approve" })).status).toBe(403);
    expect((await B.post(`/api/bots/approvals/${ap.id}`, { decision: "approve" })).status).toBe(404);
    let { routines } = await A.json("GET", "/api/bots/routines");
    expect(routines.find((r: any) => r.name === "Weekday digest")).toBeUndefined();
    await A.json("POST", `/api/bots/approvals/${ap.id}`, { decision: "approve" });
    await worker.drain();
    ({ routines } = await A.json("GET", "/api/bots/routines"));
    expect(routines.find((r: any) => r.name === "Weekday digest")).toMatchObject({ botName: "Planner", enabled: true });
    expect((await B.json("GET", "/api/bots/routines")).routines).toEqual([]);
    await A.json("DELETE", `/api/bots/${helper.bot.id}`);
  });
});

describe("scribe API", () => {
  let id = "";
  it("offers the general templates to everyone; the clinical one only with the Clinical notes pack", async () => {
    const before = await sam.json("GET", "/api/scribe/templates");
    const ids = before.templates.map((t: any) => t.id);
    expect(ids).toEqual(expect.arrayContaining(["meeting", "client_call", "interview", "lecture"]));
    expect(ids).not.toContain("clinical");
    expect(ids).not.toContain("legal_interview");
    const fd = new FormData();
    fd.append("file", new File([readFileSync(CLIP)], "c.webm", { type: "audio/webm" }));
    fd.append("consent", "yes");
    fd.append("template", "clinical");
    const r = await sam.post("/api/scribe", fd);
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("template");
    await withTenant(app.db, tenantA, (tx) =>
      tx.insert(packInstalls).values({ tenantId: tenantA, packId: "scribe", version: "1.0.0" }).onConflictDoNothing(),
    );
    const after = await sam.json("GET", "/api/scribe/templates");
    expect(after.templates.map((t: any) => t.id)).toContain("clinical");
    expect(after.canManage).toBe(false);
  });

  it("admins add workspace templates (RLS keeps them in the workspace); members can't", async () => {
    expect(
      (await sam.post("/api/scribe/templates", { name: "Standup", instructions: "Yesterday, today, blockers." }))
        .status,
    ).toBe(403);
    const t = (
      await A.json(
        "POST",
        "/api/scribe/templates",
        { name: "Standup", instructions: "Sections: Yesterday, Today, Blockers." },
        201,
      )
    ).template;
    expect((await sam.json("GET", "/api/scribe/templates")).templates.map((x: any) => x.id)).toContain(
      `custom:${t.id}`,
    );
    expect((await B.json("GET", "/api/scribe/templates")).custom).toEqual([]);
    expect((await B.del(`/api/scribe/templates?id=${t.id}`)).status).toBe(404);
    await A.json("DELETE", `/api/scribe/templates?id=${t.id}`);
    expect((await sam.json("GET", "/api/scribe/templates")).custom).toEqual([]);
  });

  it("refuses a recording without consent", async () => {
    const fd = new FormData();
    fd.append("file", new File([readFileSync(CLIP)], "c.webm", { type: "audio/webm" }));
    const r = await sam.post("/api/scribe", fd);
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("consent");
  });

  it("records, transcribes on our STT, drafts a SOAP note, and only its clinician can see it", async () => {
    const fd = new FormData();
    fd.append("file", new File([readFileSync(CLIP)], "consultation.webm", { type: "audio/webm;codecs=opus" }));
    fd.append("consent", "yes");
    fd.append("source", "record");
    fd.append("title", "Room 2, 10:40");
    fd.append("template", "clinical");
    const r = await sam.json("POST", "/api/scribe", fd, 201);
    id = r.note.id;
    expect(r.note).toMatchObject({ status: "transcribing", hasAudio: true, source: "record", template: "clinical" });
    expect(r.note.audioKey).toBeUndefined();

    // Other people: the admin of the same tenant and tenant B both get nothing.
    expect((await A.json("GET", "/api/scribe")).notes).toEqual([]);
    expect((await A.get(`/api/scribe/${id}`)).status).toBe(404);
    expect((await B.get(`/api/scribe/${id}`)).status).toBe(404);
    expect((await B.get(`/api/scribe/${id}/audio`)).status).toBe(404);

    // The worker's scribe job: real STT container, fake model writing the SOAP note.
    llm.script = (body) => {
      const t = lastUser(body).toLowerCase();
      return {
        text: [
          "Subjective: Sore throat for 3 days. Penicillin allergy (rash).",
          "Objective: Temperature 38.2. Rapid strep positive.",
          "Assessment: Streptococcal pharyngitis.",
          `Plan: Azithromycin 500 mg day 1, then 250 mg daily for 4 days.${t.includes("throat") ? "" : " NO TRANSCRIPT"}`,
        ].join("\n"),
      };
    };
    const c = cfg();
    await processScribeNote(
      {
        db: app.db,
        files: new LocalStorage(env.STORAGE_DIR as string),
        stt: { url: T.stt },
        meter: new PgSpendMeter(app.db),
        model: async () => ({
          provider: createOpenRouterProvider({
            apiKey: c.openrouter.apiKey,
            baseUrl: c.openrouter.baseUrl,
            defaultModel: c.openrouter.defaultModel,
          }),
          model: c.openrouter.defaultModel,
          metered: true,
        }),
      },
      tenantA,
      id,
    );
    const n = (await sam.json("GET", `/api/scribe/${id}`)).note;
    expect(n.status, n.error ?? "").toBe("review");
    expect(n.transcript.toLowerCase()).toContain("throat");
    expect(n.sttModel).toContain("faster-whisper");
    const plan = n.sections.find((x: any) => x.title === "Plan").body;
    expect(plan).toContain("Azithromycin 500 mg");
    expect(plan).not.toContain("NO TRANSCRIPT");
    expect(n.sections.map((x: any) => x.title)).toEqual([
      "Subjective",
      "Objective",
      "Assessment",
      "Plan",
      "Medicines and doses",
    ]);
    expect(n.sections.at(-1).body).toContain("Azithromycin");
    // Timed sentences from the STT (verbose_json), for click-to-play review.
    expect(n.segments.length).toBeGreaterThan(0);
    expect(typeof n.segments[0].start).toBe("number");
    expect((await sam.json("GET", "/api/scribe/templates")).last).toBe("clinical");
    const sys = llm.requests.at(-1).body.messages[0].content;
    expect(sys).toContain("SOAP");
    expect(llm.requests.at(-1).body.temperature).toBe(0);
  }, 180_000);

  it("a meeting recording is drafted with the meeting headings, not SOAP", async () => {
    const fd = new FormData();
    fd.append("file", new File([readFileSync(CLIP)], "standup.webm", { type: "audio/webm;codecs=opus" }));
    fd.append("consent", "yes");
    fd.append("template", "meeting");
    const mid = (await sam.json("POST", "/api/scribe", fd, 201)).note.id;
    llm.script = () => ({
      text: "## Summary\nSore throat discussed.\n## Decisions\nNone mentioned.\n## Action items\n- Book a follow-up, Sam, next week",
    });
    const c = cfg();
    await processScribeNote(
      {
        db: app.db,
        files: new LocalStorage(env.STORAGE_DIR as string),
        stt: { url: T.stt },
        meter: new PgSpendMeter(app.db),
        model: async () => ({
          provider: createOpenRouterProvider({
            apiKey: c.openrouter.apiKey,
            baseUrl: c.openrouter.baseUrl,
            defaultModel: c.openrouter.defaultModel,
          }),
          model: c.openrouter.defaultModel,
          metered: true,
        }),
      },
      tenantA,
      mid,
    );
    const n = (await sam.json("GET", `/api/scribe/${mid}`)).note;
    expect(n.status, n.error ?? "").toBe("review");
    expect(n.template).toBe("meeting");
    expect(n.sections.map((x: any) => x.title)).toEqual(["Summary", "Decisions", "Action items"]);
    expect(n.sections[2].body).toContain("Book a follow-up");
    const sys = llm.requests.at(-1).body.messages[0].content;
    expect(sys).not.toContain("SOAP");
    expect(sys).toContain("Summary, Decisions, Action items");
    await sam.json("DELETE", `/api/scribe/${mid}`);
  }, 180_000);

  it("the clinician edits, approves and exports; the recording can be deleted at once", async () => {
    const cur = (await sam.json("GET", `/api/scribe/${id}`)).note.sections.map((x: any) => x.body);
    cur[2] = "Strep throat, confirmed.";
    await sam.json("PATCH", `/api/scribe/${id}`, { sections: cur });
    expect((await sam.get(`/api/scribe/${id}/export`)).status).toBe(409);
    const unchecked = await sam.post(`/api/scribe/${id}/approve`, {});
    expect(unchecked.status).toBe(400);
    expect((await unchecked.json()).code).toBe("unchecked");
    const ap = await sam.json("POST", `/api/scribe/${id}/approve`, { checked: true });
    expect(ap.note.checkedAt).toBeTruthy();
    expect((await sam.patch(`/api/scribe/${id}`, { sections: ["x"] })).status).toBe(409);
    const txt = await (await sam.get(`/api/scribe/${id}/export?format=txt`)).text();
    expect(txt).toContain("Strep throat, confirmed.");
    expect(txt).toContain("Azithromycin");
    const md = await (await sam.get(`/api/scribe/${id}/export?format=md`)).text();
    expect(md).toMatch(/Approved by sam@bots-a\.example/);
    expect((await B.get(`/api/scribe/${id}/export`)).status).toBe(404);
    expect((await sam.get(`/api/scribe/${id}/audio`)).status).toBe(200);
    await sam.json("DELETE", `/api/scribe/${id}/audio`);
    expect((await sam.get(`/api/scribe/${id}/audio`)).status).toBe(404);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toEqual(
      expect.arrayContaining([
        "scribe.consent",
        "scribe.upload",
        "scribe.transcribed",
        "scribe.approve",
        "scribe.export",
      ]),
    );
  });
});
