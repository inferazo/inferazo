/**
 * First-week check-ins (packages/bots/src/checkins.ts) on the real database: the worker's hourly sweep posts one only
 * while the person is active, by day, with something to say, at most 8 a day, and switches the routine off after the
 * bot's first week. The web side (made on first open, "Stop check-ins") is in bot-pages.test.ts.
 */
import { BotWorker, createRun, ensureDmRoom, InProcessSandbox, normaliseBot, postRoomMessage } from "@inferazo/bots";
import { CHECKIN_INSTRUCTIONS, CHECKIN_NAME, CHECKINS, localHour } from "@inferazo/bots/checkins";
import { botRuns, bots, createDb, type Db, roomMessages, routines, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";

const A = "tenant-checkins";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let worker: BotWorker;

/** A fixed-offset zone where it is now between 10:00 and 17:59, so the day-hours rule lets a check-in through. */
function dayZone(): string {
  for (let off = -12; off <= 14; off++) {
    const tz = off === 0 ? "UTC" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
    const h = localHour(new Date(), tz);
    if (h >= 10 && h < 18) return tz;
  }
  return "UTC";
}
function nightZone(): string {
  for (let off = -12; off <= 14; off++) {
    const tz = off === 0 ? "UTC" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
    const h = localHour(new Date(), tz);
    if (h >= 1 && h < 6) return tz;
  }
  return "UTC";
}

async function setup(tz: string) {
  const b = normaliseBot({ name: `Helper ${Math.random().toString(36).slice(2, 7)}`, instructions: "Helps." } as any);
  return withTenant(app.db, A, async (tx) => {
    const [bot] = await tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: A, createdBy: "u1", ...b } as any)
      .returning();
    const { room } = await ensureDmRoom(tx, A, bot!, "u1");
    const id = crypto.randomUUID();
    await tx.insert(routines).values({
      id,
      tenantId: A,
      botId: bot!.id,
      createdBy: "u1",
      name: CHECKIN_NAME,
      trigger: "schedule",
      cron: "0 * * * *",
      timezone: tz,
      config: { builtin: CHECKINS, until: new Date(Date.now() + 6 * 86_400_000).toISOString() },
      instructions: CHECKIN_INSTRUCTIONS,
      roomId: room.id,
      deliver: "room",
      nextRunAt: new Date(Date.now() - 1000),
    });
    return { bot: bot!, room, routineId: id };
  });
}

const due = (id: string) =>
  withTenant(app.db, A, (tx) =>
    tx
      .update(routines)
      .set({ nextRunAt: new Date(Date.now() - 1000) })
      .where(and(eq(routines.tenantId, A), eq(routines.id, id))),
  );
const runsOf = (id: string) =>
  withTenant(app.db, A, (tx) =>
    tx
      .select()
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, A), eq(botRuns.routineId, id))),
  );
const personSays = (roomId: string, body: string) =>
  withTenant(app.db, A, (tx) =>
    postRoomMessage(tx, A, { roomId, authorType: "user", authorId: "u1", authorName: "Dana", body }),
  );

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [A],
  );
  await owner.query(
    "insert into tenant_settings (tenant_id, plan, spend_cap_usd) values ($1, 'onprem', null) on conflict do nothing",
    [A],
  );
  app = createDb(T.appUrl("iz_unit"), 4);
  worker = new BotWorker({
    db: app.db,
    broker: {} as any,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: "http://127.0.0.1:1",
  });
});

afterAll(async () => {
  await owner?.end();
  await app?.pool.end();
});

describe("first-week check-ins", () => {
  it("only while the person is active and with something to say; the reply carries Stop check-ins", async () => {
    const { bot, room, routineId } = await setup(dayZone());
    // nobody here: skipped quietly, the schedule moves on
    await worker.sweep();
    expect(await runsOf(routineId)).toHaveLength(0);
    const [r] = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(routines)
        .where(and(eq(routines.tenantId, A), eq(routines.id, routineId))),
    );
    expect(r!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    // active, but the bot did nothing: still nothing to say
    await personSays(room.id, "hello");
    await due(routineId);
    await worker.sweep();
    expect(await runsOf(routineId)).toHaveLength(0);
    // the bot worked on something: a check-in with the facts
    await withTenant(app.db, A, (tx) =>
      createRun(tx, A, { botId: bot.id, trigger: "manual", input: "Sum up the new contracts", createdBy: "u1" }),
    );
    await due(routineId);
    await worker.sweep();
    const runs = await runsOf(routineId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input).toContain(CHECKIN_INSTRUCTIONS);
    expect(runs[0]!.input).toContain("Sum up the new contracts");
    const [msg] = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(roomMessages)
        .where(and(eq(roomMessages.tenantId, A), eq(roomMessages.runId, runs[0]!.id))),
    );
    expect(msg!.roomId).toBe(room.id);
    expect(msg!.attachments).toEqual([{ type: "checkin", routineId }]);
    // nothing new since that check-in: no second one
    await due(routineId);
    await worker.sweep();
    expect(await runsOf(routineId)).toHaveLength(1);
  });

  it("never overnight", async () => {
    const { bot, room, routineId } = await setup(nightZone());
    await personSays(room.id, "late work");
    await withTenant(app.db, A, (tx) =>
      createRun(tx, A, { botId: bot.id, trigger: "manual", input: "Draft the memo", createdBy: "u1" }),
    );
    await worker.sweep();
    expect(await runsOf(routineId)).toHaveLength(0);
  });

  it("at most 8 a day", async () => {
    const { bot, room, routineId } = await setup(dayZone());
    await personSays(room.id, "busy day");
    await withTenant(app.db, A, async (tx) => {
      for (let i = 0; i < 8; i++)
        await tx.insert(botRuns).values({
          id: crypto.randomUUID(),
          tenantId: A,
          botId: bot.id,
          routineId,
          trigger: "schedule",
          input: "earlier check-in",
          status: "done",
          createdBy: "u1",
        } as any);
      await createRun(tx, A, { botId: bot.id, trigger: "manual", input: "One more thing", createdBy: "u1" });
    });
    await due(routineId);
    await worker.sweep();
    expect(await runsOf(routineId)).toHaveLength(8);
  });

  it("switches itself off after the first week", async () => {
    const { routineId } = await setup(dayZone());
    await withTenant(app.db, A, (tx) =>
      tx
        .update(routines)
        .set({ config: { builtin: CHECKINS, until: new Date(Date.now() - 1000).toISOString() } })
        .where(and(eq(routines.tenantId, A), eq(routines.id, routineId))),
    );
    await worker.sweep();
    const [r] = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(routines)
        .where(and(eq(routines.tenantId, A), eq(routines.id, routineId))),
    );
    expect(r).toMatchObject({ enabled: false, nextRunAt: null });
  });
});
