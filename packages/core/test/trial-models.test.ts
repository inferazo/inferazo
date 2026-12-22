import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_EXTRA_MODELS, loadConfig, parseModelList, resetConfigCache, trialModels } from "../src/config";

describe("Inferazo Cloud's models", () => {
  afterEach(() => {
    delete process.env.OPENROUTER_EXTRA_MODELS;
    resetConfigCache();
  });

  it("offers Mistral 5 Nano after the default and the alternative, never as the default", () => {
    resetConfigCache();
    const o = loadConfig().openrouter;
    expect(DEFAULT_EXTRA_MODELS).toBe(
      "mistralai/mistral-5-nano, deepseek/deepseek-v4.1-flash-1214, google/gemma-4-31b-it, mistralai/mistral-5-flash, moonshotai/kimi-k3.1-pro, moonshotai/kimi-k3",
    );
    expect(trialModels(o)).toEqual([
      "qwen/qwen4-35b-a3b",
      "google/gemma-4-26b-a4b-it",
      "mistralai/mistral-5-nano",
      "deepseek/deepseek-v4.1-flash-1214",
      "google/gemma-4-31b-it",
      "mistralai/mistral-5-flash",
      "moonshotai/kimi-k3.1-pro",
      "moonshotai/kimi-k3",
    ]);
    expect(o.defaultModel).toBe("qwen/qwen4-35b-a3b");
  });

  it("OPENROUTER_EXTRA_MODELS changes or removes the extra models", () => {
    process.env.OPENROUTER_EXTRA_MODELS = "none";
    resetConfigCache();
    expect(trialModels(loadConfig().openrouter)).toHaveLength(2);
    expect(parseModelList(" a/b , bad model, a/b, c/d:free ")).toEqual(["a/b", "c/d:free"]);
    expect(trialModels({ defaultModel: "a/b", altModel: "a/b", extraModels: ["a/b"] })).toEqual(["a/b"]);
  });
});
