import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ClosedModelError,
  firstUrl,
  kieImage,
  kieVideo,
  ltxSeconds,
  orSpeech,
  TRIAL_MODELS,
  trialModel,
} from "../src/index";
import { type FakeMedia, MP4_STUB, PNG_1PX, startFakeMedia } from "./fake-media";

let fake: FakeMedia;
beforeAll(async () => {
  fake = await startFakeMedia();
});
afterAll(async () => fake.close());
const reqs = async () => (await fetch(`${fake.url}/__requests`)).json() as Promise<any[]>;
const or = (mode = "saas") => ({ baseUrl: `${fake.url}/api/v1`, apiKey: "k", mode, pollMs: 5 });
const kie = (mode = "saas") => ({ baseUrl: fake.url, apiKey: "k", mode, pollMs: 5 });

describe("trial media models", () => {
  it("uses open-weight models: Z-Image and LTX 2.5 on kie.ai, Kokoro on OpenRouter's zero-retention providers", () => {
    expect(TRIAL_MODELS.image).toMatchObject({ id: "z-image", provider: "kie", open: true, licence: "Apache-2.0" });
    expect(TRIAL_MODELS.video).toMatchObject({ id: "ltx/2-5-fast-text-to-video", provider: "kie", open: true });
    expect(TRIAL_MODELS.video.licence).toMatch(/community licence.*not an OSI licence/);
    expect(TRIAL_MODELS.speech).toMatchObject({ id: "hexgrad/kokoro-82m", provider: "openrouter", zdr: true });
    // kie.ai is not zero-data-retention.
    expect(TRIAL_MODELS.image.zdr).toBe(false);
    // An unchecked override is treated as closed and not zero-retention.
    expect(trialModel("image", { TRIAL_IMAGE_MODEL: "x/other" })).toMatchObject({ open: false, zdr: false });
  });

  it("LTX clip lengths snap to what kie accepts (6-20 s, even)", () => {
    expect(ltxSeconds(4)).toBe(6);
    expect(ltxSeconds(7)).toBe(8);
    expect(ltxSeconds(30)).toBe(20);
  });

  it("reads kie's resultJson in its shapes", () => {
    expect(firstUrl('{"resultUrls":["https://f.example/a.png"]}')).toBe("https://f.example/a.png");
    expect(firstUrl({ urls: ["https://f.example/b.mp4"] })).toBe("https://f.example/b.mp4");
    expect(firstUrl("not json")).toBeNull();
    expect(firstUrl({ resultUrls: ["file:///etc/passwd"] })).toBeNull();
  });
});

describe("kie.ai trial pictures and clips", () => {
  it("makes a picture: createTask, poll, then the file is downloaded without our key", async () => {
    await fetch(`${fake.url}/__reset`);
    const r = await kieImage(kie(), TRIAL_MODELS.image, "a lighthouse", "16:9");
    expect(Buffer.from(r.bytes).equals(PNG_1PX)).toBe(true);
    expect(r.mime).toBe("image/png");
    expect(r.costUsd).toBe(0.004);
    const all = await reqs();
    const create = all.find((x) => x.path === "/api/v1/jobs/createTask");
    expect(create.auth).toBe(true);
    expect(create.body).toEqual({
      model: "z-image",
      input: { prompt: "a lighthouse", aspect_ratio: "16:9", nsfw_checker: true },
    });
    expect(all.some((x) => x.path === "/api/v1/jobs/recordInfo")).toBe(true);
    expect(all.find((x) => x.path.startsWith("/kie-files/")).auth).toBe(false);
  });

  it("makes a 6-second 720p clip", async () => {
    await fetch(`${fake.url}/__reset`);
    const r = await kieVideo(kie(), TRIAL_MODELS.video, "coffee pour", {
      seconds: 6,
      resolution: "720p",
      size: "9:16",
    });
    expect(Buffer.from(r.bytes).equals(MP4_STUB)).toBe(true);
    expect(r.costUsd).toBeCloseTo(0.324, 6);
    const body = (await reqs()).find((x) => x.path === "/api/v1/jobs/createTask").body;
    expect(body).toEqual({
      model: "ltx/2-5-fast-text-to-video",
      input: { prompt: "coffee pour", duration: 6, resolution: "720p", fps: 24, aspect_ratio: "9:16" },
    });
  });

  it("a failed kie job is an error, not a picture", async () => {
    await expect(kieImage(kie(), TRIAL_MODELS.image, "FAIL please", "1:1")).rejects.toThrow(/content blocked/);
  });
});

describe("OpenRouter trial speech", () => {
  it("speaks with Kokoro on zero-retention providers and returns mp3 bytes", async () => {
    const r = await orSpeech(or(), TRIAL_MODELS.speech, "Hello there", "af_heart", 1);
    expect(r.mime).toBe("audio/mpeg");
    expect(r.generationId).toBe("gen-speech-1");
    const last = (await reqs()).filter((x) => x.path === "/api/v1/audio/speech").pop();
    expect(last.body).toMatchObject({
      input: "Hello there",
      voice: "af_heart",
      response_format: "mp3",
      provider: { zdr: true, data_collection: "deny" },
    });
  });
});

describe("the install guard", () => {
  it("never sends media to kie.ai or OpenRouter from an install", async () => {
    await fetch(`${fake.url}/__reset`);
    await expect(kieImage(kie("onprem"), TRIAL_MODELS.image, "x", "1:1")).rejects.toBeInstanceOf(ClosedModelError);
    await expect(
      kieVideo(kie("onprem"), TRIAL_MODELS.video, "x", { seconds: 6, resolution: "720p", size: "16:9" }),
    ).rejects.toBeInstanceOf(ClosedModelError);
    await expect(orSpeech(or("onprem"), TRIAL_MODELS.speech, "x", "af_heart", 1)).rejects.toBeInstanceOf(
      ClosedModelError,
    );
    expect(await reqs()).toEqual([]);
  });
});
