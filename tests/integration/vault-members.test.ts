import { internalComputerToken } from "@inferazo/bots/computer-tool";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Settings → Vault → Who can do what, with members who ask a bot (in the chat) to use its computer:
 * - "Members can save their own logins" off (the default): the sign-in card offers no save, a save is refused, and a
 *   one-time sign-in still works. On: the member's login is their own (owner = them), used in tasks THEY start and
 *   never in another member's; admins see that it exists, never what is in it; off again: kept, not used.
 * - "Members can approve computer steps for tasks they started": the member sees and decides their own task's
 *   computer approval; off: they cannot.
 * Tasks are started as the chat does (the worker's computer-fallback call, acting for the member who asked).
 */
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;
const base = onprem.APP_URL as string;
const outbox = onprem.MAIL_OUTBOX_DIR as string;
const TOKEN = `Bearer ${internalComputerToken("test-secret-test-secret-test-secret")}`;
const DEMO = "demo.inferazo.test";
const PW = "Member-Own-Pass-8841";

let A: Client; // admin
let B: Client; // member who saves a login
let C: Client; // another member
let tenantId = "";
let bId = "";
let cId = "";
let botId = "";
let handle = "";

async function idle(c: Client) {
  for (let i = 0; i < 160; i++) {
    const { sessions } = await c.json("GET", "/api/computer-sessions");
    let busy = 0;
    for (const s of (sessions as any[]).filter((x) => !x.finishedAt)) {
      if (!(await c.json("GET", `/api/computer-sessions/${s.id}`)).active) continue;
      busy++;
      await c.req("POST", `/api/computer-sessions/${s.id}/stop`);
    }
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("the computer stayed busy");
}

async function until(id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await A.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `session never got there: ${JSON.stringify({ status: s?.status, needs: s?.needs, steps: s?.steps?.map((x: any) => [x.tool, x.summary]) })}`,
  );
}

/** A task the member asked for in the chat: the staff area of the demo portal, which needs signing in. */
async function taskFor(userId: string): Promise<string> {
  await idle(A);
  const r = await fetch(`${base}/api/internal/computer-fallback`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: TOKEN },
    body: JSON.stringify({
      tenantId,
      botId,
      computer: handle,
      actor: `user:${userId}`,
      service: "the staff area",
      task: "Find my leave balance in the staff area",
      reason: "no_connector",
      site: `http://${DEMO}/`, // the fake desktop shows the staff sign-in first for the portal home
    }),
  });
  expect(r.status).toBe(201);
  return (await r.json()).sessionId as string;
}

async function member(email: string): Promise<[Client, string]> {
  await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201).catch(() => null);
  const c = await signIn(base, outbox, email);
  await c.req("POST", "/api/invitations/accept", { id: inviteLink(outbox, email) });
  return [c, (await c.json("GET", "/api/me")).user.id];
}

beforeAll(async () => {
  const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
  A =
    a && (await a.get("/api/me")).status === 200
      ? a
      : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
  tenantId = (await A.json("GET", "/api/me")).tenant.id;
  [B, bId] = await member("bea@harbor.example");
  [C, cId] = await member("cyd@harbor.example");
  // a bot with its own computer (starting a demo task with it gives it one), and no shared login for the demo site
  await idle(A);
  const bot = await A.json(
    "POST",
    "/api/bots",
    { name: `Member helper ${Date.now() % 100000}`, instructions: "x" },
    201,
  );
  botId = bot.id ?? bot.bot?.id;
  await A.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId }, 201);
  await idle(A);
  handle = (await A.json("GET", "/api/computers")).computers.find((x: any) => x.botId === botId).connectorHandle;
  for (const r of (await A.json("GET", "/api/computers/logins")).logins)
    await A.json("DELETE", `/api/computers/logins/${r.id}`);
  await A.json("PATCH", "/api/vault/settings", { membersSaveLogins: false, membersApproveComputer: true });
});

describe("members and the vault's switches", () => {
  it("only admins change the switches; anyone can read them", async () => {
    expect(await B.json("GET", "/api/vault/settings")).toMatchObject({
      membersSaveLogins: false,
      membersApproveComputer: true,
      membersUseCards: false,
      botsSignInWithoutAsking: true,
    });
    expect((await B.req("PATCH", "/api/vault/settings", { membersSaveLogins: true })).status).toBe(403);
    expect((await A.req("PATCH", "/api/vault/settings", {})).status).toBe(400);
  });

  it("switch off: the card offers no save, a save is refused, a one-time sign-in works", async () => {
    const id = await taskFor(bId);
    await until(id, (s) => s.status === "waiting_person");
    expect(await B.json("GET", `/api/computer-sessions/${id}/sign-in`)).toEqual({
      available: true,
      canSave: false,
      saveTo: null,
    });
    expect((await C.req("GET", `/api/computer-sessions/${id}/sign-in`)).status).toBe(403);
    expect(await A.json("GET", `/api/computer-sessions/${id}/sign-in`)).toMatchObject({ canSave: true, saveTo: "bot" });
    const no = await B.req("POST", `/api/computer-sessions/${id}/sign-in`, {
      site: DEMO,
      username: "mary.wanjiru",
      password: PW,
      save: true,
    });
    expect(no.status).toBe(403);
    expect((await no.json()).code).toBe("save_off");
    expect(
      await B.json("POST", `/api/computer-sessions/${id}/sign-in`, {
        site: DEMO,
        username: "mary.wanjiru",
        password: PW,
      }),
    ).toEqual({ site: DEMO, state: "signed_in", saved: false });
    await idle(A);
  });

  it("switch on: the member's own login, used in their tasks only, never in another member's", async () => {
    await A.json("PATCH", "/api/vault/settings", { membersSaveLogins: true });
    const first = await taskFor(bId);
    await until(first, (s) => s.status === "waiting_person");
    expect(await B.json("GET", `/api/computer-sessions/${first}/sign-in`)).toEqual({
      available: true,
      canSave: true,
      saveTo: "personal",
    });
    expect(
      await B.json("POST", `/api/computer-sessions/${first}/sign-in`, {
        site: DEMO,
        username: "mary.wanjiru",
        password: PW,
        save: true,
      }),
    ).toEqual({ site: DEMO, state: "signed_in", saved: true });
    await idle(A);

    // the admin sees that it exists (site, owner), never its contents; it is not a shared item
    const v = await A.json("GET", "/api/vault");
    const mine = v.personalLogins.find((p: any) => p.site === DEMO);
    expect(mine).toMatchObject({ owner: "bea@harbor.example" });
    expect(v.items.some((i: any) => i.kind === "login" && i.site === DEMO)).toBe(false);
    expect(JSON.stringify(v)).not.toContain(PW);
    expect(JSON.stringify(v)).not.toContain("mary.wanjiru");

    // another member's task does not get it: it needs a person to sign in
    const other = await taskFor(cId);
    const s1 = await until(other, (s) => s.status === "waiting_person" || s.status === "waiting_approval" || !s.active);
    expect(s1.status).toBe("waiting_person");
    expect((await C.json("GET", "/api/gateway/approvals")).approvals).toEqual([]);
    await idle(A);

    // the member's own next task uses it: the sign-in waits for their OK (the login does not sign in without asking)
    const again = await taskFor(bId);
    const s2 = await until(again, (s) => s.status === "waiting_approval" || s.status === "waiting_person" || !s.active);
    expect(s2.status, JSON.stringify(s2.steps?.map((x: any) => x.summary))).toBe("waiting_approval");
    // ... which they may decide themselves (Members can approve computer steps for tasks they started)
    const mineToDecide = (await B.json("GET", "/api/gateway/approvals")).approvals as any[];
    expect(mineToDecide.length).toBe(1);
    expect((await C.json("GET", "/api/gateway/approvals")).approvals).toEqual([]);
    expect((await C.req("POST", `/api/gateway/approvals/${mineToDecide[0].id}`, { decision: "approve" })).status).toBe(
      403,
    );
    await A.json("PATCH", "/api/vault/settings", { membersApproveComputer: false });
    expect((await B.json("GET", "/api/gateway/approvals")).approvals).toEqual([]);
    expect((await B.req("POST", `/api/gateway/approvals/${mineToDecide[0].id}`, { decision: "approve" })).status).toBe(
      403,
    );
    await A.json("PATCH", "/api/vault/settings", { membersApproveComputer: true });
    expect((await B.json("POST", `/api/gateway/approvals/${mineToDecide[0].id}`, { decision: "approve" })).status).toBe(
      "approved",
    );
    const done = await until(again, (s) => !s.active);
    expect(done.status, JSON.stringify(done.steps?.map((x: any) => x.summary))).toBe("done");
    const activity = await A.req("GET", "/api/activity?limit=500");
    expect(
      [await activity.text(), JSON.stringify(done), JSON.stringify(await fakeRequests(fake))].join("\n"),
    ).not.toContain(PW);
  });

  it("switch off again: the member's login is kept but not used; an admin may remove it", async () => {
    await A.json("PATCH", "/api/vault/settings", { membersSaveLogins: false });
    const id = await taskFor(bId);
    const s = await until(id, (x) => x.status === "waiting_person" || x.status === "waiting_approval" || !x.active);
    expect(s.status).toBe("waiting_person");
    await idle(A);
    const p = (await A.json("GET", "/api/vault")).personalLogins.find((x: any) => x.site === DEMO);
    expect(p).toBeTruthy();
    expect((await C.req("DELETE", `/api/vault/${p.id}`)).status).toBe(404);
    await A.json("DELETE", `/api/vault/${p.id}`);
    expect((await A.json("GET", "/api/vault")).personalLogins.some((x: any) => x.site === DEMO)).toBe(false);
  });
});
