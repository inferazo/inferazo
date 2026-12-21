import { describe, expect, it } from "vitest";
import { isNight, nextCronTime, nextNightStart } from "../src/cron";
import { cronToSpec, describeSchedule, type ScheduleSpec, specToCron } from "../src/schedule";
import { nextRoutineTime } from "../src/service";

describe("plain-language schedules", () => {
  const cases: [ScheduleSpec, string, string][] = [
    [{ kind: "weekdays", time: "10:00" }, "0 10 * * 1-5", "Weekdays at 10:00 (Africa/Nairobi)"],
    [{ kind: "daily", time: "07:30" }, "30 7 * * *", "Every day at 07:30 (Africa/Nairobi)"],
    [{ kind: "weekly", days: [4, 1], time: "08:05" }, "5 8 * * 1,4", "Mondays and Thursdays at 08:05 (Africa/Nairobi)"],
    [{ kind: "monthly", day: 1, time: "06:00" }, "0 6 1 * *", "On the 1st of each month at 06:00 (Africa/Nairobi)"],
    [{ kind: "every", minutes: 15 }, "*/15 * * * *", "Every 15 minutes"],
    [{ kind: "every", minutes: 60 }, "0 * * * *", "Every hour"],
  ];
  it.each(cases)("%j <-> %s", (spec, cron, words) => {
    expect(specToCron(spec)).toBe(cron);
    const back = cronToSpec(cron);
    expect(specToCron(back)).toBe(cron);
    expect(describeSchedule(cron, "Africa/Nairobi")).toBe(words);
  });
  it("keeps odd crons as custom and refuses bad input", () => {
    expect(cronToSpec("0 9-17/2 * * *")).toEqual({ kind: "custom", cron: "0 9-17/2 * * *" });
    expect(describeSchedule("0 9-17/2 * * *", "UTC")).toBe('Custom schedule "0 9-17/2 * * *" (UTC)');
    expect(() => specToCron({ kind: "daily", time: "25:00" })).toThrow(/between/);
    expect(() => specToCron({ kind: "weekly", days: [], time: "09:00" })).toThrow(/day/);
    expect(() => specToCron({ kind: "custom", cron: "nope" })).toThrow();
  });
});

describe("schedules run in their own time zone", () => {
  it("weekdays 10:00 in Nairobi fires at 07:00 UTC", () => {
    // Friday 2026-12-18 08:00 UTC = 11:00 Nairobi: today's 10:00 has passed, so Monday 21st 07:00 UTC.
    expect(nextCronTime("0 10 * * 1-5", new Date("2026-12-18T08:00:00Z"), "Africa/Nairobi").toISOString()).toBe(
      "2026-12-21T07:00:00.000Z",
    );
    expect(nextCronTime("0 10 * * 1-5", new Date("2026-12-18T06:00:00Z"), "Africa/Nairobi").toISOString()).toBe(
      "2026-12-18T07:00:00.000Z",
    );
  });
  it("half-hour zones and DST", () => {
    // Kolkata is UTC+5:30.
    expect(nextCronTime("0 9 * * *", new Date("2026-12-16T00:00:00Z"), "Asia/Kolkata").toISOString()).toBe(
      "2026-12-16T03:30:00.000Z",
    );
    // New York: 09:00 is 14:00 UTC in winter, 13:00 UTC in summer; across the March change.
    expect(nextCronTime("0 9 * * *", new Date("2027-03-13T15:00:00Z"), "America/New_York").toISOString()).toBe(
      "2027-03-14T13:00:00.000Z",
    );
    // London midnight on the October change day still fires.
    expect(nextCronTime("15 0 * * *", new Date("2027-10-30T12:00:00Z"), "Europe/London").toISOString()).toBe(
      "2027-10-30T23:15:00.000Z",
    );
  });
  it("UTC stays the default, and the night queue reads the routine's clock", () => {
    expect(nextCronTime("0 7 * * 1-5", new Date("2026-12-18T08:00:00Z")).toISOString()).toBe(
      "2026-12-21T07:00:00.000Z",
    );
    expect(isNight(new Date("2026-12-16T18:00:00Z"), "Africa/Nairobi")).toBe(true); // 21:00 local
    expect(nextNightStart(new Date("2026-12-16T09:00:00Z"), "Africa/Nairobi").toISOString()).toBe(
      "2026-12-16T17:00:00.000Z",
    );
    const t = nextRoutineTime(
      { trigger: "schedule", cron: "0 12 * * *", nightOnly: true, enabled: true, timezone: "Africa/Nairobi" },
      new Date("2026-12-16T05:00:00Z"),
    );
    expect(t?.toISOString()).toBe("2026-12-16T17:00:00.000Z");
  });
  it("a yearly cron is found quickly", () => {
    const t0 = Date.now();
    expect(nextCronTime("0 0 28 2 *", new Date("2026-03-01T00:00:00Z"), "Pacific/Auckland").getUTCFullYear()).toBe(
      2027,
    );
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
