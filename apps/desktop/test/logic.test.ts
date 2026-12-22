import { describe, expect, it } from "vitest";
import { type Card, cardLines, connectText, headersProblem, route, secondsLeft } from "../ui/src/logic";

const card = (over: Partial<Card["request"]> = {}): Card => ({
  request: {
    id: "r1",
    kind: "run",
    bot: "Ada",
    person: "Ana",
    reason: "check the disk",
    command: "df -h",
    cwd: null,
    expiresAt: 0,
    ...over,
  },
  server: "Team (https://team.example.com)",
  server_id: "s1",
  shown_at: 0,
  deadline: 120_000,
  title: "Ada wants to run a command on this computer",
});

describe("desktop app pages", () => {
  it("routes the hash to a view", () => {
    expect(route("")).toEqual({ view: "choose" });
    expect(route("#settings")).toEqual({ view: "settings" });
    expect(route("#local")).toEqual({ view: "local" });
    expect(route("#link=izp1.abc%2D")).toEqual({ view: "link", code: "izp1.abc-" });
    expect(route("#anything")).toEqual({ view: "choose" });
    expect(route("#opening=This+computer")).toEqual({ view: "opening", code: "This computer" });
    expect(route("#opening=app.inferazo.com")).toEqual({ view: "opening", code: "app.inferazo.com" });
  });

  it("shows the exact command, its folder, the bot's reason and the server on the card", () => {
    const l = cardLines(card());
    expect(l[0]).toEqual({ label: "Command", value: "df -h", code: true });
    expect(l[1]).toEqual({ label: "In folder", value: "your home folder", code: false });
    expect(l.map((x) => x.label)).toEqual(["Command", "In folder", "Why", "Asked for", "Server"]);
    const f = cardLines(card({ kind: "open_file", command: null, reason: "" }));
    expect(f[0]!.value).toContain("You choose one file");
    expect(f.some((x) => x.label === "Why")).toBe(false);
    expect(cardLines(card({ cwd: "/tmp" }))[1]).toEqual({ label: "In folder", value: "/tmp", code: true });
  });

  it("counts down and never below zero", () => {
    expect(secondsLeft(card(), 0)).toBe(120);
    expect(secondsLeft(card(), 119_100)).toBe(1);
    expect(secondsLeft(card(), 500_000)).toBe(0);
  });

  it("checks headers while typing", () => {
    expect(headersProblem("CF-Access-Client-Id: a\n\n# x\nX-B: c")).toBeNull();
    expect(headersProblem("nope")).toContain("Line 1");
    expect(headersProblem("Bad Name: x")).toContain("letters");
    expect(headersProblem("X-A:")).toContain("value");
  });

  it("words Connect's state", () => {
    expect(connectText({ state: "online", routed: 1, message: "" }, true)).toContain("1 connection");
    expect(connectText({ state: "off", routed: 0, message: "" }, false)).toContain("not included");
    expect(connectText({ state: "removed", routed: 0, message: "" }, true)).toContain("removed");
  });
});
