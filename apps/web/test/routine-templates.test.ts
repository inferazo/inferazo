import { specToCron } from "@inferazo/bots/schedule";
import { TRIGGER_KINDS } from "@inferazo/bots/web";
import { describe, expect, it } from "vitest";
import { calendarDays } from "../app/(app)/ask/bots/routines/calendar";
import { templateWhen } from "../app/(app)/ask/bots/routines/gallery";
import { PACKS } from "../lib/packs";
import { classifyError, routineProblem, runStatusLabel } from "../lib/routine-status";
import { allTemplates, availability, CORE_TEMPLATES, routineMode, templateById } from "../lib/routine-templates";
import { diffRoutine, parseProposal } from "../lib/server/routine-chat";
import { upcomingRuns } from "../lib/server/routines";

const env = { kinds: ["gmail", "google_calendar", "google_drive"], packs: [] as string[], createReady: false };

describe("routine template gallery", () => {
  it("has about twenty templates with unique ids, valid schedules and triggers, and the asked-for ones", () => {
    const all = allTemplates();
    expect(all.length).toBeGreaterThanOrEqual(20);
    expect(new Set(all.map((t) => t.id)).size).toBe(all.length);
    for (const t of all) {
      expect((TRIGGER_KINDS as readonly string[]).includes(t.trigger)).toBe(true);
      if (t.trigger === "schedule") expect(() => specToCron(t.schedule!)).not.toThrow();
      else expect(t.schedule).toBeUndefined();
      expect(t.summary.length).toBeGreaterThan(20);
      expect(t.bot.instructions).toMatch(/Never send/);
      expect(["reads only", "reads and drafts only"]).toContain(t.mode);
      expect(t.needs.length).toBeGreaterThan(0);
    }
    for (const id of [
      "morning-briefing",
      "inbox-triage",
      "weekly-report-docs",
      "topic-watch",
      "competitor-watch",
      "meeting-prep",
      "invoice-follow-up",
      "patient-reminder-drafts",
      "matter-deadline-check",
      "social-carousel",
    ])
      expect(templateById(id), id).toBeDefined();
  });

  it("takes pack templates from the pack catalog, tagged with their pack", () => {
    const fromPacks = allTemplates().filter((t) => t.pack);
    expect(fromPacks.length).toBe(PACKS.reduce((n, p) => n + (p.routines?.length ?? 0), 0));
    expect(templateById("patient-reminder-drafts")?.pack).toBe("clinic");
    expect(templateById("matter-deadline-check")?.pack).toBe("law");
    expect(CORE_TEMPLATES.every((t) => !t.pack)).toBe(true);
  });

  it("says why a template cannot be used: pack off, Create missing, trigger's connector missing", () => {
    expect(availability(templateById("patient-reminder-drafts")!, { ...env, packName: () => "Clinic" })).toMatchObject({
      ok: false,
      reason: "Switch on the Clinic pack first",
    });
    expect(availability(templateById("patient-reminder-drafts")!, { ...env, packs: ["clinic"] }).ok).toBe(true);
    expect(availability(templateById("social-carousel")!, env).reason).toMatch(/Create/);
    expect(availability(templateById("social-carousel")!, { ...env, createReady: true }).ok).toBe(true);
    const noMail = availability(templateById("inbox-triage")!, { ...env, kinds: [] });
    expect(noMail).toMatchObject({ ok: false, missing: ["mail"] });
    // A missing calendar for the morning briefing only makes it poorer: usable, shown as not connected.
    const brief = availability(templateById("morning-briefing")!, { ...env, kinds: ["imap"] });
    expect(brief).toMatchObject({ ok: true, met: ["mail"], missing: ["calendar"] });
  });

  it("describes when a template runs", () => {
    expect(templateWhen(templateById("morning-briefing")!)).toMatch(/^Weekdays at 07:30/);
    expect(templateWhen(templateById("inbox-triage")!)).toBe("When a new email arrives");
    expect(templateWhen(templateById("competitor-watch")!)).toBe("When the page changes (checked every 12 h)");
  });

  it("tags a routine with what its bot may do", () => {
    expect(
      routineMode(
        { scopes: { workspace: "read", routines: "read_write", docs: "read_write", tasks: "read_write" } },
        { deliver: "room" },
      ),
    ).toBe("reads only");
    expect(routineMode({ scopes: { workspace: "read", mail: "read_write" } }, { deliver: "room" })).toBe(
      "reads and drafts only",
    );
    expect(routineMode({ scopes: {} }, { deliver: "email_draft" })).toBe("reads and drafts only");
  });
});

describe("inline failure reasons", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 17, 9, m));
  it("classifies budget, connector, model, person and time-limit problems", () => {
    expect(classifyError("Spend cap reached: $2.0000 of $2.00 used").kind).toBe("budget");
    expect(classifyError("gmail: token expired, reconnect the account").kind).toBe("connector");
    expect(classifyError("Model server returned 502: bad gateway").kind).toBe("model");
    expect(classifyError("Stopped: time limit reached").kind).toBe("time");
    expect(classifyError("Sandbox exited with code 1").kind).toBe("error");
    expect(routineProblem({ status: "waiting_approval", error: null, createdAt: at(0) }, null)?.kind).toBe("person");
    expect(routineProblem({ status: "paused_budget", error: "Bot daily limit", createdAt: at(0) }, null)).toEqual({
      kind: "budget",
      text: "Bot daily limit",
    });
    expect(routineProblem({ status: "done", error: null, createdAt: at(0) }, null)).toBeNull();
    expect(runStatusLabel("paused_budget")).toBe("paused: budget");
  });
  it("shows a later skipped start over an older good run, and not an older skip", () => {
    const ok = { status: "done", error: null, createdAt: at(5) };
    expect(routineProblem(ok, { status: "budget", summary: "Skipped: out of budget", createdAt: at(10) })?.kind).toBe(
      "budget",
    );
    expect(routineProblem(ok, { status: "budget", summary: "old", createdAt: at(1) })).toBeNull();
    expect(routineProblem(null, { status: "paused", summary: "All paused", createdAt: at(1) })?.kind).toBe("paused");
  });
});

describe("calendar", () => {
  it("lists a weekday routine's runs in a week, in its zone, and caps very frequent ones", () => {
    const r = { trigger: "schedule", cron: "30 7 * * 1-5", nightOnly: false, timezone: "Africa/Nairobi" };
    const from = new Date("2026-12-14T00:00:00Z"); // a Monday
    const { times, more } = upcomingRuns(r, from, new Date("2026-12-21T00:00:00Z"));
    expect(more).toBe(false);
    expect(times.map((t) => t.toISOString())).toEqual([
      "2026-12-14T04:30:00.000Z",
      "2026-12-15T04:30:00.000Z",
      "2026-12-16T04:30:00.000Z",
      "2026-12-17T04:30:00.000Z",
      "2026-12-18T04:30:00.000Z",
    ]);
    const often = upcomingRuns({ ...r, cron: "*/5 * * * *" }, from, new Date("2026-12-21T00:00:00Z"), 50);
    expect(often).toMatchObject({ more: true });
    expect(often.times).toHaveLength(50);
    expect(upcomingRuns({ ...r, trigger: "email.new", cron: null }, from, new Date()).times).toEqual([]);
  });
  it("lays out whole weeks, Monday first", () => {
    const w = calendarDays("week", new Date(2026, 11, 17));
    expect(w.days).toHaveLength(7);
    expect(w.days[0]!.getDay()).toBe(1);
    const m = calendarDays("month", new Date(2026, 11, 17));
    expect(m.days.length % 7).toBe(0);
    expect(m.days[0]!.getDay()).toBe(1);
    expect(m.inMonth(new Date(2026, 11, 1))).toBe(true);
    expect(m.inMonth(m.days[0]!)).toBe(false); // 30 Nov 2026
  });
});

describe("ask for changes", () => {
  it("reads the bot's JSON proposal, keeps only fields it may change, and copes with prose", () => {
    expect(
      parseProposal(
        'Sure.\n```json\n{"reply":"Moved to 08:00.","changes":{"schedule":{"kind":"weekdays","time":"08:00"},"botId":"x"}}\n```',
      ),
    ).toEqual({ reply: "Moved to 08:00.", changes: { schedule: { kind: "weekdays", time: "08:00" } } });
    expect(parseProposal('{"reply":"It runs at 07:30."}')).toEqual({ reply: "It runs at 07:30.", changes: null });
    expect(parseProposal("no json here").changes).toBeNull();
  });
  it("shows the change as before and after, in words", () => {
    const base = {
      name: "Morning briefing",
      instructions: "Write my briefing.",
      deliver: "room",
      trigger: "schedule",
      cron: "30 7 * * 1-5",
      timezone: "UTC",
      nightOnly: false,
    };
    const d = diffRoutine(base, { ...base, cron: "0 8 * * 1-5", instructions: "Write my briefing. Overdue first." });
    expect(d).toEqual([
      { field: "schedule", label: "When", before: "Weekdays at 07:30 (UTC)", after: "Weekdays at 08:00 (UTC)" },
      {
        field: "instructions",
        label: "Instructions",
        before: "Write my briefing.",
        after: "Write my briefing. Overdue first.",
      },
    ]);
    expect(diffRoutine(base, base)).toEqual([]);
  });
});
