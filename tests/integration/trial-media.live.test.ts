import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { kieImage, kieVideo, orSpeech, TRIAL_MODELS } from "../../packages/media/src/index";

/**
 * Real trial media, gated: RUN_OPENROUTER_LIVE=1 plus OPENROUTER_API_KEY (or OPENROUTER_KEY_FILE) for speech and
 * KIE_API_KEY (or KIE_KEY_FILE) for pictures and clips. One Z-Image picture on kie.ai (~$0.004) and one short
 * Kokoro sentence on OpenRouter (< $0.001): well under $0.20.
 * The clip is separate because LTX 2.5 fast's shortest clip (6 s at 720p) costs ~$0.32, over the $0.20 smoke budget:
 * it runs only with LIVE_VIDEO=1. LIVE_MEDIA_OUT=<dir> saves the files to look at.
 */
const fromFile = (v?: string) => (v ? readFileSync(v, "utf8").trim() : "");
const orKey = process.env.OPENROUTER_API_KEY || fromFile(process.env.OPENROUTER_KEY_FILE);
const kieKey = process.env.KIE_API_KEY || fromFile(process.env.KIE_KEY_FILE);
const live = process.env.RUN_OPENROUTER_LIVE === "1";
const or = { baseUrl: "https://openrouter.ai/api/v1", apiKey: orKey, mode: "saas", pollMs: 5000 };
const kie = { baseUrl: "https://api.kie.ai", apiKey: kieKey, mode: "saas", pollMs: 5000, maxWaitMs: 10 * 60_000 };
const save = (name: string, b: Uint8Array) => {
  const dir = process.env.LIVE_MEDIA_OUT;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${name}`, b);
};

describe.skipIf(!live)("live trial media (real cost)", () => {
  let total = 0;
  it.skipIf(!kieKey)(
    "makes a Z-Image picture on kie.ai",
    async () => {
      const r = await kieImage(kie, TRIAL_MODELS.image, "A lighthouse on a rocky coast at dawn, soft light", "16:9");
      save("picture.png", r.bytes);
      console.log(JSON.stringify({ kind: "image", mime: r.mime, bytes: r.bytes.length, costUsd: r.costUsd }));
      expect(r.bytes.length).toBeGreaterThan(1000);
      total += r.costUsd ?? TRIAL_MODELS.image.estimateUsd(1);
      expect(total).toBeLessThan(0.2);
    },
    300_000,
  );
  it.skipIf(!orKey)(
    "speaks a sentence with Kokoro on OpenRouter",
    async () => {
      const text = "Thank you for calling. We are open Monday to Friday.";
      const r = await orSpeech(or, TRIAL_MODELS.speech, text, "af_heart", 1);
      save("speech.mp3", r.bytes);
      console.log(JSON.stringify({ kind: "speech", bytes: r.bytes.length, generationId: r.generationId }));
      expect(r.bytes.length).toBeGreaterThan(1000);
      total += TRIAL_MODELS.speech.estimateUsd(text.length);
      console.log(JSON.stringify({ totalUsd: total }));
      expect(total).toBeLessThan(0.2);
    },
    120_000,
  );
  it.skipIf(!kieKey || process.env.LIVE_VIDEO !== "1")(
    "makes a 6-second 720p LTX clip (~$0.32)",
    async () => {
      const r = await kieVideo(
        kie,
        TRIAL_MODELS.video,
        "Steam rising from a cup of tea on a wooden desk, morning light",
        {
          seconds: 6,
          resolution: "720p",
          size: "16:9",
        },
      );
      save("clip.mp4", r.bytes);
      console.log(JSON.stringify({ kind: "video", mime: r.mime, bytes: r.bytes.length, costUsd: r.costUsd }));
      expect(r.mime).toBe("video/mp4");
      expect(r.costUsd ?? 0.33).toBeLessThan(0.4);
    },
    660_000,
  );
});
