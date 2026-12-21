import { describe, expect, it } from "vitest";
import {
  addDays,
  cleanSubject,
  dayOf,
  groupThreads,
  sameInstant,
  senderName,
  threadKey,
  timeOf,
  weekDays,
  weekStart,
} from "../lib/mail-calendar";

const m = (id: string, subject: string, date: string | null, from = "a@x.example", unread = false) => ({
  id,
  subject,
  date,
  from,
  unread,
});

describe("mail threads", () => {
  it("groups by subject without reply and forward prefixes, newest thread first", () => {
    expect(threadKey("RE: Fwd:  Invoice   4471 ")).toBe("invoice 4471");
    expect(threadKey("AW: SV: Re[2]: Hello")).toBe("hello");
    expect(cleanSubject("Re: ")).toBe("(no subject)");
    const t = groupThreads([
      m("1", "Invoice 4471", "2026-12-15T09:00:00Z", '"Ana Reyes" <a.reyes@example.com>', true),
      m("2", "New matter", "Tue, 15 Dec 2026 10:05:00 +0000", "k.lin@example.org"),
      m("3", "Re: Invoice 4471", "2026-12-16T08:00:00Z", "support@firm.example"),
      m("4", "", "2026-12-14T08:00:00Z"),
      m("5", "", null),
    ]);
    expect(t.map((x) => x.subject)).toEqual(["Invoice 4471", "New matter", "(no subject)", "(no subject)"]);
    expect(t[0]).toMatchObject({
      messages: [{ id: "3" }, { id: "1" }],
      latest: "2026-12-16T08:00:00.000Z",
      unread: 1,
      senders: ["support@firm.example", "Ana Reyes"],
    });
    // Messages without a subject are each their own thread; one with no date sorts last.
    expect(t[3]!.latest).toBe("");
  });

  it("reads a sender's name", () => {
    expect(senderName('"Reyes, Ana" <a@x.example>')).toBe("Reyes, Ana");
    expect(senderName("Ana <a@x.example>")).toBe("Ana");
    expect(senderName("a@x.example")).toBe("a@x.example");
  });
});

describe("weeks", () => {
  it("finds the Monday of a week and its seven days", () => {
    expect(weekStart("2026-12-18")).toBe("2026-12-14"); // a Friday
    expect(weekStart("2026-12-14")).toBe("2026-12-14");
    expect(weekStart("2026-12-20")).toBe("2026-12-14"); // Sunday belongs to the week before
    expect(weekStart("nonsense", new Date("2026-12-02T12:00:00Z"))).toBe("2026-11-30");
    expect(weekDays("2026-12-28")).toEqual([
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);
    expect(addDays("2026-12-14", -7)).toBe("2026-12-07");
  });

  it("reads event starts, all-day or timed, and compares instants", () => {
    expect(dayOf("2026-12-18")).toBe("2026-12-18");
    expect(timeOf("2026-12-18")).toBe("");
    expect(dayOf("2026-12-18T23:30:00-02:00")).toBe("2026-12-19");
    expect(timeOf("2026-12-18T14:00:00Z")).toBe("14:00");
    expect(sameInstant("2026-12-18T14:00:00Z", "2026-12-18T17:00:00+03:00")).toBe(true);
    expect(sameInstant("2026-12-18T14:00:00Z", "2026-12-18T14:01:00Z")).toBe(false);
    expect(sameInstant(undefined, undefined)).toBe(false);
  });
});
