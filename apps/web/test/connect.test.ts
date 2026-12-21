import { describe, expect, it } from "vitest";
import { fallbackText, noticeDue, routedHosts } from "../lib/server/connect";

/** Inferazo Connect's web-side decisions that need no database (the rest: tests/integration/connect.test.ts). */
describe("the 'browsing from our server' note", () => {
  it("is said once per chat per 12 hours, only when the person wants routing and no computer is online", () => {
    const seen = new Map<string, number>();
    const t0 = Date.parse("2026-12-18T09:00:00Z");
    expect(noticeDue(seen, "room1", false, false, t0)).toBe(false); // routing off: nothing to say
    expect(noticeDue(seen, "room1", true, true, t0)).toBe(false); // a computer is online: it routes
    expect(noticeDue(seen, "room1", true, false, t0)).toBe(true);
    expect(noticeDue(seen, "room1", true, false, t0 + 3600_000)).toBe(false);
    expect(noticeDue(seen, "room2", true, false, t0 + 3600_000)).toBe(true);
    expect(noticeDue(seen, "room1", true, false, t0 + 13 * 3600_000)).toBe(true);
  });

  it("says what happens in plain words", () => {
    expect(fallbackText(false)).toBe(
      "Your computer isn't connected, so I'm browsing from our server — some sites may block or ask for checks.",
    );
    expect(fallbackText(true)).toContain("from the server");
  });
});

describe("the routed-hosts audit entry", () => {
  it("counts hosts that went through a person's computer, never paths, and nothing that went from the server", () => {
    const s = routedHosts([
      { kind: "request", host: "www.reddit.com", device: "d1" },
      { kind: "request", host: "www.reddit.com", device: "d1" },
      { kind: "request", host: "x.com", device: "d1" },
      { kind: "request", host: "example.org" },
      { kind: "blocked", host: "nas.local", device: "d1" },
    ]);
    expect(s).toEqual({ devices: ["d1"], hosts: { "www.reddit.com": 2, "x.com": 1 }, connections: 3 });
  });
});
