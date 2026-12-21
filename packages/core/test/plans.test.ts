import { describe, expect, it } from "vitest";
import {
  accessOf,
  aiUsedUpMessage,
  allowance,
  computerMinutes,
  hoursUsedUpMessage,
  limitsFor,
  MAX_PLAN_DESKTOPS,
  meterPeriod,
  PLANS,
  planCardLines,
  planOf,
  priceOf,
} from "../src/plans";

const D = (s: string) => new Date(s);
const now = D("2026-12-18T12:00:00Z");

describe("plans as code", () => {
  it("no plan sells more desktops at once than the desk host and docker proxy allow a workspace", () => {
    const most = Math.max(...Object.values(PLANS).map((p) => p.limits.concurrentDesktops));
    expect(most).toBe(MAX_PLAN_DESKTOPS);
  });

  it("yearly price is two months free, Team grows per seat", () => {
    for (const p of ["personal", "pro", "team"] as const) expect(PLANS[p].yearlyUsd).toBe(PLANS[p].monthlyUsd * 10);
    expect(priceOf("personal", "month")).toBe(12);
    expect(priceOf("personal", "year")).toBe(120);
    expect(priceOf("team", "month", 3)).toBe(89);
    expect(priceOf("team", "month", 5)).toBe(89 + 2 * 15);
    expect(priceOf("team", "year", 5)).toBe((89 + 30) * 10);
  });

  it("limits: Team adds allowances per extra seat; other plans ignore seats", () => {
    expect(limitsFor("team", 3).computerHoursPerMonth).toBe(250);
    expect(limitsFor("team", 5).computerHoursPerMonth).toBe(250 + 60);
    expect(limitsFor("team", 5).aiUsdPerMonth).toBe(54 + 20);
    expect(limitsFor("pro", 9)).toEqual(PLANS.pro.limits);
  });

  it("the trial blocks what paid plans include", () => {
    expect(PLANS.trial.limits.vault).toBe(false);
    for (const p of ["personal", "pro", "team"] as const) {
      expect(PLANS[p].limits.vault).toBe(true);
      expect(PLANS[p].limits.botEmail).toBe(true);
      expect(PLANS[p].limits.sendsPerDay).toBeGreaterThan(PLANS.trial.limits.sendsPerDay);
    }
  });

  it("plan resolution: onprem stays onprem, old 'paid' rows are personal, junk is the trial", () => {
    expect(planOf("onprem")).toBe("onprem");
    expect(planOf("paid")).toBe("personal");
    expect(planOf("pro")).toBe("pro");
    expect(planOf("gold")).toBe("trial");
  });
});

describe("access", () => {
  it("an install is always full", () => {
    expect(accessOf({ plan: "onprem" }, now)).toMatchObject({ level: "full", status: "onprem" });
  });

  it("trial: full until it ends, then read-only", () => {
    expect(accessOf({ plan: "trial", trialEndsAt: D("2026-12-20T00:00:00Z") }, now).level).toBe("full");
    const a = accessOf({ plan: "trial", trialEndsAt: D("2026-12-17T00:00:00Z") }, now);
    expect(a).toMatchObject({ level: "read_only", code: "trial_ended" });
    expect(a.reason).toMatch(/export/);
  });

  it("past_due: 7 days of grace from the first failure, then read-only", () => {
    const s = { plan: "pro", planStatus: "past_due", pastDueSince: D("2026-12-12T13:00:00Z") };
    expect(accessOf(s, now).level).toBe("full");
    expect(accessOf({ ...s, pastDueSince: D("2026-12-11T11:00:00Z") }, now)).toMatchObject({
      level: "read_only",
      code: "payment_failed",
    });
  });

  it("canceled: full to the period end, read-only after; expired is read-only", () => {
    const s = { plan: "personal", planStatus: "canceled", periodEnd: D("2026-12-31T00:00:00Z") };
    expect(accessOf(s, now).level).toBe("full");
    expect(accessOf({ ...s, periodEnd: D("2026-12-01T00:00:00Z") }, now)).toMatchObject({
      level: "read_only",
      code: "plan_ended",
    });
    expect(accessOf({ plan: "team", planStatus: "expired" }, now).level).toBe("read_only");
  });
});

describe("metering math", () => {
  it("the billing month is the subscription period, else the calendar month", () => {
    const p = meterPeriod(
      { plan: "pro", periodStart: D("2026-12-05T00:00:00Z"), periodEnd: D("2027-01-05T00:00:00Z") },
      now,
    );
    expect(p.start.toISOString()).toBe("2026-12-05T00:00:00.000Z");
    const t = meterPeriod({ plan: "trial" }, now);
    expect([t.start.toISOString(), t.end.toISOString()]).toEqual([
      "2026-12-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
    ]);
  });

  it("computer minutes: sessions clipped to the period, a running one counts to now", () => {
    const from = D("2026-12-01T00:00:00Z");
    const to = D("2027-01-01T00:00:00Z");
    const m = computerMinutes(
      [
        { startedAt: D("2026-11-30T23:50:00Z"), finishedAt: D("2026-12-01T00:10:00Z") }, // 10 in the period
        { startedAt: D("2026-12-10T10:00:00Z"), finishedAt: D("2026-12-10T10:30:00Z") }, // 30
        { startedAt: D("2026-12-18T11:45:00Z"), finishedAt: null }, // 15, still running
      ],
      from,
      to,
      now,
    );
    expect(m).toBe(55);
  });

  it("allowance: included + top-ups, exhausted at or past the total", () => {
    expect(allowance(30, 20, 49.5)).toMatchObject({ left: 0.5, exhausted: false });
    expect(allowance(30, 0, 30).exhausted).toBe(true);
  });

  it("used-up messages carry the upgrade link", () => {
    expect(aiUsedUpMessage("trial", 2, "https://app.example/")).toContain("https://app.example/settings/billing");
    expect(aiUsedUpMessage("pro", 30, "https://app.example")).toMatch(/top-up or upgrade/);
    expect(hoursUsedUpMessage("pro", 120, "https://app.example")).toMatch(/120 computer-hours.*settings\/billing/);
  });
});

describe("plan cards", () => {
  it("no plan card shows the same line twice", () => {
    for (const p of Object.values(PLANS)) {
      const lines = planCardLines(p).map((l) => l.toLowerCase());
      expect(new Set(lines).size, p.id).toBe(lines.length);
      // and the data itself does not repeat a limit line
      const fromLimits = planCardLines({ ...p, highlights: [] }).map((l) => l.toLowerCase());
      for (const h of p.highlights) expect(fromLimits, `${p.id}: ${h}`).not.toContain(h.toLowerCase());
    }
  });
  it("keeps the limit lines first", () => {
    expect(planCardLines(PLANS.pro).slice(0, 3)).toEqual([
      "120 computer-hours a month",
      "$24 of AI usage a month",
      "2 desktops at once",
    ]);
  });
});

describe("no free trial (TRIAL_DAYS=0, the hosted service since 20 Dec 2026)", () => {
  it("a new workspace is read-only until a plan is chosen, and says a subscription is needed", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    const a = accessOf({ plan: "trial", trialEndsAt: now }, new Date(now.getTime() + 1));
    expect(a.level).toBe("read_only");
    expect(a.code).toBe("trial_ended");
    expect(a.reason).toMatch(/needs a subscription/);
  });
  it("a paid plan has full access", () => {
    expect(accessOf({ plan: "personal", planStatus: "active" }).level).toBe("full");
  });
  it("a paid plan keeps full access after its old trial date (the bot broker relies on this)", () => {
    const past = new Date(Date.now() - 86_400_000);
    expect(accessOf({ plan: "team", planStatus: "active", trialEndsAt: past }).level).toBe("full");
    expect(accessOf({ plan: "trial", trialEndsAt: past }).level).toBe("read_only");
  });
});
