import { afterEach, describe, expect, it, vi } from "vitest";

// The device behind a token: "tok-ana" is Ana's desktop, "tok-bo" is Bo's, anything else is refused.
vi.mock("../lib/server/connect", () => ({
  deviceFromToken: async (h: string | null) => {
    if (h === "Bearer tok-ana") return { id: "dev-ana", tenantId: "t1", userId: "ana" };
    if (h === "Bearer tok-bo") return { id: "dev-bo", tenantId: "t1", userId: "bo" };
    const { HttpError } = await import("../lib/server/http");
    throw new HttpError(401, "This computer was removed or its token is no longer valid");
  },
}));
// The activity log is best effort here: no database in unit tests.
vi.mock("../lib/server/services", () => ({
  db: () => {
    throw new Error("no database in unit tests");
  },
}));

const tc = await import("../lib/server/this-computer");

function ask(over: Partial<import("../lib/server/this-computer").Ask> = {}) {
  const now = Date.now();
  const a = {
    id: crypto.randomUUID(),
    tenantId: "t1",
    userId: "ana",
    botId: "b1",
    runId: null,
    botName: "Ada",
    person: "Ana",
    kind: "run" as const,
    command: "df -h",
    cwd: null,
    reason: "disk space",
    createdAt: now,
    expiresAt: now + tc.WAIT_MS,
    status: "waiting" as const,
    ...over,
  };
  tc.hub().asks.set(a.id, a);
  return a;
}

afterEach(() => {
  const h = tc.hub();
  h.asks.clear();
  h.presence.clear();
  h.waiters.clear();
});

describe("This computer (lib/server/this-computer.ts)", () => {
  it("counts a desktop as open only with the switch on and a poll in the last minute", async () => {
    const h = tc.hub();
    expect(tc.online(h, "t1", "ana")).toBe(false);
    await tc.pollDesktop("Bearer tok-ana", { enabled: false }, 0);
    expect(tc.online(h, "t1", "ana")).toBe(false);
    await tc.pollDesktop("Bearer tok-ana", { enabled: true }, 0);
    expect(tc.online(h, "t1", "ana")).toBe(true);
    expect(tc.online(h, "t1", null)).toBe(true);
    expect(tc.online(h, "t1", "bo")).toBe(false);
    expect(tc.online(h, "t2", null)).toBe(false);
    expect(tc.online(h, "t1", "ana", Date.now() + tc.ONLINE_MS + 1)).toBe(false);
  });

  it("gives a request only to the desktop of the person it is for, and only with the switch on", async () => {
    const a = ask();
    expect((await tc.pollDesktop("Bearer tok-bo", { enabled: true }, 0)).requests).toEqual([]);
    expect((await tc.pollDesktop("Bearer tok-ana", { enabled: false }, 0)).requests).toEqual([]);
    const r = await tc.pollDesktop("Bearer tok-ana", { enabled: true }, 0);
    expect(r.requests).toEqual([
      {
        id: a.id,
        kind: "run",
        bot: "Ada",
        person: "Ana",
        reason: "disk space",
        command: "df -h",
        cwd: null,
        expiresAt: a.expiresAt,
      },
    ]);
    expect(a.status).toBe("sent");
    await expect(tc.pollDesktop("Bearer nope", { enabled: true }, 0)).rejects.toThrow(/removed/);
  });

  it("wakes a waiting poll when a request arrives", async () => {
    const p = tc.pollDesktop("Bearer tok-ana", { enabled: true }, 5000);
    await new Promise((r) => setTimeout(r, 20));
    const a = ask();
    // createAsk wakes the person's waiters; do the same here without the database.
    for (const w of tc.hub().waiters.get("t1:ana") ?? []) w();
    expect((await p).requests.map((x) => x.id)).toEqual([a.id]);
  });

  it("takes one answer per request, from that person's desktop only", async () => {
    const a = ask();
    await expect(tc.answerDesktop("Bearer tok-bo", a.id, { decision: "approved" })).rejects.toThrow(/No such/);
    const r = await tc.answerDesktop("Bearer tok-ana", a.id, {
      decision: "approved",
      result: { exitCode: 0, output: "ok", timedOut: false, extra: "dropped" },
    });
    expect(r.status).toBe("approved");
    expect(await tc.askStatus("t1", a.id)).toEqual({
      status: "approved",
      result: { exitCode: 0, output: "ok", timedOut: false },
      error: undefined,
      reason: undefined,
    });
    // A late "denied" changes nothing.
    expect((await tc.answerDesktop("Bearer tok-ana", a.id, { decision: "denied" })).status).toBe("approved");
    await expect(tc.askStatus("t2", a.id)).rejects.toThrow(/No such/);

    const b = ask();
    await tc.answerDesktop("Bearer tok-ana", b.id, { decision: "denied", reason: "No file was chosen" });
    expect((await tc.askStatus("t1", b.id)).reason).toBe("No file was chosen");
    // Anything but approved/expired is a No.
    const c = ask();
    await tc.answerDesktop("Bearer tok-ana", c.id, { decision: "yes please" });
    expect((await tc.askStatus("t1", c.id)).status).toBe("denied");
  });

  it("expires unanswered requests and caps what comes back", async () => {
    const a = ask({ expiresAt: Date.now() - 1 });
    expect(tc.sweep(tc.hub()).map((x) => x.id)).toEqual([a.id]);
    expect(a.status).toBe("expired");
    expect(tc.pendingFor(tc.hub(), "t1", "ana")).toEqual([]);
    const big = tc.cleanResult({ output: "x".repeat(70_000), text: "y".repeat(300_000), name: 5 });
    expect((big.output as string).length).toBe(64 * 1024);
    expect((big.text as string).length).toBe(256 * 1024);
    expect(big.name).toBeUndefined();
  });
});
