import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Bot computers (fake desktops: COMPUTERS_RUNNER=fake, which keeps each home volume in memory): every bot gets its own
 * computer on its first task, whose home stays between tasks; a snapshot is taken after a task that finished; the
 * computer stays Online between tasks; one task at a time per computer, a second waits in line when asked to and
 * starts by itself; "Reset computer" restores the last snapshot and "Update computer" removes installed apps (admins
 * only, not while a task runs); Inferazo Cloud keeps files but not logins and says its limits.
 */
const saas = inject("saas");
const onprem = inject("onprem");

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`session never got there: ${JSON.stringify({ status: s?.status, error: s?.error })}`);
}

/** Run the demo invoice task to the end (it asks for one approval on the way). */
async function invoiceTask(c: Client, botId: string) {
  const { id, status } = await c.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId }, 201);
  expect(status).toBe("starting");
  const s = await until(c, id, (x) => !!x.approval);
  await c.json("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" });
  return until(c, id, (x) => !x.active);
}

describe("saas: a bot's own computer", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let M: Client;
  let botId = "";
  // a second bot for the later tests: the demo task sends from one page, and a bot may send to one target only 3
  // times a day on Inferazo Cloud (send-limits.ts)
  let botB = "";

  beforeAll(async () => {
    ({ c: A } = await newTenant(base, outbox, "ada@botpc.example", "Bot PC"));
    await A.json("POST", "/api/admin/invitations", { email: "mo@botpc.example", role: "member" }, 201);
    M = await signIn(base, outbox, "mo@botpc.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    await M.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "mo@botpc.example").id,
    });
    const bot = await A.json("POST", "/api/bots", { name: "Desk keeper", instructions: "x" }, 201);
    botId = bot.id ?? bot.bot?.id;
    const b2 = await A.json("POST", "/api/bots", { name: "Queue keeper", instructions: "x" }, 201);
    botB = b2.id ?? b2.bot?.id;
  });

  it("gets its computer with its first task, keeps it Online after, and snapshots its home", async () => {
    const before = await A.json("GET", `/api/bots/${botId}/computer/cloud`);
    expect(before).toMatchObject({ runsHere: true, exists: false, presence: "offline", keepsLogins: false });
    // Inferazo Cloud: files kept (1 GB), never logins; ten minutes a task; deleted after 14 days unused
    expect(before).toMatchObject({ homeCapBytes: 1024 ** 3 });
    expect(before.limits).toMatchObject({ minutes: 10, maxSteps: 60, staleDays: 14, maxRunning: 2 });
    expect((await A.req("POST", `/api/bots/${botId}/computer/reset`)).status).toBe(404);
    const s = await invoiceTask(A, botId);
    expect(s.status).toBe("done");
    const after = await A.json("GET", `/api/bots/${botId}/computer/cloud`);
    expect(after).toMatchObject({ exists: true, presence: "online", label: "Awake", busy: false });
    expect(after.snapshots).toHaveLength(1);
    expect(after.homeBytes).toBeGreaterThan(0);
    const panel = await A.json("GET", `/api/bots/${botId}/computer`);
    expect(panel).toMatchObject({ presence: "online", presenceLabel: "Awake", state: "running" });
    // the same computer the next time: one per bot
    expect((await invoiceTask(A, botId)).status).toBe("done");
    const { computers } = await A.json("GET", "/api/computers");
    expect(computers.filter((c: any) => c.botId === botId)).toHaveLength(1);
  });

  it("one task at a time: a second one waits in line and starts by itself", async () => {
    const { id: first } = await A.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId: botB }, 201);
    const s1 = await until(A, first, (x) => !!x.approval);
    expect((await A.req("POST", "/api/computer-sessions", { taskKey: "invoice", botId: botB })).status).toBe(409);
    const q = await A.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId: botB, queue: true }, 201);
    expect(q).toMatchObject({ status: "queued", position: 1 });
    expect(await A.json("GET", `/api/bots/${botB}/computer`)).toMatchObject({ state: "queued", queuePosition: 1 });
    // not while a task runs
    expect((await A.req("POST", `/api/bots/${botB}/computer/reset`)).status).toBe(409);
    await A.json("POST", `/api/gateway/approvals/${s1.approval.id}`, { decision: "approve" });
    await until(A, first, (x) => !x.active);
    // it starts by itself once the first is done, and gets as far as the same approval
    const s2 = await until(A, q.id, (x) => !!x.approval);
    expect(s2.status).toBe("waiting_approval");
    await A.json("POST", `/api/computer-sessions/${q.id}/stop`);
    await until(A, q.id, (x) => !x.active);
  });

  it("Update removes installed apps and Reset restores the last snapshot; admins only", async () => {
    expect((await M.req("POST", `/api/bots/${botB}/computer/update`)).status).toBe(403);
    expect((await M.req("POST", `/api/bots/${botB}/computer/reset`)).status).toBe(403);
    const u = await A.json("POST", `/api/bots/${botB}/computer/update`);
    expect(u).toMatchObject({ exists: true, busy: false });
    const r = await A.json("POST", `/api/bots/${botB}/computer/reset`);
    expect(r.snapshots.length).toBeGreaterThan(0);
    const acts = (await A.json("GET", "/api/activity?limit=60")).activity.map((x: any) => x.action);
    expect(acts).toEqual(expect.arrayContaining(["computer.update", "computer.reset", "computer.bot_computer"]));
    // the computer works after both
    expect((await invoiceTask(A, botB)).status).toBe("done");
  });
});

describe("saas: sending limits on a bot's computer", () => {
  it("a send past the bot's daily limit is not offered for approval; the task ends saying so", async () => {
    const base = saas.APP_URL as string;
    const { c } = await newTenant(base, saas.MAIL_OUTBOX_DIR as string, "lim@botpc.example", "Limits Co");
    const bot = await c.json("POST", "/api/bots", { name: "Poster", instructions: "x" }, 201);
    const botId = bot.id ?? bot.bot?.id;
    // the trial's limits: an admin may lower them, not raise them
    expect((await c.req("PUT", "/api/computers/settings", { sendsPerDay: 11 })).status).toBe(400);
    expect((await c.json("PUT", "/api/computers/settings", { sendsPerDay: 1 })).settings.sendsPerDay).toBe(1);
    // the demo task's OK button sends (it waits for approval): the first send goes out and is counted
    expect((await invoiceTask(c, botId)).status).toBe("done");
    const { id } = await c.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId }, 201);
    const s = await until(c, id, (x) => !x.active);
    expect(s.approval ?? null).toBeNull();
    expect(s.status).toBe("failed");
    expect(s.answer).toMatch(/today's sending limit \(1 send a day through its computer\)/);
    const acts = (await c.json("GET", "/api/activity?limit=100")).activity.map((x: any) => x.action);
    expect(acts).toContain("computer.send_limited");
  });
});

describe("onprem: a bot's own computer", () => {
  it("keeps logins, runs longer tasks and is never deleted for being unused", async () => {
    const base = onprem.APP_URL as string;
    const outbox = onprem.MAIL_OUTBOX_DIR as string;
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    const A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const bot = await A.json(
      "POST",
      "/api/bots",
      { name: `Desk keeper ${Date.now() % 100000}`, instructions: "x" },
      201,
    );
    const info = await A.json("GET", `/api/bots/${bot.id ?? bot.bot?.id}/computer/cloud`);
    // no computer before its first task, so nothing to reset or update yet
    expect(info).toMatchObject({ runsHere: true, exists: false, keepsLogins: true, canChange: false });
    expect(info.limits).toMatchObject({ minutes: 30, maxSteps: 150, staleDays: 0, maxRunning: 4 });
  });
});
