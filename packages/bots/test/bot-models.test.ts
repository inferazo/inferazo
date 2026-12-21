import { describe, expect, it } from "vitest";
import { botOptionId, normaliseBot, optionId, parseOptionId } from "../src/web";

describe("a model per bot", () => {
  it("option ids round-trip, with builtin for the mode's own source", () => {
    expect(parseOptionId("builtin::qwen/qwen4-35b-a3b")).toEqual({ sourceId: null, model: "qwen/qwen4-35b-a3b" });
    expect(parseOptionId("src-1::llama::70b")).toEqual({ sourceId: "src-1", model: "llama::70b" });
    for (const bad of ["", "qwen", "::qwen", "src::"]) expect(parseOptionId(bad)).toBeNull();
    expect(botOptionId({ model: "m", modelSourceId: null })).toBe(optionId(null, "m"));
    expect(botOptionId({ model: "m", modelSourceId: "s" })).toBe("s::m");
    // No model: the workspace default (a source alone uses its default model, as before).
    expect(botOptionId({ model: null, modelSourceId: "s" })).toBeNull();
  });

  it("modelOption sets the model and its source; null goes back to the workspace default", () => {
    const base = { name: "Clerk", instructions: "Help." };
    expect(normaliseBot({ ...base, modelOption: "src-9::gemma" })).toMatchObject({
      model: "gemma",
      modelSourceId: "src-9",
    });
    expect(normaliseBot({ ...base, model: "x", modelSourceId: "s", modelOption: null })).toMatchObject({
      model: null,
      modelSourceId: null,
    });
    // Without modelOption the old fields still work (the API before the picker).
    expect(normaliseBot({ ...base, model: "x", modelSourceId: "s" })).toMatchObject({ model: "x", modelSourceId: "s" });
    expect(() => normaliseBot({ ...base, modelOption: "nonsense" })).toThrow(/Model/);
    expect(normaliseBot({ ...base, backupModel: " builtin::b " }).backupModel).toBe("builtin::b");
    expect(normaliseBot(base).backupModel).toBeNull();
  });
});
