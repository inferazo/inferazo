import { resetConfigCache } from "@inferazo/core";
import { afterEach, describe, expect, it } from "vitest";
import { assertRunsHere, runsHere } from "../lib/server/features";
import { editingSupported, parseService } from "../lib/server/media-services";

/** Inferazo Cloud's demo state for Images & video and Voice, and the admin's service settings. */
const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  resetConfigCache();
});
function mode(m: "saas" | "onprem", extra: Record<string, string> = {}) {
  process.env.INFERAZO_MODE = m;
  process.env.APP_SECRET = "unit-secret-unit-secret-unit-secret";
  Object.assign(process.env, extra);
  resetConfigCache();
}

describe("saas demo state", () => {
  it("media and voice do not run on Inferazo Cloud by default", () => {
    mode("saas");
    expect(runsHere("media")).toBe(false);
    expect(runsHere("voice")).toBe(false);
    try {
      assertRunsHere("media");
      expect.unreachable();
    } catch (e) {
      expect((e as { status: number; code: string }).status).toBe(403);
      expect((e as { code: string }).code).toBe("runs_on_your_server");
    }
  });
  it("the operator can switch them on", () => {
    mode("saas", { MEDIA_IN_SAAS: "1" });
    expect(runsHere("media")).toBe(true);
    expect(runsHere("voice")).toBe(false);
  });
  it("on-prem they always run", () => {
    mode("onprem");
    expect(runsHere("media")).toBe(true);
    expect(runsHere("voice")).toBe(true);
  });
});

describe("service settings", () => {
  it("accepts office-network addresses and the right kinds", () => {
    const r = parseService("images", { kind: "comfyui", url: "http://192.168.10.52:8188/", apiKey: "k" });
    expect(r.cfg).toEqual({ kind: "comfyui", url: "http://192.168.10.52:8188" });
    expect(r.key).toBe("k");
    expect(
      parseService("speech", { kind: "openai-speech", url: "http://box:8880/v1", cloning: true }).cfg?.cloning,
    ).toBe(true);
    expect(parseService("images", null)).toEqual({ cfg: null, key: null });
  });
  it("refuses wrong kinds, non-http addresses and keys in the URL", () => {
    expect(() => parseService("speech", { kind: "comfyui", url: "http://x" })).toThrow(/kind/);
    expect(() => parseService("images", { kind: "openai", url: "file:///etc/passwd" })).toThrow(/http/);
    expect(() => parseService("images", { kind: "openai", url: "http://u:p@x" })).toThrow(/key/);
    expect(() => parseService("images", { kind: "openai", url: "not a url" })).toThrow();
  });
  it("edits: any OpenAI images service; ComfyUI only with a workflow that takes a picture", () => {
    expect(editingSupported({ kind: "openai", url: "x" })).toBe(true);
    expect(editingSupported({ kind: "comfyui", url: "x" })).toBe(false);
    expect(
      editingSupported({
        kind: "comfyui",
        url: "x",
        workflows: { e: { "1": { class_type: "LoadImage", inputs: { image: "{{image}}" } } } },
      }),
    ).toBe(true);
  });
});
