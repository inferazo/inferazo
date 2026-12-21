import { botRuns, botSteps, createDb, type Db, routines, triggerEvents, withTenant } from "@inferazo/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Routines: the template gallery (paused until switched on), Pause all, the calendar, Ask for changes (a proposed
 * diff applied only on Accept), per-routine run history and the inline failure reason. saas server, two tenants.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let member: Client;
let tenantA = "";
let app: { db: Db; pool: import("pg").Pool };

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@routines-a.example", "Routines A"));
  ({ c: B } = await newTenant(base, outbox, "bob@routines-b.example", "Routines B"));
  await A.json("POST", "/api/admin/invitations", { email: "mo@routines-a.example", role: "member" }, 201);
  member = await signIn(base, outbox, "mo@routines-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  await member.json("POST", "/api/invitations/accept", { id: invitations[0].id });
  app = createDb(env.DATABASE_URL as string, 2);
});
afterAll(async () => {
  await app?.pool.end();
});

let routineId = "";
let botId = "";

describe("routine templates", () => {
  it("lists the gallery with what each needs and why some cannot be used yet", async () => {
    const g = await A.json("GET", "/api/bots/routines/templates");
    expect(g.templates.length).toBeGreaterThanOrEqual(20);
    expect(g.canUse).toBe(true);
    const by = (id: string) => g.templates.find((t: any) => t.id === id);
    expect(by("morning-briefing").availability.ok).toBe(true);
    expect(by("morning-briefing").availability.missing).toEqual(["mail", "calendar"]);
    expect(by("inbox-triage").availability).toMatchObject({
      ok: false,
      reason: "Connect a mailbox first (Connectors)",
    });
    expect(by("patient-reminder-drafts").availability.reason).toBe("Switch on the Clinic pack first");
    expect(by("social-carousel").availability.reason).toMatch(/Create/);
    expect((await member.json("GET", "/api/bots/routines/templates")).canUse).toBe(false);
  });

  it("using one makes the bot and a PAUSED routine; using it again adds to an existing bot", async () => {
    const r = await A.json(
      "POST",
      "/api/bots/routines/templates/morning-briefing",
      { timezone: "Africa/Nairobi" },
      201,
    );
    expect(r.bot.name).toBe("Briefing");
    expect(r.routine).toMatchObject({ enabled: false, templateId: "morning-briefing", nextRunAt: null });
    expect(r.routine.hookTokenHash).toBeUndefined();
    routineId = r.routine.id;
    botId = r.bot.id;
    const again = await A.json("POST", "/api/bots/routines/templates/weekly-report-docs", { botId }, 201);
    expect(again.bot).toBeNull();
    expect(again.routine.botId).toBe(botId);
    // A second "new bot" from the same template gets a free name.
    const third = await A.json("POST", "/api/bots/routines/templates/end-of-day", {}, 201);
    expect(third.bot.name).toBe("Briefing 2");

    const list = await A.json("GET", "/api/bots/routines");
    const row = list.routines.find((x: any) => x.id === routineId);
    expect(row).toMatchObject({ mode: "reads only", templateTitle: "Morning briefing", enabled: false });
    expect(row.when).toBe("Weekdays at 07:30 (Africa/Nairobi)");
    expect(list.paused).toBe(false);
  });

  it("refuses unusable templates, members, and a page template without its page", async () => {
    await A.json("POST", "/api/bots/routines/templates/inbox-triage", {}, 409);
    await A.json("POST", "/api/bots/routines/templates/social-carousel", {}, 409);
    await A.json("POST", "/api/bots/routines/templates/no-such-thing", {}, 404);
    await A.json("POST", "/api/bots/routines/templates/topic-watch", {}, 400);
    await member.json("POST", "/api/bots/routines/templates/morning-briefing", {}, 403);
    // Another tenant cannot add to A's bot.
    await B.json("POST", "/api/bots/routines/templates/morning-briefing", { botId }, 400);
  });
});

describe("calendar and Pause all", () => {
  it("shows upcoming runs, greyed while paused, and Pause all stops the claim until resumed", async () => {
    await A.json("PATCH", `/api/bots/routines/${routineId}`, { enabled: true });
    const from = new Date("2027-01-04T00:00:00Z"); // a Monday
    const to = new Date("2027-01-11T00:00:00Z");
    const cal = await A.json("GET", `/api/bots/routines/calendar?from=${from.toISOString()}&to=${to.toISOString()}`);
    const mine = cal.runs.filter((r: any) => r.routineId === routineId);
    expect(mine.map((r: any) => r.at)).toEqual([
      "2027-01-04T04:30:00.000Z",
      "2027-01-05T04:30:00.000Z",
      "2027-01-06T04:30:00.000Z",
      "2027-01-07T04:30:00.000Z",
      "2027-01-08T04:30:00.000Z",
    ]);
    expect(mine.every((r: any) => r.paused === false)).toBe(true);
    await A.json("GET", "/api/bots/routines/calendar?from=2027-01-01&to=2027-03-01", undefined, 400);

    await member.json("POST", "/api/bots/routines/pause-all", { paused: true }, 403);
    await A.json("POST", "/api/bots/routines/pause-all", { paused: true });
    expect((await A.json("GET", "/api/bots/routines")).paused).toBe(true);
    const cal2 = await A.json("GET", `/api/bots/routines/calendar?from=${from.toISOString()}&to=${to.toISOString()}`);
    expect(cal2.runs.filter((r: any) => r.routineId === routineId).every((r: any) => r.paused)).toBe(true);

    // Due now: not claimed while paused, claimed once resumed. Other tenants are not affected by A's pause.
    await withTenant(app.db, tenantA, (tx) =>
      tx.execute(sql`update routines set next_run_at = now() - interval '1 minute' where id = ${routineId}`),
    );
    const claim = async () =>
      (await app.db.execute<{ id: string }>(sql`select * from claim_due_routines(${500})`)).rows.map((r) => r.id);
    expect(await claim()).not.toContain(routineId);
    await A.json("POST", "/api/bots/routines/pause-all", { paused: false });
    expect(await claim()).toContain(routineId);
    await withTenant(app.db, tenantA, (tx) =>
      tx.execute(sql`update routines set next_run_at = now() + interval '1 day' where id = ${routineId}`),
    );
  });
});

describe("ask for changes", () => {
  it("proposes a diff and changes nothing until it is accepted", async () => {
    const q = await A.json("POST", `/api/bots/routines/${routineId}/propose`, {
      messages: [{ role: "user", content: "When does it run?" }],
    });
    expect(q).toEqual({ reply: "It runs on weekdays in the morning.", proposal: null });

    const p = await A.json("POST", `/api/bots/routines/${routineId}/propose`, {
      messages: [
        { role: "user", content: "When does it run?" },
        { role: "assistant", content: "It runs on weekdays in the morning." },
        { role: "user", content: "Run it at 8 instead, overdue items first" },
      ],
    });
    expect(p.reply).toBe("I will run at 08:00 on weekdays.");
    expect(p.proposal.diff.map((d: any) => [d.label, d.before, d.after])).toEqual([
      ["When", "Weekdays at 07:30 (Africa/Nairobi)", "Weekdays at 08:00 (Africa/Nairobi)"],
      ["Instructions", expect.stringContaining("morning briefing"), "Overdue items first. Then the rest."],
    ]);
    // Not saved yet.
    let row = (await A.json("GET", "/api/bots/routines")).routines.find((x: any) => x.id === routineId);
    expect(row.cron).toBe("30 7 * * 1-5");
    // Accept = the normal PATCH with the proposal's fields.
    await A.json("PATCH", `/api/bots/routines/${routineId}`, p.proposal.patch);
    row = (await A.json("GET", "/api/bots/routines")).routines.find((x: any) => x.id === routineId);
    expect(row).toMatchObject({ cron: "0 8 * * 1-5", instructions: "Overdue items first. Then the rest." });

    const bad = await A.json("POST", `/api/bots/routines/${routineId}/propose`, {
      messages: [{ role: "user", content: "daily at 25:00" }],
    });
    expect(bad.proposal).toBeNull();
    expect(bad.reply).toMatch(/could not make that change/);
    await member.json("POST", `/api/bots/routines/${routineId}/propose`, { messages: [] }, 403);
    await B.json(
      "POST",
      `/api/bots/routines/${routineId}/propose`,
      { messages: [{ role: "user", content: "at 8" }] },
      404,
    );
  });
});

describe("run history and inline failure reasons", () => {
  it("lists a routine's runs with duration, cost, output and steps, and shows why the last one stopped", async () => {
    const t0 = new Date(Date.now() - 120_000);
    const ok = crypto.randomUUID();
    const budget = crypto.randomUUID();
    await withTenant(app.db, tenantA, async (tx) => {
      await tx.insert(botRuns).values([
        {
          id: ok,
          tenantId: tenantA,
          botId,
          routineId,
          trigger: "schedule",
          input: "x",
          status: "done",
          result: "Three meetings today.",
          costUsd: 0.0012,
          createdAt: t0,
          startedAt: t0,
          finishedAt: new Date(t0.getTime() + 42_000),
        },
        {
          id: budget,
          tenantId: tenantA,
          botId,
          routineId,
          trigger: "schedule",
          input: "x",
          status: "paused_budget",
          error: "Paused: the bot's daily spending limit ($0.50) is reached",
          createdAt: new Date(t0.getTime() + 60_000),
          startedAt: new Date(t0.getTime() + 60_000),
          finishedAt: new Date(t0.getTime() + 61_000),
        },
      ]);
      await tx.insert(botSteps).values({
        id: crypto.randomUUID(),
        tenantId: tenantA,
        runId: ok,
        botId,
        kind: "model",
        status: "ok",
        detail: "qwen · 100+20 tokens",
      });
      await tx.update(routines).set({ lastRunId: budget }).where(sql`id = ${routineId}`);
    });
    const h = await A.json("GET", `/api/bots/routines/${routineId}/runs`);
    expect(h.runs.map((r: any) => r.status)).toEqual(["paused_budget", "done"]);
    expect(h.runs[1]).toMatchObject({ durationS: 42, costUsd: 0.0012, result: "Three meetings today." });
    expect(h.runs[1].steps).toEqual([expect.objectContaining({ kind: "model", detail: "qwen · 100+20 tokens" })]);
    expect(h.runs[0].problem.kind).toBe("budget");
    expect((await member.json("GET", `/api/bots/routines/${routineId}/runs`)).runs).toHaveLength(2);
    await B.json("GET", `/api/bots/routines/${routineId}/runs`, undefined, 404);

    let row = (await A.json("GET", "/api/bots/routines")).routines.find((x: any) => x.id === routineId);
    expect(row.problem).toEqual({ kind: "budget", text: "Paused: the bot's daily spending limit ($0.50) is reached" });
    expect(row.lastRun.status).toBe("paused_budget");

    // A later skipped start (a mailbox that could not be read) is shown over the older run.
    await withTenant(app.db, tenantA, (tx) =>
      tx.insert(triggerEvents).values({
        id: crypto.randomUUID(),
        tenantId: tenantA,
        routineId,
        status: "error",
        summary: "Could not check: gmail token expired, reconnect it",
      }),
    );
    row = (await A.json("GET", "/api/bots/routines")).routines.find((x: any) => x.id === routineId);
    expect(row.problem.kind).toBe("connector");
  });
});
