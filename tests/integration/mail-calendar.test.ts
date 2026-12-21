import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * The Mail and Calendar views over HTTP on the hosted-trial server, against the fake Google APIs: threads of a
 * connected mailbox and one message read through the gateway as the person, bots' drafts waiting for approval shown
 * on the thread they answer (and decided through approvals), a week of the calendar with "Inferazo notes", events a
 * bot made or waits to make and bots' routines, who may decide what, and isolation between workspaces.
 */
const saas = inject("saas");
const providers = inject("providers");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;
const WEEK = "2026-12-14T00:00:00.000Z";

let A: Client; // owner of workspace A
let M: Client; // member of workspace A
let C: Client; // owner of workspace C
let tenantA = "";
let owner: pg.Client;
const ids: Record<string, string> = {};

async function connect(c: Client, kind: string, name: string) {
  const r = await c.json("POST", "/api/connectors", { kind, name }, 201);
  const state = new URL(r.authorizeUrl).searchParams.get("state");
  const back = await c.get(`/connectors/callback/google?code=good-code-1&state=${state}`);
  expect(back.status).toBeGreaterThanOrEqual(300);
  return r as { id: string; handle: string };
}

/** A bot's paused action, as the broker leaves it: a run waiting for approval and its approval row. */
async function waitingAction(botId: string, runBy: string, tool: string, args: object, status = "pending") {
  const run = crypto.randomUUID();
  const ap = crypto.randomUUID();
  await owner.query(
    `insert into bot_runs (id, tenant_id, bot_id, trigger, input, status, created_by, created_at)
     values ($1, $2, $3, 'manual', 'x', 'waiting_approval', $4, now())`,
    [run, tenantA, botId, runBy],
  );
  await owner.query(
    `insert into bot_approvals (id, tenant_id, run_id, bot_id, tool_call_id, tool, effect, args, status, expires_at)
     values ($1, $2, $3, $4, 'call-1', $5, 'write', $6, $7, now() + interval '1 day')`,
    [ap, tenantA, run, botId, tool, JSON.stringify(args), status],
  );
  return ap;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "lia@mailcal-a.example", "Mail A"));
  ({ c: C } = await newTenant(base, outbox, "cal@mailcal-c.example", "Mail C"));
  await A.json("POST", "/api/admin/invitations", { email: "max@mailcal-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "max@mailcal-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "max@mailcal-a.example") });
  ids.member = (await M.json("GET", "/api/me")).user.id;
  ids.owner = (await A.json("GET", "/api/me")).user.id;
});
// The runs made here never had a worker; stop them, so another file's BotWorker.drain() does not pick them up.
afterAll(async () => {
  if (tenantA) {
    await owner.query("update bot_approvals set status = 'rejected' where tenant_id = $1 and status = 'pending'", [
      tenantA,
    ]);
    await owner.query("update bot_runs set status = 'stopped', finished_at = now() where tenant_id = $1", [tenantA]);
  }
  await owner?.end();
});

describe("mail and calendar views", () => {
  it("with nothing connected, both say so", async () => {
    expect(await M.json("GET", "/api/mail")).toEqual({ mailboxes: [], box: null, threads: [], otherDrafts: [] });
    const w = await M.json("GET", `/api/calendar?from=${WEEK}`);
    expect(w).toMatchObject({ from: WEEK, to: "2026-12-21T00:00:00.000Z", calendars: [], entries: [], errors: [] });
  });

  it("lists a mailbox's threads and reads one message as the person; a bot's draft shows on its thread", async () => {
    await fetch(`${providers}/__apps`, {
      method: "POST",
      body: JSON.stringify({ google: { clientId: "google-client-mc", clientSecret: "google-secret-mc" } }),
    });
    await A.json("PUT", "/api/connectors/apps", {
      provider: "google",
      clientId: "google-client-mc",
      clientSecret: "google-secret-mc",
    });
    const gmail = await connect(A, "gmail", "Front desk");
    const cal = await connect(A, "google_calendar", "Office calendar");
    ids.gmail = gmail.id;
    ids.gmailHandle = gmail.handle;
    ids.calHandle = cal.handle;
    ids.bot = (await A.json("POST", "/api/bots", { name: "Desk Bot", instructions: "Answer mail." }, 201)).bot.id;
    ids.draft = await waitingAction(ids.bot!, ids.member!, `${gmail.handle}.draft_reply`, {
      id: "m1",
      body: "Hello Ana, we have paid invoice 4471 today.",
    });
    ids.loose = await waitingAction(ids.bot!, ids.owner!, `${gmail.handle}.send_message`, {
      to: ["k.lin@example.org"],
      subject: "Your new matter",
      body: "We will call you.",
    });

    const d = await M.json("GET", "/api/mail");
    expect(d.box).toMatchObject({ id: gmail.id, name: "Front desk", kind: "gmail" });
    const inv = d.threads.find((t: any) => t.subject === "Invoice 4471 still unpaid?");
    expect(inv).toMatchObject({ unread: 1, senders: ["a.reyes@example.com"] });
    expect(inv.messages.map((m: any) => m.id)).toEqual(["m1"]);
    expect(inv.drafts).toHaveLength(1);
    expect(inv.drafts[0]).toMatchObject({ id: ids.draft, botName: "Desk Bot", canDecide: true, status: "pending" });
    // A draft that answers no listed message is shown on its own; the member did not ask for it, so may not send it.
    expect(d.otherDrafts.map((x: any) => [x.id, x.canDecide])).toEqual([[ids.loose, false]]);
    expect((await A.json("GET", "/api/mail")).otherDrafts[0].canDecide).toBe(true);

    const s = await M.json("GET", "/api/mail?q=tenancy");
    expect(s.threads.map((t: any) => t.subject)).toEqual(["New matter: tenancy dispute"]);

    const one = await M.json("GET", `/api/mail/${gmail.id}/m1`);
    expect(one.message).toMatchObject({ id: "m1", from: "a.reyes@example.com" });
    expect(one.message.body).toContain("invoice 4471");
    expect((await M.get(`/api/mail/${crypto.randomUUID()}/m1`)).status).toBe(404);
    expect((await M.get(`/api/mail?box=${crypto.randomUUID()}`)).status).toBe(404);

    // The reads went through the gateway as the member, in the activity log under the connector.
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    expect(log.some((r) => /list_messages|read_message/.test(JSON.stringify(r)))).toBe(true);

    // Deciding the draft is the existing approval: the member who asked may discard it; the owner's may not.
    expect((await M.post(`/api/bots/approvals/${ids.loose}`, { decision: "reject" })).status).toBe(403);
    await M.json("POST", `/api/bots/approvals/${ids.draft}`, { decision: "reject" });
    const after = await M.json("GET", "/api/mail");
    expect(after.threads.find((t: any) => t.subject === "Invoice 4471 still unpaid?").drafts).toEqual([]);
  });

  it("shows a week of the calendar with notes, bots' events and routines", async () => {
    // An event a bot made earlier (an approved create_event), and one waiting for approval.
    await waitingAction(
      ids.bot!,
      ids.owner!,
      `${ids.calHandle}.create_event`,
      { subject: "Kiln & Co call", start: "2026-12-18T17:00:00+03:00", end: "2026-12-18T14:30:00Z" },
      "done",
    );
    ids.ev = await waitingAction(ids.bot!, ids.member!, `${ids.calHandle}.create_event`, {
      subject: "Follow-up with Ana",
      start: "2026-12-16T11:00:00Z",
      end: "2026-12-16T11:30:00Z",
    });
    // The member's meeting bot was in the partners' meeting.
    const meeting = crypto.randomUUID();
    await owner.query(
      `insert into meeting_sessions (id, tenant_id, created_by, url, platform, title, source, event_id, status)
       values ($1, $2, $3, 'https://meet.google.com/abc-defg-hij', 'meet', 'Partners'' meeting', 'calendar', 'e1', 'done')`,
      [meeting, tenantA, ids.member],
    );
    // A routine every Monday at 09:00 UTC.
    await owner.query(
      `insert into routines (id, tenant_id, bot_id, name, trigger, cron, timezone, enabled, instructions, created_by)
       values ($1, $2, $3, 'Monday briefing', 'schedule', '0 9 * * 1', 'UTC', true, 'Brief us.', $4)`,
      [crypto.randomUUID(), tenantA, ids.bot, ids.owner],
    );

    const w = await M.json("GET", `/api/calendar?from=${WEEK}`);
    expect(w.calendars.map((c: any) => c.name)).toEqual(["Office calendar"]);
    expect(w.errors).toEqual([]);
    const by = (t: string) => w.entries.find((e: any) => e.title === t);
    expect(by("Partners' meeting")).toMatchObject({
      kind: "event",
      calendar: "Office calendar",
      location: "Room 1",
      notes: { meetingId: meeting, status: "done" },
      bot: null,
    });
    expect(by("Kiln & Co call")).toMatchObject({ kind: "event", bot: "Desk Bot", notes: null });
    expect(by("Follow-up with Ana")).toMatchObject({
      kind: "waiting",
      start: "2026-12-16T11:00:00.000Z",
      bot: "Desk Bot",
      approval: { id: ids.ev, canDecide: true },
    });
    expect(by("Monday briefing")).toMatchObject({
      kind: "routine",
      start: "2026-12-14T09:00:00.000Z",
      bot: "Desk Bot",
    });
    expect(w.entries.map((e: any) => e.start)).toEqual([...w.entries.map((e: any) => e.start)].sort());
    // The owner sees the events but not the member's own meeting notes.
    const wa = await A.json("GET", `/api/calendar?from=${WEEK}`);
    expect(wa.entries.find((e: any) => e.title === "Partners' meeting").notes).toBeNull();
    // Another week holds the routine's next Monday, not this week's events.
    const next = await M.json("GET", "/api/calendar?from=2026-12-21T00:00:00.000Z");
    expect(next.entries.filter((e: any) => e.kind === "routine").map((e: any) => e.start)).toEqual([
      "2026-12-21T09:00:00.000Z",
    ]);
  });

  it("a bot shared with selected people only: others see none of its drafts, events or routines", async () => {
    await A.json("PATCH", `/api/bots/${ids.bot}`, { access: { mode: "selected", userIds: [ids.owner] } });
    const w = await M.json("GET", `/api/calendar?from=${WEEK}`);
    expect(w.entries.some((e: any) => e.kind === "routine")).toBe(false);
    // The member's own waiting event stays: they started that run.
    expect(w.entries.some((e: any) => e.kind === "waiting")).toBe(true);
    await A.json("PATCH", `/api/bots/${ids.bot}`, { access: { mode: "everyone" } });
  });

  it("another workspace sees none of it", async () => {
    expect(await C.json("GET", "/api/mail")).toMatchObject({ box: null, threads: [] });
    expect((await C.get(`/api/mail/${ids.gmail}/m1`)).status).toBe(404);
    expect((await C.get(`/api/mail?box=${ids.gmail}`)).status).toBe(404);
    expect((await C.json("GET", `/api/calendar?from=${WEEK}`)).entries).toEqual([]);
    expect((await new (A.constructor as any)(base).get("/api/mail")).status).toBe(401);
    expect((await new (A.constructor as any)(base).get("/api/calendar")).status).toBe(401);
  });
});
