import { describe, expect, it } from "vitest";
import {
  KIE_DATA_PHRASE,
  kieTrialLabel,
  modelLabel,
  trialPreviewLabel,
  VAULT_TRIAL_PRIVACY,
  vaultPrivacy,
  whereItRuns,
} from "../lib/privacy";

describe("privacy wording", () => {
  it("names models plainly", () => {
    expect(modelLabel("qwen/qwen4-35b-a3b")).toBe("Qwen4");
    expect(modelLabel("google/gemma-4-26b-a4b-it")).toBe("Gemma 4");
    expect(modelLabel("deepseek/deepseek-v4.1-flash-1214")).toBe("DeepSeek V4.1 Flash");
    expect(modelLabel("moonshotai/kimi-k3.1-pro")).toBe("Kimi K3.1 Pro");
    expect(modelLabel("moonshotai/kimi-k3")).toBe("Kimi K3");
    expect(modelLabel("google/gemma-4-31b-it")).toBe("Gemma 4 31B");
    expect(modelLabel("mistralai/mistral-5-flash")).toBe("Mistral 5 Flash");
    expect(modelLabel("mistralai/mistral-5-nano")).toBe("Mistral 5 Nano");
    expect(modelLabel("openai/gpt-audio-mini")).toBe("GPT Audio Mini");
  });
  it("never says the trial runs text work on this server", () => {
    for (const w of ["scribe", "invoices", "email", "ask", "general", "code", "bots"] as const) {
      const s = whereItRuns("saas", w, { model: "qwen/qwen4-35b-a3b" });
      expect(s).toMatch(/OpenRouter/);
      expect(s).not.toMatch(/office's own server|never|HIPAA|GDPR|complian/i);
    }
    expect(whereItRuns("saas", "scribe", { model: "qwen/qwen4-35b-a3b" })).toContain("Qwen4");
  });
  it("onprem says the office's server", () => {
    expect(whereItRuns("onprem", "scribe")).toMatch(/office's own server/);
    expect(whereItRuns("onprem", "ask", { cloud: true })).toMatch(/OpenRouter/);
  });
  it("labels trial media previews", () => {
    expect(trialPreviewLabel("images", "google/gemini-3.1-flash-image")).toMatch(
      /^Preview: made by Gemini 3.1 Flash Image through OpenRouter\. On your own server/,
    );
    expect(trialPreviewLabel("tts", "openai/gpt-audio-mini", false)).toMatch(/does not offer zero data retention/);
  });
});

describe("trial media labels", () => {
  it("says the install runs the same open model when the trial model is open", () => {
    expect(trialPreviewLabel("images", "FLUX.2 klein 4B", true, true)).toBe(
      "Preview: made by FLUX.2 klein 4B through OpenRouter. On your own server this runs on the same open model (FLUX.2 klein 4B) and nothing leaves your office.",
    );
    expect(trialPreviewLabel("video", "Gemini Omni 1.2 Flash", false)).toBe(
      "Preview: made by Gemini Omni 1.2 Flash through OpenRouter. On your own server this runs on an open model (Wan 2.2) and nothing leaves your office. This provider does not offer zero data retention.",
    );
  });
});

describe("kie.ai trial labels", () => {
  it("name the model, its open-weight licence, kie's retention and the install alternative", () => {
    const l = kieTrialLabel("images", "Z-Image Turbo", "Apache-2.0");
    expect(l).toBe(
      `Made by Z-Image Turbo (open weights, Apache-2.0) ${KIE_DATA_PHRASE}. On your own server this runs on the same open model (Z-Image Turbo) and nothing leaves your office.`,
    );
    expect(KIE_DATA_PHRASE).toMatch(/third-party API.*14 days.*2 months.*training/);
    expect(kieTrialLabel("video", "LTX 2.5 Fast", "x")).toMatch(
      /On your own server this runs on an open model \(Wan 2\.2\)/,
    );
    expect(l).not.toMatch(/zero.data.retention|private|complian/i);
  });
  it("the trial's vault note does not claim Contacts are not kept", () => {
    expect(VAULT_TRIAL_PRIVACY).not.toMatch(/secrets, contacts/);
    expect(VAULT_TRIAL_PRIVACY).toContain("Your contact list (Contacts) is kept as usual");
  });

  it("paid Inferazo Cloud plans are told the vault is kept there, not that it runs only on your own server", () => {
    const v = vaultPrivacy("saas");
    expect(v).toContain("kept on app.inferazo.com");
    expect(v).not.toMatch(/not on app\.inferazo\.com|Inferazo Cloud|trial/);
  });
});
