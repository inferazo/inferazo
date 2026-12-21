import { describe, expect, it } from "vitest";
import { normaliseBot } from "../src/service";
import { accessAllows, BotSharingError, colleaguesBlock, normaliseSharing, thinkingParams } from "../src/sharing";

describe("bot sharing", () => {
  it("defaults: everyone, a private conversation each, the model's own thinking, no description", () => {
    expect(normaliseSharing({})).toEqual({
      access: { mode: "everyone" },
      conversations: "private",
      thinking: null,
      profile: "",
    });
    const b = normaliseBot({ name: "Rates", instructions: "Answer about rates." });
    expect(b).toMatchObject({ access: { mode: "everyone" }, conversations: "private", thinking: null, profile: "" });
  });

  it("selected people and groups are de-duplicated; everyone drops the lists", () => {
    expect(
      normaliseSharing({ access: { mode: "selected", userIds: ["u1", "u1", "u2"], groupIds: ["g1"] } }).access,
    ).toEqual({ mode: "selected", userIds: ["u1", "u2"], groupIds: ["g1"] });
    expect(normaliseSharing({ access: { mode: "everyone", userIds: ["u1"] } }).access).toEqual({ mode: "everyone" });
  });

  it("refuses bad values in plain words", () => {
    for (const bad of [
      { access: { mode: "nobody" } },
      { access: { mode: "selected", userIds: "u1" } },
      { access: { mode: "selected", userIds: ["has space"] } },
      { conversations: "public" },
      { thinking: "max" },
      { profile: "x".repeat(301) },
    ])
      expect(() => normaliseSharing(bad)).toThrow(BotSharingError);
    expect(() => normaliseBot({ name: "Rates", instructions: "x", thinking: "max" })).toThrow(/Thinking/);
  });

  it("who may use a bot: everyone; or the listed people and groups, and always owners and admins", () => {
    const sel = { mode: "selected" as const, userIds: ["sam"], groupIds: ["finance"] };
    expect(accessAllows({ mode: "everyone" }, { userId: "kim" })).toBe(true);
    expect(accessAllows(null, { userId: "kim" })).toBe(true);
    expect(accessAllows(sel, { userId: "sam", role: "member" })).toBe(true);
    expect(accessAllows(sel, { userId: "kim", role: "member" })).toBe(false);
    expect(accessAllows(sel, { userId: "kim", role: "member", groupIds: ["finance"] })).toBe(true);
    expect(accessAllows(sel, { userId: "kim", role: "member", groupIds: ["sales"] })).toBe(false);
    expect(accessAllows(sel, { userId: "ann", role: "owner" })).toBe(true);
    expect(accessAllows(sel, { userId: "abe", role: "admin" })).toBe(true);
    expect(accessAllows({ mode: "selected" }, { userId: "kim", role: null })).toBe(false);
  });

  it("thinking level in each provider's words; unset sends nothing", () => {
    expect(thinkingParams(null, "openrouter")).toEqual({});
    expect(thinkingParams("weird", "unknown")).toEqual({});
    expect(thinkingParams("off", "openrouter")).toEqual({ reasoning: { effort: "none", exclude: true } });
    expect(thinkingParams("low", "openrouter")).toEqual({ reasoning: { effort: "low" } });
    expect(thinkingParams("high", "openrouter")).toEqual({ reasoning: { effort: "high" } });
    expect(thinkingParams("off", "vllm")).toEqual({ chat_template_kwargs: { enable_thinking: false } });
    expect(thinkingParams("off", "ollama")).toEqual({
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "none",
    });
    expect(thinkingParams("high", "llamacpp")).toEqual({ chat_template_kwargs: { enable_thinking: true } });
    expect(thinkingParams("low", "ollama")).toEqual({
      chat_template_kwargs: { enable_thinking: true },
      reasoning_effort: "low",
    });
  });

  it("how other bots see it: one line per other bot, nothing when alone", () => {
    expect(colleaguesBlock([])).toBe("");
    const block = colleaguesBlock([{ name: "Invoices", profile: "Handles supplier invoices." }, { name: "Rota" }]);
    expect(block).toContain("- @Invoices: Handles supplier invoices.");
    expect(block).toContain("- @Rota");
    expect(block).toContain("suggest the person asks @name");
  });
});
