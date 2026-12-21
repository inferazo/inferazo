import { describe, expect, it } from "vitest";
import { describeRoutineRequest, ROUTINES_TOOLS, routineFromArgs, routineLineText } from "../src/routines-tool";
import { ALWAYS_APPROVE } from "../src/types";

const now = new Date("2026-12-17T07:00:00Z");

describe("routines a bot asks for", () => {
  it("create_routine always waits for a person; listing is read-only", () => {
    const create = ROUTINES_TOOLS.find((t) => t.name === "routines.create_routine")!;
    expect(ALWAYS_APPROVE).toContain(create.effect);
    expect(ROUTINES_TOOLS.find((t) => t.name === "routines.list_routines")!.effect).toBe("read");
    // No tenant, bot or room argument: those come from the run.
    for (const t of ROUTINES_TOOLS) {
      const props = Object.keys((t.inputSchema as any).properties ?? {});
      expect(props.filter((p) => /tenant|bot|room/i.test(p))).toEqual([]);
    }
  });
  it("deleting a routine from the chat waits for a person, and the chat gets a small system line", () => {
    const del = ROUTINES_TOOLS.find((t) => t.name === "routines.delete_routine")!;
    expect(del.effect).toBe("delete");
    expect(ALWAYS_APPROVE).toContain(del.effect);
    expect(ROUTINES_TOOLS[1]!.name).toBe("routines.create_routine");
    expect(routineLineText("Created", "Morning summary")).toBe("Created routine ⏱ Morning summary");
    expect(routineLineText("Deleted", "Morning summary")).toBe("Deleted routine ⏱ Morning summary");
  });
  it("reads a plain schedule in the office's zone and describes it for the approval card", () => {
    const r = routineFromArgs(
      {
        name: "Morning summary",
        instructions: "Summarise new documents.",
        schedule: { kind: "weekdays", time: "09:00" },
      },
      "Africa/Nairobi",
      now,
    );
    expect(r).toMatchObject({ cron: "0 9 * * 1-5", runAt: null, when: "Weekdays at 09:00 (Africa/Nairobi)" });
    expect(describeRoutineRequest(r, { roomTitle: "general", tz: "Africa/Nairobi" })).toBe(
      'New routine "Morning summary": Weekdays at 09:00 (Africa/Nairobi). Posts in #general. Each time: Summarise new documents.',
    );
    const once = routineFromArgs(
      { name: "Reminder", instructions: "Remind.", schedule: { kind: "once", at: "2026-12-18T09:30" } },
      "Africa/Nairobi",
      now,
    );
    expect(once.runAt?.toISOString()).toBe("2026-12-18T06:30:00.000Z");
    expect(once.cron).toBeNull();
  });
  it("refuses what it can't set up, with a sentence the bot can pass on", () => {
    const base = { name: "x", instructions: "y" };
    expect(() => routineFromArgs({ ...base, schedule: { kind: "daily", time: "25:00" } }, "UTC", now)).toThrow(
      /between/,
    );
    expect(() => routineFromArgs({ ...base, schedule: { kind: "custom", cron: "* * * * *" } }, "UTC", now)).toThrow(
      /plain schedule/,
    );
    expect(() => routineFromArgs({ ...base }, "UTC", now)).toThrow(/when/);
    expect(() => routineFromArgs({ ...base, schedule: { kind: "once", at: "2026-12-01T09:00" } }, "UTC", now)).toThrow(
      /future/,
    );
  });
});
