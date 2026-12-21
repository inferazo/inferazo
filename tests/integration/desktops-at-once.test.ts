import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant } from "./helpers";

/**
 * Desktops at once (computer-runtime.ts claimSlotFor): each workspace runs at most its plan's number of desktops
 * (packages/core/src/plans.ts concurrentDesktops), and the server its own cap (the test server: 2, Docker-style fake
 * desktops). A task past the plan's number is refused with a message naming the plan, or waits in line; a workspace
 * waiting for one of its own desktops does not hold up another workspace's queued task; admins see the count.
 */
const saas = inject("saas");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`session never got there: ${JSON.stringify({ status: s?.status, error: s?.error })}`);
}

const bot = async (c: Client, name: string) => {
  const b = await c.json("POST", "/api/bots", { name, instructions: "x" }, 201);
  return (b.id ?? b.bot?.id) as string;
};
const start = (c: Client, botId: string, queue = false) =>
  c.req("POST", "/api/computer-sessions", { taskKey: "invoice", botId, ...(queue ? { queue: true } : {}) });

describe("saas: desktops at once per plan", () => {
  let P: Client; // Personal plan: 1 desktop at once
  let W: Client; // trial: 2 at once (the server's whole cap in this suite)
  const p: string[] = [];
  const w: string[] = [];
  let pFirst = "";
  let pQueued = "";

  beforeAll(async () => {
    ({ c: P } = await newTenant(base, outbox, "pia@desks-p.example", "Desks P"));
    const { url } = await P.json("POST", "/api/billing/checkout", { plan: "personal", interval: "month" });
    expect((await fetch(url, { redirect: "manual" })).status).toBe(303);
    expect((await P.json("GET", "/api/billing")).limits.concurrentDesktops).toBe(1);
    ({ c: W } = await newTenant(base, outbox, "wes@desks-w.example", "Desks W"));
    p.push(await bot(P, "P one"), await bot(P, "P two"));
    w.push(await bot(W, "W one"), await bot(W, "W two"));
  });

  it("refuses past the plan's number with a message naming the plan, or queues; admins see the count", async () => {
    const first = await P.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId: p[0] }, 201);
    await until(P, first.id, (x) => !!x.approval);
    const refused = await start(P, p[1]!);
    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body.code).toBe("computers_full");
    expect(body.error).toMatch(/Your plan runs 1 desktop at once/);
    const queued = await (await start(P, p[1]!, true)).json();
    expect(queued.status).toBe("queued");
    const list = await P.json("GET", "/api/computer-sessions");
    expect(list.desktops).toMatchObject({ working: 1, queued: 1, limit: 1 });
    expect((await P.json("GET", "/api/billing")).usage.desktops).toMatchObject({ working: 1, queued: 1, limit: 1 });
    pFirst = first.id;
    pQueued = queued.id;
  });

  it("a workspace waiting for its own desktop does not hold up another workspace's queued task", async () => {
    // W fills the server's other slot, and its second task waits for the server (not its plan).
    const w1 = await W.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId: w[0] }, 201);
    const s1 = await until(W, w1.id, (x) => !!x.approval);
    const full = await start(W, w[1]!);
    expect(full.status).toBe(409);
    expect((await full.json()).error).toMatch(/Every computer on this server is busy/);
    const w2 = await (await start(W, w[1]!, true)).json();
    expect(w2.status).toBe("queued");
    // P's queued task is ahead of W's in line, but P is at its plan's number: W's starts when W's first one ends.
    await W.json("POST", `/api/gateway/approvals/${s1.approval.id}`, { decision: "approve" });
    await until(W, w1.id, (x) => !x.active);
    const s2 = await until(W, w2.id, (x) => !!x.approval);
    expect(s2.status).toBe("waiting_approval");
    expect((await P.json("GET", `/api/computer-sessions/${pQueued}`)).status).toBe("queued");
    await W.json("POST", `/api/computer-sessions/${w2.id}/stop`);
    await until(W, w2.id, (x) => !x.active);
  });

  it("the plan's queued task starts once its own desktop frees up", async () => {
    await P.json("POST", `/api/computer-sessions/${pFirst}/stop`);
    await until(P, pFirst, (x) => !x.active);
    const s = await until(P, pQueued, (x) => !!x.approval);
    expect(s.status).toBe("waiting_approval");
    await P.json("POST", `/api/computer-sessions/${pQueued}/stop`);
    await until(P, pQueued, (x) => !x.active);
  });
});
