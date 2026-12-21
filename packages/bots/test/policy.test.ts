import { describe, expect, it } from "vitest";
import { isNight, nextCronTime, nextNightStart, parseCron } from "../src/cron";
import { STUB_TOOLS } from "../src/gateway";
import { decide, effectiveApprovalEffects, visibleTools } from "../src/policy";
import { containerSpec } from "../src/sandbox";
import { BotInputError, mentionedBots, nextRoutineTime, normaliseBot } from "../src/service";

const tool = (n: string) => STUB_TOOLS.find((t) => t.name === n)!;
const policy = {
  scopes: { mail: "read_write" as const, calendar: "read" as const },
  approvalEffects: [],
  sendCapPerDay: 2,
  maxToolCalls: 5,
};
const zero = { toolCallsThisRun: 0, sendsLast24h: 0, sendsPending: 0 };

describe("bot policy", () => {
  it("always requires approval for send, submit, buy and delete", () => {
    expect(effectiveApprovalEffects([])).toEqual(["send", "submit", "buy", "delete"]);
    expect(effectiveApprovalEffects(["write", "bogus"])).toEqual(["send", "submit", "buy", "delete", "write"]);
  });

  it("shows only tools in scope; read scope hides writes", () => {
    expect(visibleTools(policy, STUB_TOOLS).map((t) => t.name)).toEqual([
      "mail.list",
      "mail.read",
      "mail.draft",
      "mail.send",
    ]);
    expect(decide(policy, tool("calendar.add"), zero)).toMatchObject({ kind: "refuse" });
    expect(decide(policy, tool("files.delete"), zero)).toMatchObject({ kind: "refuse" });
    expect(decide(policy, undefined, zero)).toMatchObject({ kind: "refuse" });
  });

  it("runs reads and writes, pauses sends", () => {
    expect(decide(policy, tool("mail.read"), zero)).toEqual({ kind: "run" });
    expect(decide(policy, tool("mail.draft"), zero)).toEqual({ kind: "run" });
    expect(decide(policy, tool("mail.send"), zero)).toEqual({ kind: "approve" });
    expect(decide({ ...policy, approvalEffects: ["write"] }, tool("mail.draft"), zero)).toEqual({ kind: "approve" });
  });

  it("holds the send cap (sent + waiting) and the tool-call limit", () => {
    expect(decide(policy, tool("mail.send"), { ...zero, sendsLast24h: 1, sendsPending: 1 })).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining("send cap"),
    });
    expect(decide({ ...policy, sendCapPerDay: 0 }, tool("mail.send"), zero)).toMatchObject({ kind: "refuse" });
    expect(decide(policy, tool("mail.read"), { ...zero, toolCallsThisRun: 5 })).toMatchObject({ kind: "refuse" });
  });

  it("normalises bot input and rejects bad values", () => {
    const b = normaliseBot({ name: "Deadline Watch", instructions: "Check courts", scopes: { mail: "read" } });
    expect(b.approvalEffects).toEqual(["send", "submit", "buy", "delete"]);
    expect(b.sendCapPerDay).toBe(20);
    expect(() => normaliseBot({ name: "", instructions: "x" })).toThrow(BotInputError);
    expect(() => normaliseBot({ name: "ok", instructions: "x", scopes: { mail: "admin" as any } })).toThrow();
    expect(() => normaliseBot({ name: "ok", instructions: "x", maxMinutes: 999 })).toThrow();
  });
});

describe("mentions", () => {
  const bots = [{ name: "Research" }, { name: "Deadline Watch" }, { name: "Res" }];
  it("finds @names, longest first, whole names only", () => {
    expect(mentionedBots("@Research what's the rule?", bots).map((b) => b.name)).toEqual(["Research"]);
    expect(mentionedBots("@deadline watch and @Res", bots).map((b) => b.name)).toEqual(["Deadline Watch", "Res"]);
    expect(mentionedBots("no mention", bots)).toEqual([]);
  });
});

describe("cron", () => {
  it("weekdays at 07:00 UTC", () => {
    const fri = new Date("2026-12-18T08:00:00Z"); // Friday
    expect(nextCronTime("0 7 * * 1-5", fri).toISOString()).toBe("2026-12-21T07:00:00.000Z");
    expect(nextCronTime("*/15 * * * *", new Date("2026-12-16T10:07:30Z")).toISOString()).toBe(
      "2026-12-16T10:15:00.000Z",
    );
    expect(nextCronTime("0 18 * * 5", fri).toISOString()).toBe("2026-12-18T18:00:00.000Z");
    expect(() => parseCron("0 7 * *")).toThrow();
    expect(() => parseCron("61 7 * * *")).toThrow();
  });

  it("night-only routines wait for 20:00 UTC", () => {
    expect(isNight(new Date("2026-12-16T21:00:00Z"))).toBe(true);
    expect(isNight(new Date("2026-12-16T12:00:00Z"))).toBe(false);
    expect(nextNightStart(new Date("2026-12-16T12:00:00Z")).toISOString()).toBe("2026-12-16T20:00:00.000Z");
    const t = nextRoutineTime(
      { trigger: "schedule", cron: "0 12 * * *", nightOnly: true, enabled: true },
      new Date("2026-12-16T08:00:00Z"),
    );
    expect(t?.toISOString()).toBe("2026-12-16T20:00:00.000Z");
    expect(nextRoutineTime({ trigger: "email.new", cron: null, nightOnly: false, enabled: true })).toBeNull();
  });
});

describe("sandbox container", () => {
  it("is locked: read-only root, no capabilities, no mounts, internal network, caps", () => {
    const s = containerSpec(
      { image: "inferazo/bot-sandbox", network: "inferazo-bots" },
      { runId: "r1", token: "t", brokerUrl: "http://bot-broker:8095", maxMinutes: 5 },
    );
    expect(s.HostConfig).toMatchObject({
      NetworkMode: "inferazo-bots",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Binds: [],
      Mounts: [],
      PidsLimit: 128,
      Memory: 512 * 1024 * 1024,
    });
    expect(s.User).toBe("65534:65534");
    expect(JSON.stringify(s)).not.toContain("docker.sock");
    expect(s.Env).toContain("PI_OFFLINE=1");
  });
});
