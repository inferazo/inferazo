import { describe, expect, it } from "vitest";
import { couldNotAnswer, runTimeZone, systemPrompt } from "../src/broker";
import { describeInstant, zonedTimeToInstant } from "../src/cron";
import { activityLine } from "../src/runner";
import { describeOnce, instantToLocal, onceToInstant, specToCron } from "../src/schedule";
import { addressedBots, canDeleteRoomMessage, nextRoutineTime, noMentionHint } from "../src/service";

describe("run once, at a date and time", () => {
  const now = new Date("2026-12-17T07:00:00Z"); // 10:00 in Nairobi
  it("reads the wall-clock time in the routine's zone", () => {
    expect(onceToInstant({ at: "2026-12-18T09:30" }, "Africa/Nairobi", now).toISOString()).toBe(
      "2026-12-18T06:30:00.000Z",
    );
    expect(onceToInstant({ at: "2026-12-18T09:30" }, "America/New_York", now).toISOString()).toBe(
      "2026-12-18T14:30:00.000Z",
    );
    expect(onceToInstant({ at: "2026-12-18T09:30" }, "UTC", now).toISOString()).toBe("2026-12-18T09:30:00.000Z");
    expect(instantToLocal(new Date("2026-12-18T06:30:00Z"), "Africa/Nairobi")).toBe("2026-12-18T09:30");
  });
  it("refuses the past, far future and nonsense", () => {
    // 09:00 Nairobi today has already gone (it is 10:00 there), though it is still ahead in UTC.
    expect(() => onceToInstant({ at: "2026-12-17T09:00" }, "Africa/Nairobi", now)).toThrow(/future/);
    expect(() => onceToInstant({ at: "2028-01-01T09:00" }, "UTC", now)).toThrow(/year/);
    expect(() => onceToInstant({ at: "2026-02-30T09:00" }, "UTC", now)).toThrow();
    expect(() => onceToInstant({ at: "tomorrow" }, "UTC", now)).toThrow(/look like/);
    expect(() => specToCron({ kind: "once", at: "2026-12-18T09:30" })).toThrow(/one-off/);
  });
  it("DST: a time skipped by the clock fires when it resumes; a repeated time fires the first time", () => {
    // London 2027-03-28 01:30 does not exist (01:00 -> 02:00): fires at 02:30 BST = 01:30 UTC.
    expect(zonedTimeToInstant("2027-03-28T01:30", "Europe/London").toISOString()).toBe("2027-03-28T01:30:00.000Z");
    // London 2027-10-31 01:30 happens twice: the first (BST, 00:30 UTC).
    expect(zonedTimeToInstant("2027-10-31T01:30", "Europe/London").toISOString()).toBe("2027-10-31T00:30:00.000Z");
  });
  it("is due once, then never again: Finished", () => {
    const runAt = new Date("2026-12-18T06:30:00Z");
    const r = { trigger: "schedule", cron: null, runAt, nightOnly: false, enabled: true, timezone: "Africa/Nairobi" };
    expect(nextRoutineTime(r, now)?.toISOString()).toBe(runAt.toISOString());
    // The worker recomputes right after firing it (just after runAt): nothing left.
    expect(nextRoutineTime(r, new Date("2026-12-18T06:30:20Z"))).toBeNull();
    expect(nextRoutineTime({ ...r, enabled: false }, now)).toBeNull();
    // night-only does not move a one-off
    expect(nextRoutineTime({ ...r, nightOnly: true }, now)?.toISOString()).toBe(runAt.toISOString());
    expect(describeOnce(runAt, "Africa/Nairobi")).toBe("Once, on Friday 18 Dec 2026 at 09:30 (Africa/Nairobi)");
  });
});

describe("bots know the time", () => {
  it("formats the current time in the run's zone", () => {
    const t = new Date("2026-12-17T07:22:00Z");
    expect(describeInstant(t, "Africa/Nairobi")).toBe("Thursday 17 Dec 2026, 10:22 (Africa/Nairobi)");
    expect(describeInstant(t, "Not/AZone")).toBe("Thursday 17 Dec 2026, 07:22 (UTC)");
  });
  it("routine zone, else workspace zone, else UTC", () => {
    expect(runTimeZone("Africa/Nairobi", "Europe/Paris")).toBe("Africa/Nairobi");
    expect(runTimeZone(null, "Europe/Paris")).toBe("Europe/Paris");
    expect(runTimeZone(undefined, "nope")).toBe("UTC");
  });
  it("the system prompt carries it", () => {
    const p = systemPrompt(
      { name: "Kimi", instructions: "Help." },
      { trigger: "schedule", now: "Thursday 17 Dec 2026, 10:22 (Africa/Nairobi)" },
    );
    expect(p).toContain("Current time: Thursday 17 Dec 2026, 10:22 (Africa/Nairobi).");
    expect(systemPrompt({ name: "Kimi", instructions: "Help." })).toMatch(
      /Current time: \w+day \d+ \w+ \d{4}, \d\d:\d\d \(UTC\)/,
    );
  });
});

describe("chat rooms", () => {
  const kimi = { name: "kimi" };
  const two = [kimi, { name: "Deadline Watch" }];
  it("a room with one bot answers every message; with several, only @mentions", () => {
    expect(addressedBots("what can you do", [kimi])).toEqual([kimi]);
    expect(addressedBots("what can you do", two)).toEqual([]);
    expect(addressedBots("@deadline watch any due?", two)).toEqual([two[1]]);
    expect(addressedBots("hello", [])).toEqual([]);
  });
  it("tells the sender how to reach a bot when nobody was mentioned", () => {
    expect(noMentionHint(two)).toBe("No bot was mentioned. Type @ to pick one: @kimi, @Deadline Watch");
    expect(noMentionHint([kimi])).toBeNull();
  });
  it("delete rights: admins any message; members only their own", () => {
    const mine = { authorType: "user", authorId: "u1" };
    expect(canDeleteRoomMessage(mine, { id: "u1", admin: false })).toBe(true);
    expect(canDeleteRoomMessage(mine, { id: "u2", admin: false })).toBe(false);
    expect(canDeleteRoomMessage({ authorType: "bot", authorId: "u1" }, { id: "u1", admin: false })).toBe(false);
    expect(canDeleteRoomMessage({ authorType: "bot", authorId: "b1" }, { id: "u9", admin: true })).toBe(true);
    expect(canDeleteRoomMessage({ authorType: "system", authorId: null }, { id: "u9", admin: true })).toBe(true);
  });
  it("failure and activity lines read as sentences", () => {
    expect(couldNotAnswer("kimi", "Model server\n unreachable")).toBe("kimi couldn't answer: Model server unreachable");
    expect(activityLine("workspace.search_documents")).toBe("Using workspace: search documents…");
    expect(activityLine("routines.create_routine")).toBe("Using routines: create routine…");
  });
});
