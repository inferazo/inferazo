import { resetConfigCache } from "@inferazo/core";
import { afterEach, describe, expect, it } from "vitest";
import { mediaResponse } from "../lib/server/media-response";
import { assertUnderLimit, labelForStored, trialInfo, trialLimits, trialMediaOn } from "../lib/server/trial-media";

/** Inferazo Cloud's Voice and Images tabs (kie.ai pictures and clips, OpenRouter speech): gating, limits, labels. */
const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  resetConfigCache();
});
function mode(m: "saas" | "onprem", extra: Record<string, string> = {}) {
  process.env.INFERAZO_MODE = m;
  process.env.APP_SECRET = "unit-secret-unit-secret-unit-secret";
  delete process.env.MEDIA_IN_SAAS;
  delete process.env.VOICE_IN_SAAS;
  delete process.env.TRIAL_MEDIA;
  Object.assign(process.env, extra);
  resetConfigCache();
}

describe("trial media gate", () => {
  it("is on on Inferazo Cloud with each provider's key, and never on an install", () => {
    mode("saas", { OPENROUTER_API_KEY: "k", KIE_API_KEY: "kk" });
    expect(trialMediaOn("media")).toBe(true);
    expect(trialMediaOn("voice")).toBe(true);
    // Pictures and clips need kie.ai's key; speech needs OpenRouter's.
    mode("saas", { OPENROUTER_API_KEY: "k" });
    delete process.env.KIE_API_KEY;
    expect(trialMediaOn("media")).toBe(false);
    expect(trialMediaOn("voice")).toBe(true);
    mode("saas", { OPENROUTER_API_KEY: "k", KIE_API_KEY: "kk", TRIAL_MEDIA: "0" });
    expect(trialMediaOn("media")).toBe(false);
    // The operator's own service wins over the hosted one.
    mode("saas", { OPENROUTER_API_KEY: "k", KIE_API_KEY: "kk", MEDIA_IN_SAAS: "1" });
    expect(trialMediaOn("media")).toBe(false);
    mode("onprem", { OPENROUTER_API_KEY: "k", KIE_API_KEY: "kk" });
    expect(trialMediaOn("media")).toBe(false);
    expect(trialMediaOn("voice")).toBe(false);
  });
});

describe("daily limits", () => {
  it("defaults to 10 pictures, 1 clip and 20 speech clips a day, configurable", () => {
    // LTX 2.5 fast's shortest clip is 6 s; the trial never goes past 10 s.
    expect(trialLimits({})).toMatchObject({
      imagesPerDay: 10,
      videosPerDay: 1,
      speechPerDay: 20,
      videoSeconds: 6,
      videoResolution: "720p",
    });
    expect(trialLimits({ TRIAL_VIDEOS_PER_DAY: "0", TRIAL_VIDEO_SECONDS: "60" })).toMatchObject({
      videosPerDay: 0,
      videoSeconds: 10,
    });
  });
  it("refuses the second clip of the day with a plain 429", () => {
    const l = trialLimits({});
    assertUnderLimit("video", { images: 0, videos: 0, speech: 0 }, l);
    try {
      assertUnderLimit("video", { images: 0, videos: 1, speech: 0 }, l);
      expect.unreachable();
    } catch (e) {
      expect((e as { status: number; code: string }).status).toBe(429);
      expect((e as Error).message).toMatch(/1 clips a day per workspace/);
    }
  });
});

describe("labels", () => {
  it("labels every trial result and the tab with the model that made it", () => {
    mode("saas", { OPENROUTER_API_KEY: "k", KIE_API_KEY: "kk" });
    const t = trialInfo();
    expect(t.warning).toBe("Trial only: don't use real client data here.");
    expect(t.image.label).toMatch(/^Trial preview: made by Z-Image Turbo \(open weights, Apache-2\.0\) via kie\.ai/);
    expect(t.image.label).toMatch(/14 days.*2 months.*training/);
    expect(t.speech.label).toMatch(/through OpenRouter.*same open model \(Kokoro 82M\)/);
    expect(t.video.label).toMatch(/LTX 2\.5 Fast \(open weights, Lightricks' LTX-2\.x community licence/);
    expect(t.video.label).toMatch(/not an OSI licence/);
    expect(t.video.estimateUsd).toBeCloseTo(0.33, 2);
    expect(t.image.estimateUsd).toBeCloseTo(0.005, 3);
    expect(labelForStored("image", "z-image")).toBe(t.image.label);
    // Items made before the switch keep an honest label.
    expect(labelForStored("video", "google/gemini-omni-1.2-flash")).toMatch(
      /Gemini Omni 1\.2 Flash through OpenRouter/,
    );
    // Made on the office's own service: no trial label.
    expect(labelForStored("image", "flux2-klein-4b")).toBeNull();
    mode("onprem");
    expect(labelForStored("image", "z-image")).toBeNull();
  });
});

describe("media files answer byte ranges (Safari plays audio only then)", () => {
  const data = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
  const req = (range?: string) => new Request("http://x/f", { headers: range ? { range } : {} });
  it("whole file without a range", async () => {
    const r = mediaResponse(req(), data, { "content-type": "audio/mpeg" });
    expect(r.status).toBe(200);
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect((await r.arrayBuffer()).byteLength).toBe(100);
  });
  it("206 for a range, 416 past the end", async () => {
    const r = mediaResponse(req("bytes=10-19"), data, {});
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(new Uint8Array(await r.arrayBuffer())[0]).toBe(10);
    expect(mediaResponse(req("bytes=0-"), data, {}).headers.get("content-length")).toBe("100");
    expect(mediaResponse(req("bytes=-10"), data, {}).headers.get("content-range")).toBe("bytes 90-99/100");
    expect(mediaResponse(req("bytes=200-"), data, {}).status).toBe(416);
  });
});
