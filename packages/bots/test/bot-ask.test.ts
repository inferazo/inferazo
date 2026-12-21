import { describe, expect, it } from "vitest";
import { colleaguesBlock } from "../src/sharing";
import { ASK_TOOL, asksPerHour, checkAsk, MAX_ASKS_PER_RUN, MAX_DEPTH, MAX_HANDOFFS_PER_REQUEST } from "../src/team";

/** bots.ask's rules without a database (team.ts checkAsk); the database half is in tests/integration/bot-ask.test.ts. */
const helper = { id: "b-helper", name: "Computer helper" };
const kimi = { id: "b-kimi", name: "kimi" };
const secret = { id: "b-secret", name: "Payroll" };
const off = { id: "b-off", name: "Old bot" };
const base = {
  asker: kimi,
  want: "Computer helper",
  request: "Open en.wikipedia.org and tell me today's featured article.",
  usable: [helper],
  all: [
    { ...kimi, enabled: true },
    { ...helper, enabled: true },
    { ...secret, enabled: true },
    { ...off, enabled: false },
  ],
  chainBotIds: new Set([kimi.id]),
  depth: 0,
  asksThisRun: 0,
  handoffsThisRequest: 0,
  handoffsLastHour: 0,
  perHour: 60,
};
const refusal = (c: ReturnType<typeof checkAsk>) => ("refusal" in c ? c.refusal.content : null);

describe("bots.ask: who may be asked", () => {
  it("finds the bot by name, @name or id, any case", () => {
    for (const want of ["Computer helper", "@computer helper", " @Computer Helper ", "b-helper"])
      expect(checkAsk({ ...base, want })).toEqual({ target: helper });
  });
  it("never asks itself", () => {
    expect(refusal(checkAsk({ ...base, want: "@kimi" }))).toMatch(/That is you/);
  });
  it("refuses a bot the person may not use, and says so (Sharing)", () => {
    const c = checkAsk({ ...base, want: "Payroll" });
    expect("refusal" in c && c.refusal.status).toBe("refused");
    expect(refusal(c)).toMatch(/may not use Payroll/);
  });
  it("refuses a switched-off bot", () => {
    expect(refusal(checkAsk({ ...base, want: "Old bot" }))).toMatch(/switched off/);
  });
  it("another workspace's bot is unknown here: only this workspace's bots are listed", () => {
    // askableBots and the bots list are read under the run's tenant (RLS); a foreign id matches nothing.
    const c = checkAsk({ ...base, want: "b-from-another-workspace" });
    expect("refusal" in c && c.refusal.status).toBe("error");
    expect(refusal(c)).toMatch(/No bot called .* Bots you can ask: Computer helper/);
  });
  it("needs a name and a request, at most 4,000 characters", () => {
    expect(refusal(checkAsk({ ...base, request: "" }))).toMatch(/your request/);
    expect(refusal(checkAsk({ ...base, request: "x".repeat(4001) }))).toMatch(/4,000/);
  });
});

describe("bots.ask: loops, depth and caps", () => {
  it("never asks back a bot that is already part of the request (A -> B -> A)", () => {
    // Computer helper was asked by kimi; now Computer helper's run tries to ask kimi.
    const c = checkAsk({
      ...base,
      asker: helper,
      want: "kimi",
      usable: [kimi],
      chainBotIds: new Set([helper.id, kimi.id]),
      depth: 1,
    });
    expect(refusal(c)).toMatch(/already part of this request/);
  });
  it(`goes at most ${MAX_DEPTH} levels deep`, () => {
    expect("target" in checkAsk({ ...base, depth: MAX_DEPTH - 1 })).toBe(true);
    expect(refusal(checkAsk({ ...base, depth: MAX_DEPTH }))).toMatch(/at most 2 times/);
  });
  it(`asks at most ${MAX_ASKS_PER_RUN} times per turn and ${MAX_HANDOFFS_PER_REQUEST} per request`, () => {
    expect(refusal(checkAsk({ ...base, asksThisRun: MAX_ASKS_PER_RUN }))).toMatch(/for this message/);
    expect(refusal(checkAsk({ ...base, handoffsThisRequest: MAX_HANDOFFS_PER_REQUEST }))).toMatch(/already went/);
  });
  it("stops at the workspace's hourly limit", () => {
    expect(refusal(checkAsk({ ...base, handoffsLastHour: 60 }))).toMatch(/60 times in the last hour/);
    expect("target" in checkAsk({ ...base, handoffsLastHour: 59 })).toBe(true);
  });
  it("the hourly limit: 60 in the trial, 600 on your own server, BOT_ASKS_PER_HOUR overrides", () => {
    expect(asksPerHour("saas", {})).toBe(60);
    expect(asksPerHour("onprem", {})).toBe(600);
    expect(asksPerHour("saas", { BOT_ASKS_PER_HOUR: "5" })).toBe(5);
    expect(asksPerHour("saas", { BOT_ASKS_PER_HOUR: "0" })).toBe(0);
    expect(asksPerHour("saas", { BOT_ASKS_PER_HOUR: "lots" })).toBe(60);
  });
});

describe("bots.ask: what the bot reads", () => {
  it("is a read tool that says approvals still go to the person", () => {
    expect(ASK_TOOL.name).toBe("bots.ask");
    expect(ASK_TOOL.effect).toBe("read");
    expect(ASK_TOOL.description).toMatch(/still waits for the person/);
    expect(ASK_TOOL.description).toMatch(/instead of telling the person to ask it/);
  });
  it("tells it to ask the better bot itself, never that it can't message bots", () => {
    const can = colleaguesBlock([{ name: "Computer helper", profile: "Uses its own computer." }], true);
    expect(can).toMatch(/ask it yourself with bots.ask/);
    expect(can).toMatch(/never say you can't message other bots/);
    expect(can).not.toMatch(/suggest the person asks/);
    const cannot = colleaguesBlock([{ name: "Computer helper" }], false);
    expect(cannot).toMatch(/suggest the person asks @name/);
  });
});
