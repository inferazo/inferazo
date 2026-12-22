import { readFileSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter } from "@inferazo/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type FakeAgentLlm, lastUser, startFakeAgentLlm } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * A bot's page over HTTP (saas, two tenants): one person's direct conversation with a bot runs like a room (same
 * runs, streaming, approvals), but only that person sees it; owners/admins only when the owner allows it, and then
 * read-only and logged. An in-process worker on the same database answers.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const CLIP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/scribe/s00_sore_throat.webm");
const audio = () => {
  const fd = new FormData();
  fd.set("file", new File([readFileSync(CLIP)], "turn.webm", { type: "audio/webm" }));
  return fd;
};

let A: Client;
let B: Client;
let sam: Client;
let kim: Client;
let samId = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let botId = "";
let samSlug = "";

beforeAll(async () => {
  ({ c: A } = await newTenant(base, outbox, "ann@pages-a.example", "Pages A"));
  ({ c: B } = await newTenant(base, outbox, "bob@pages-b.example", "Pages B"));
  for (const email of ["sam@pages-a.example", "kim@pages-a.example"])
    await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@pages-a.example");
  kim = await signIn(base, outbox, "kim@pages-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  for (const [c, email] of [
    [sam, "sam@pages-a.example"],
    [kim, "kim@pages-a.example"],
  ] as const) {
    const inv = invitations.find((i: any) => i.email === email);
    await c.json("POST", "/api/invitations/accept", { id: inv.id });
  }
  samId = (await sam.json("GET", "/api/me")).user.id;

  llm = await startFakeAgentLlm();
  app = createDb(env.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: {
      ...loadConfig(),
      mode: "saas" as const,
      openrouter: {
        apiKey: "test-key-not-real",
        baseUrl: `${llm.url}/api/v1`,
        defaultModel: "qwen/qwen4-35b-a3b",
        altModel: "google/gemma-4-26b-a4b-it",
      },
    } as any,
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
  botId = (await A.json("POST", "/api/bots", { name: "Rates Bot", instructions: "Answer about our rates." }, 201)).bot
    .id;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

describe("a bot's page: direct conversations", () => {
  it("a person's conversation with a bot is made on first open and answered like a room, with the dm trigger", async () => {
    llm.script = () => ({ text: "Our day rate is 120. See https://example.com/rates for the table." });
    const open = await sam.json("GET", `/api/bots/${botId}/dm`);
    expect(open).toMatchObject({ bot: { id: botId, name: "Rates Bot" }, readOnly: false, canEdit: false });
    expect(open.bot.avatar).toEqual({ color: expect.stringMatching(/^#/), glyph: "RB" });
    samSlug = open.room.slug;
    // Opening again is the same conversation.
    expect((await sam.json("GET", `/api/bots/${botId}/dm`)).room.slug).toBe(samSlug);

    const r = await sam.json("POST", `/api/bots/rooms/${samSlug}/messages`, { body: "What is the day rate?" }, 201);
    expect(r.runs).toEqual([{ id: expect.any(String), bot: "Rates Bot" }]);
    await worker.drain();
    const msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    expect(msgs.map((m: any) => [m.authorType, m.body])).toEqual([
      ["user", "What is the day rate?"],
      ["bot", expect.stringContaining("day rate is 120")],
    ]);
    const req = llm.requests.at(-1)!.body;
    expect(lastUser(req)).toContain("sam@pages-a.example wrote to you in your direct conversation");
    expect(JSON.stringify(req.messages[0])).toContain("This is a direct conversation with one person");
    const run = await A.json("GET", `/api/bots/${botId}`);
    expect(run.runs[0].trigger).toBe("dm");
  });

  it("a new bot's first week: opening its chat makes an hourly check-in routine its person can stop", async () => {
    const { routines } = await A.json("GET", "/api/bots/routines");
    const mine = routines.filter((r: any) => r.botId === botId && r.config?.builtin === "checkins");
    // one per person who opened the chat (Sam so far), into that person's chat, hourly
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ name: "First-week check-ins", enabled: true, cron: "0 * * * *" });
    // another member may not stop Sam's; Sam may, and turn them back on
    expect((await kim.post(`/api/bots/routines/${mine[0].id}/checkins`, { on: false })).status).toBe(404);
    expect(await sam.json("POST", `/api/bots/routines/${mine[0].id}/checkins`, { on: false })).toEqual({
      id: mine[0].id,
      enabled: false,
    });
    const after = (await A.json("GET", "/api/bots/routines")).routines.find((r: any) => r.id === mine[0].id);
    expect(after.enabled).toBe(false);
    await sam.json("POST", `/api/bots/routines/${mine[0].id}/checkins`, { on: true });
    await sam.json("POST", `/api/bots/routines/${mine[0].id}/checkins`, { on: false });
  });

  it("only its person sees it: not the owner, not another member, not another workspace; not in the room list", async () => {
    expect((await A.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    expect((await A.get(`/api/bots/rooms/${samSlug}/stream`)).status).toBe(404);
    expect((await A.post(`/api/bots/rooms/${samSlug}/messages`, { body: "hi" })).status).toBe(404);
    expect((await kim.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    expect((await B.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    expect((await A.get(`/api/bots/${botId}/dm?user=${samId}`)).status).toBe(404);
    expect((await B.get(`/api/bots/${botId}/dm`)).status).toBe(404);
    expect((await kim.json("GET", "/api/bots/rooms")).rooms.map((r: any) => r.slug)).not.toContain(samSlug);
    expect((await A.json("GET", "/api/bots/rooms")).rooms.some((r: any) => r.slug.startsWith("dm-"))).toBe(false);
    // Kim's own conversation with the same bot is a different one, and empty.
    const kimSlug = (await kim.json("GET", `/api/bots/${botId}/dm`)).room.slug;
    expect(kimSlug).not.toBe(samSlug);
    expect((await kim.json("GET", `/api/bots/rooms/${kimSlug}/messages`)).messages).toEqual([]);
    // A room can't take a dm- name.
    expect((await A.post("/api/bots/rooms", { title: `dm-${botId}-${samId}` })).status).toBe(400);
    // Sharing someone else's answer is refused.
    const answer = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages[1].id;
    expect((await kim.post(`/api/bots/${botId}/share`, { messageId: answer, room: "general" })).status).toBe(404);
  });

  it("the owner may let admins read conversations: then read-only, listed, and logged", async () => {
    expect((await sam.put("/api/bots/dm-access", { adminsReadBotDms: true })).status).toBe(403);
    expect((await A.json("GET", "/api/bots/dm-access")).adminsReadBotDms).toBe(false);
    await A.json("PUT", "/api/bots/dm-access", { adminsReadBotDms: true });
    const open = await A.json("GET", `/api/bots/${botId}/dm`);
    expect(open.others.map((o: any) => o.email)).toEqual(
      expect.arrayContaining(["sam@pages-a.example", "kim@pages-a.example"]),
    );
    const seen = await A.json("GET", `/api/bots/${botId}/dm?user=${samId}`);
    expect(seen).toMatchObject({ readOnly: true, room: { slug: samSlug } });
    expect((await A.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages).toHaveLength(2);
    expect((await A.post(`/api/bots/rooms/${samSlug}/messages`, { body: "hi" })).status).toBe(403);
    // Still nobody else's business: a member, or another workspace.
    expect((await kim.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    expect((await B.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["bot.dm.open", "bot.dm.read_by_admin", "bot.dm.settings"]));
    await A.json("PUT", "/api/bots/dm-access", { adminsReadBotDms: false });
    expect((await A.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
  });

  it("the bot list shows my last message and an unread mark until I read it", async () => {
    llm.script = () => ({ text: "Done: weekend rate is 150." });
    await sam.json("POST", `/api/bots/rooms/${samSlug}/messages`, { body: "And weekends?" }, 201);
    await worker.drain();
    let mine = (await sam.json("GET", "/api/bots/dms")).dms;
    expect(mine).toEqual([
      { botId, last: { text: "Done: weekend rate is 150.", fromBot: true, at: expect.any(String) }, unread: true },
    ]);
    await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`);
    mine = (await sam.json("GET", "/api/bots/dms")).dms;
    expect(mine[0].unread).toBe(false);
    // Others' lists are their own.
    expect((await kim.json("GET", "/api/bots/dms")).dms.every((d: any) => d.unread === false)).toBe(true);
    expect((await B.json("GET", "/api/bots/dms")).dms).toEqual([]);
  });

  it("attachments must be this workspace's documents; sharing posts an answer in a room as my message", async () => {
    expect(
      (await sam.post(`/api/bots/rooms/${samSlug}/messages`, { body: "read this", attachments: [{ id: "nope" }] }))
        .status,
    ).toBe(400);
    const msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    const answer = msgs.find((m: any) => m.authorType === "bot");
    const r = await sam.json("POST", `/api/bots/${botId}/share`, { messageId: answer.id, room: "general" }, 201);
    expect(r.room).toBe("general");
    const general = (await kim.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(general.at(-1)).toMatchObject({ authorType: "user", authorName: "sam" }); // personName: the email's local part when no name is set
    expect(general.at(-1).body).toContain("Shared from my conversation with Rates Bot");
    expect(general.at(-1).body).toContain("> Our day rate is 120");
    // A share can't go into another conversation.
    const kimSlug = (await kim.json("GET", `/api/bots/${botId}/dm`)).room.slug;
    expect((await sam.post(`/api/bots/${botId}/share`, { messageId: answer.id, room: kimSlug })).status).toBe(404);
  });

  it("the Library shows what the bot posted to me, not what it told someone else", async () => {
    const mine = (await sam.json("GET", `/api/bots/${botId}/library`)).items;
    expect(mine).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "link", url: "https://example.com/rates", detail: "In your conversation" }),
      ]),
    );
    const kims = (await kim.json("GET", `/api/bots/${botId}/library`)).items;
    // Sam's answer was shared into #general, so Kim sees that copy's link only if the bot posted it; it didn't.
    expect(kims.filter((i: any) => i.detail === "In your conversation")).toEqual([]);
    expect((await B.get(`/api/bots/${botId}/library`)).status).toBe(404);
  });

  it("admins set a bot's picture; members can't; the computer starts Off; voices for voice chat are listed", async () => {
    expect((await sam.put(`/api/bots/${botId}/avatar`, { avatar: { color: "#5bd69a", glyph: "R" } })).status).toBe(403);
    expect((await A.put(`/api/bots/${botId}/avatar`, { avatar: { color: "red", glyph: "R" } })).status).toBe(400);
    const r = await A.json("PUT", `/api/bots/${botId}/avatar`, { avatar: { color: "#5bd69a", glyph: "r" } });
    expect(r.bot.avatar).toEqual({ color: "#5bd69a", glyph: "R" });
    expect((await sam.json("GET", `/api/bots/${botId}/dm`)).bot.avatar).toEqual({ color: "#5bd69a", glyph: "R" });
    expect((await B.put(`/api/bots/${botId}/avatar`, { avatar: null })).status).toBe(404);
    // A drawn character, an uploaded picture (only small PNG/JPEG/WebP data URLs), then back to the letters.
    const owl = await A.json("PUT", `/api/bots/${botId}/avatar`, { avatar: { character: "owl" } });
    expect(owl.bot.avatar).toMatchObject({ character: "owl", color: "#5ac078" });
    expect(
      (await A.put(`/api/bots/${botId}/avatar`, { avatar: { image: "data:image/svg+xml;base64,PHN2Zz4=" } })).status,
    ).toBe(400);
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const up = await A.json("PUT", `/api/bots/${botId}/avatar`, { avatar: { image: png } });
    expect(up.bot.avatar.image).toBe(png);
    await A.json("PUT", `/api/bots/${botId}/avatar`, { avatar: { color: "#5bd69a", glyph: "R" } });

    const c = await sam.json("GET", `/api/bots/${botId}/computer`);
    expect(c).toMatchObject({ state: "off", label: "Off", session: null, canControl: false });
    expect((await B.get(`/api/bots/${botId}/computer`)).status).toBe(404);

    const v = await sam.json("GET", "/api/bots/voices");
    expect(v.available).toBe(true);
    // Each voice has a name and a short line; the call languages follow the speech-to-text model.
    expect(v.voices[0]).toMatchObject({ id: expect.any(String), name: expect.any(String), line: expect.any(String) });
    expect(v.languages.map((l: any) => l.id)).toContain("en");
    // The voice is the bot's (18 Dec 2026): only an admin picks it, and everyone's conversation reads it.
    expect((await sam.patch(`/api/bots/${botId}/dm`, { voice: v.voices[0].id })).status).toBe(403);
    await A.json("PATCH", `/api/bots/${botId}/dm`, { voice: v.voices[0].id });
    expect((await sam.json("GET", `/api/bots/${botId}/dm`)).prefs).toEqual({ voice: v.voices[0].id, speed: 1 });
    expect((await A.patch(`/api/bots/${botId}/dm`, { voice: "<bad>" })).status).toBe(400);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toContain("bot.voice");
  });

  it("dictation: speech to text on our STT into the box; nothing is posted or kept", async () => {
    const before = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages.length;
    const r = await sam.json("POST", `/api/bots/${botId}/dm/dictate`, audio());
    expect(r.text.length).toBeGreaterThan(5);
    expect((await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages).toHaveLength(before);
    expect((await B.post(`/api/bots/${botId}/dm/dictate`, audio())).status).toBe(404);
    expect((await sam.post(`/api/bots/${botId}/dm/dictate`, new FormData())).status).toBe(400);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toContain("bot.dm.dictate");
  }, 300_000);

  it("a voice-chat turn: the recording becomes my message, the bot answers, and the answer is spoken, not stored", async () => {
    llm.script = () => ({ text: "Drink warm fluids and rest. The day rate is 120." });
    const clipsBefore = (await sam.json("GET", "/api/voice")).clips.length;
    const turn = await sam.json("POST", `/api/bots/${botId}/dm/voice`, audio(), 201);
    expect(turn.text.length).toBeGreaterThan(5);
    expect(turn.runs).toEqual([{ id: expect.any(String), bot: "Rates Bot" }]);
    await worker.drain();
    const msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    expect(msgs.at(-2)).toMatchObject({ authorType: "user", body: turn.text });
    const answer = msgs.at(-1);
    expect(answer).toMatchObject({ authorType: "bot", body: expect.stringContaining("warm fluids") });

    const spoken = await sam.post(`/api/bots/${botId}/dm/speak`, { messageId: answer.id });
    expect(spoken.status).toBe(200);
    expect(spoken.headers.get("content-type")).toContain("audio/");
    expect((await spoken.arrayBuffer()).byteLength).toBeGreaterThan(0);
    // The private answer did not become a workspace voice clip.
    expect((await sam.json("GET", "/api/voice")).clips).toHaveLength(clipsBefore);
    // Not someone else's answer, not my own message, not from another workspace.
    expect((await kim.post(`/api/bots/${botId}/dm/speak`, { messageId: answer.id })).status).toBe(404);
    expect((await sam.post(`/api/bots/${botId}/dm/speak`, { messageId: msgs.at(-2).id })).status).toBe(404);
    expect((await B.post(`/api/bots/${botId}/dm/speak`, { messageId: answer.id })).status).toBe(404);
    expect((await B.post(`/api/bots/${botId}/dm/voice`, audio())).status).toBe(404);
    const acts = (await A.json("GET", "/api/activity")).activity;
    expect(acts.map((a: any) => a.action)).toEqual(expect.arrayContaining(["bot.dm.voice_turn", "bot.dm.speak"]));
    // The log has how much was read, never the words.
    expect(JSON.stringify(acts.filter((a: any) => a.action === "bot.dm.speak"))).not.toContain("warm fluids");
  }, 300_000);

  it("a voice call: its turns are grouped under the call, answers are short and read in pieces, the follow-up names it", async () => {
    // Call choices are checked and kept per conversation.
    // Speed is the bot's (an admin's); the language and hands-free are each person's.
    await A.json("PATCH", `/api/bots/${botId}/dm`, { speed: 1.1 });
    const prefs = (await sam.json("PATCH", `/api/bots/${botId}/dm`, { language: "en", mode: "ptt" })).prefs;
    expect(prefs).toMatchObject({ speed: 1.1, language: "en", mode: "ptt" });
    expect((await A.patch(`/api/bots/${botId}/dm`, { speed: 4 })).status).toBe(400);
    expect((await sam.patch(`/api/bots/${botId}/dm`, { speed: 1 })).status).toBe(403);
    await sam.json("PATCH", `/api/bots/${botId}/dm`, { mode: null });

    const { call } = await sam.json("POST", `/api/bots/${botId}/dm/call`, {}, 201);
    expect(call).toMatchObject({ id: expect.any(String), endedAt: null, turns: 0 });
    // Not someone else's call.
    const fd = audio();
    fd.set("callId", call.id);
    expect((await kim.post(`/api/bots/${botId}/dm/voice`, fd)).status).toBe(404);

    const systems: string[] = [];
    llm.script = (body) => {
      const sys = String(body.messages?.find((m: any) => m.role === "system")?.content ?? "");
      systems.push(sys);
      return sys.includes("voice call with this person has just ended")
        ? { text: "Title: Day rate 120, book for May\nThe day rate is 120.\n\n- May: 4 days free" }
        : { text: "Pulling the latest numbers. The day rate is 120." };
    };
    const f2 = audio();
    f2.set("callId", call.id);
    const turn = await sam.json("POST", `/api/bots/${botId}/dm/voice`, f2, 201);
    expect(turn.message).toMatchObject({ via: "voice", callId: call.id });
    await worker.drain();
    expect(systems.at(-1)).toContain("live voice call");
    let msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    const answer = msgs.at(-1);
    expect(answer).toMatchObject({ authorType: "bot", callId: call.id, via: "voice" });

    // Read a piece at a time: the first sentence, then the rest; a range outside the answer is refused.
    const p1 = await sam.post(`/api/bots/${botId}/dm/speak`, {
      messageId: answer.id,
      from: 0,
      to: 27,
      sinceTurnMs: 850,
    });
    expect(p1.status).toBe(200);
    const p2 = await sam.post(`/api/bots/${botId}/dm/speak`, {
      messageId: answer.id,
      from: 27,
      to: answer.body.length,
    });
    expect(p2.status).toBe(200);
    expect((await sam.post(`/api/bots/${botId}/dm/speak`, { messageId: answer.id, from: 5, to: 9999 })).status).toBe(
      400,
    );

    // Hang up: logged with the browser's numbers, and the bot writes the follow-up whose first line titles the call.
    const ended = await sam.json("POST", `/api/bots/${botId}/dm/call/${call.id}`, {
      seconds: 153,
      interruptions: 1,
      avgWaitMs: 900,
      mode: "handsfree",
    });
    expect(ended.call).toMatchObject({ seconds: 153, turns: 1, endedAt: expect.any(String) });
    expect(ended.followupRunId).toEqual(expect.any(String));
    expect((await sam.post(`/api/bots/${botId}/dm/call/${call.id}`, {})).status).toBe(409);
    await worker.drain();
    expect(systems.at(-1)).toContain("Title: ");
    msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    const follow = msgs.at(-1);
    expect(follow).toMatchObject({
      authorType: "bot",
      callId: null,
      body: "The day rate is 120.\n\n- May: 4 days free",
    });
    const calls = (await sam.json("GET", `/api/bots/rooms/${samSlug}/calls`)).calls;
    expect(calls.find((c: any) => c.id === call.id)).toMatchObject({
      title: "Day rate 120, book for May",
      seconds: 153,
    });
    // Nobody else sees the calls in my conversation.
    expect((await kim.get(`/api/bots/rooms/${samSlug}/calls`)).status).toBe(404);

    // Thumbs go to the activity log; only I can rate or delete; deleting removes the turns, the follow-up stays.
    expect((await kim.patch(`/api/bots/${botId}/dm/call/${call.id}`, { feedback: "up" })).status).toBe(404);
    expect((await sam.json("PATCH", `/api/bots/${botId}/dm/call/${call.id}`, { feedback: "down" })).call.feedback).toBe(
      "down",
    );
    const acts = (await A.json("GET", "/api/activity")).activity;
    const callEv = acts.find((a: any) => a.action === "bot.dm.call");
    expect(callEv.detail).toMatchObject({
      seconds: 153,
      turns: 1,
      interruptions: 1,
      avgWaitMs: 900,
      mode: "handsfree",
    });
    expect(acts.find((a: any) => a.action === "bot.dm.call_feedback").detail).toMatchObject({ feedback: "down" });
    const sp = acts.filter((a: any) => a.action === "bot.dm.speak");
    expect(sp.some((a: any) => a.detail.sinceTurnMs === 850 && typeof a.detail.ttsMs === "number")).toBe(true);
    expect(acts.find((a: any) => a.action === "bot.dm.voice_turn").detail.sttMs).toEqual(expect.any(Number));
    expect(JSON.stringify(acts.filter((a: any) => a.action.startsWith("bot.dm.call")))).not.toContain("day rate");
    const del = await sam.json("DELETE", `/api/bots/${botId}/dm/call/${call.id}`);
    expect(del.deleted).toBe(2);
    msgs = (await sam.json("GET", `/api/bots/rooms/${samSlug}/messages`)).messages;
    expect(msgs.some((m: any) => m.callId === call.id)).toBe(false);
    expect(msgs.at(-1).id).toBe(follow.id);
  }, 300_000);

  it("on Inferazo Cloud as shipped, answers are read with Kokoro through (fake) OpenRouter and metered", async () => {
    const trial = inject("saasTrial");
    const tb = trial.APP_URL as string;
    const { c: T1 } = await newTenant(tb, trial.MAIL_OUTBOX_DIR as string, "tia@pages-trial.example", "Pages Trial");
    const v = await T1.json("GET", "/api/bots/voices");
    expect(v).toMatchObject({ available: true, metered: true, model: null });
    expect(v.voices.map((x: any) => x.id)).toContain("af_heart");
    const tbot = (await T1.json("POST", "/api/bots", { name: "Trial Bot", instructions: "Help." }, 201)).bot.id;
    const slug = (await T1.json("GET", `/api/bots/${tbot}/dm`)).room.slug;
    await T1.json("PATCH", `/api/bots/${tbot}/dm`, { voice: "bf_emma" });
    llm.script = () => ({ text: "Hello from the trial." });
    await T1.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "hi" }, 201);
    await worker.drain();
    const answer = (await T1.json("GET", `/api/bots/rooms/${slug}/messages`)).messages.at(-1);
    expect(answer.body).toBe("Hello from the trial.");
    const spoken = await T1.post(`/api/bots/${tbot}/dm/speak`, { messageId: answer.id });
    expect(spoken.status).toBe(200);
    expect(spoken.headers.get("content-type")).toContain("audio/");
    const ev = (await T1.json("GET", "/api/activity")).activity.find((a: any) => a.action === "bot.dm.speak");
    expect(ev.detail).toMatchObject({ voice: "bf_emma", characters: 21 });
    expect(ev.detail.costUsd).toBeGreaterThan(0);
    // A voice's sample (the picker's ▶) is made once and kept: the second press is not metered again.
    const meteredBefore = (await T1.json("GET", "/api/activity")).activity.length;
    const s1 = await T1.get("/api/bots/voices/sample?voice=af_bella");
    expect(s1.status).toBe(200);
    expect(s1.headers.get("content-type")).toContain("audio/");
    const afterOne = (await T1.json("GET", "/api/activity")).activity.length;
    expect((await T1.get("/api/bots/voices/sample?voice=af_bella")).status).toBe(200);
    expect((await T1.json("GET", "/api/activity")).activity.length).toBe(afterOne);
    expect(afterOne).toBeGreaterThanOrEqual(meteredBefore);
    expect((await T1.get("/api/bots/voices/sample?voice=nope")).status).toBe(400);
  });

  it("deleting the bot removes its conversations", async () => {
    await A.json("DELETE", `/api/bots/${botId}`);
    expect((await sam.get(`/api/bots/rooms/${samSlug}/messages`)).status).toBe(404);
    expect((await sam.json("GET", "/api/bots/dms")).dms).toEqual([]);
  });
});
