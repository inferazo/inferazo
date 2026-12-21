import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CATALOG,
  ComfyUI,
  createImageProvider,
  fillWorkflow,
  MediaProviderError,
  matchCatalog,
  NOT_OFFERED,
  namesARealPerson,
  OpenAISpeech,
  offeredFromServed,
  sniffMime,
} from "../src/index";
import { type FakeMedia, MP4_STUB, startFakeMedia } from "./fake-media";

let fake: FakeMedia;
beforeAll(async () => {
  fake = await startFakeMedia();
});
afterAll(async () => fake.close());
const reqs = async () => (await fetch(`${fake.url}/__requests`)).json() as Promise<any[]>;

describe("catalog", () => {
  it("offers only OSI-licensed models and keeps the excluded ones out of matching", () => {
    for (const m of CATALOG) expect(["Apache-2.0", "MIT"]).toContain(m.licence);
    expect(matchCatalog("image", "qwen-image-2.1")).toBeUndefined();
    expect(NOT_OFFERED.map((n) => n.name)).toEqual(
      expect.arrayContaining(["Qwen-Image 2.1", "LTX-2.5", "Fish Audio S2 Pro"]),
    );
    const offered = offeredFromServed("image", ["flux-2-klein-4b", "qwen-image-2.1", "z-image-turbo"]);
    expect(offered.map((o) => o.id)).toEqual(["flux2-klein-4b", "z-image-turbo"]);
    expect(offered[0]?.served).toBe("flux-2-klein-4b");
  });

  it("the real-people guard catches named people and lets scenes through", () => {
    expect(namesARealPerson("a portrait of Jane Smith in an office")).toBe(true);
    expect(namesARealPerson("Barack Obama shaking hands with a lawyer")).toBe(true);
    expect(namesARealPerson("Bright reception area of a small law office, plants, morning light")).toBe(false);
    expect(namesARealPerson("Poster saying Harbor Legal Open Day")).toBe(false);
  });

  it("sniffs file types", () => {
    expect(sniffMime(MP4_STUB, "x")).toBe("video/mp4");
    expect(sniffMime(new Uint8Array([1, 2]), "x")).toBe("x");
  });
});

describe("openai images provider", () => {
  const p = () => createImageProvider("openai", { baseUrl: `${fake.url}/v1/`, apiKey: "k" });
  it("lists models and generates n pictures with the size and b64 response", async () => {
    expect(await p().models()).toContain("z-image-turbo");
    const out = await p().generate({ kind: "image", model: "z-image-turbo", prompt: "a menu", size: "16:9", n: 3 });
    expect(out).toHaveLength(3);
    expect(out[0]?.mime).toBe("image/png");
    const last = (await reqs()).filter((r) => r.path === "/v1/images/generations").at(-1);
    expect(last.body).toMatchObject({ size: "1344x768", n: 3, response_format: "b64_json" });
    expect(last.auth).toBe(true);
  });
  it("edits a picture through /images/edits", async () => {
    const [img] = await p().generate({ kind: "image", model: "z-image-turbo", prompt: "x", size: "1:1", n: 1 });
    const out = await p().generate({
      kind: "image",
      model: "z-image-turbo",
      prompt: "warmer",
      size: "1:1",
      n: 1,
      image: img,
    });
    expect(out).toHaveLength(1);
  });
  it("makes a clip through the video contract", async () => {
    const out = await p().generate({ kind: "video", model: "wan2.2-ti2v-5b", prompt: "a market", size: "16:9", n: 1 });
    expect(out[0]?.mime).toBe("video/mp4");
    const last = (await reqs()).filter((r) => r.path === "/v1/videos/generations").at(-1);
    expect(last.body).toMatchObject({ size: "832x480", seconds: 5 });
  });
  it("turns a service error into a MediaProviderError", async () => {
    await expect(p().generate({ kind: "image", model: "m", prompt: "FAIL", size: "1:1", n: 1 })).rejects.toBeInstanceOf(
      MediaProviderError,
    );
  });
});

describe("comfyui provider", () => {
  it("fills the workflow, queues it, polls history and fetches the output", async () => {
    const c = new ComfyUI({ baseUrl: `${fake.url}/comfy` }, undefined, 10);
    expect(await c.models()).toContain("flux2-klein-4b");
    const out = await c.generate({
      kind: "image",
      model: "flux2-klein-4b",
      prompt: "desk",
      size: "9:16",
      n: 1,
      seed: 7,
    });
    expect(out[0]?.mime).toBe("image/png");
    const q = (await reqs()).filter((r) => r.path === "/comfy/prompt").at(-1);
    const wf = q.body.prompt;
    expect(wf["4"].inputs.text).toBe("desk");
    expect(wf["5"].inputs).toMatchObject({ width: 768, height: 1344, batch_size: 1 });
    expect(wf["6"].inputs.seed).toBe(7);
  });
  it("refuses a model with no workflow", async () => {
    const c = new ComfyUI({ baseUrl: `${fake.url}/comfy` }, {}, 10);
    await expect(c.generate({ kind: "image", model: "x", prompt: "p", size: "1:1", n: 1 })).rejects.toThrow(
      /No ComfyUI workflow/,
    );
  });
  it("fillWorkflow keeps numbers numeric and leaves unknown placeholders", () => {
    const wf = fillWorkflow(
      { a: { class_type: "X", inputs: { w: "{{width}}", t: "p={{prompt}} {{nope}}" } } },
      {
        width: 5,
        prompt: "hi",
      },
    );
    expect(wf.a?.inputs).toEqual({ w: 5, t: "p=hi {{nope}}" });
  });
});

describe("openai speech provider", () => {
  const s = () => new OpenAISpeech({ baseUrl: `${fake.url}/v1` });
  it("lists voices and speaks mp3 and wav", async () => {
    expect(await s().voices()).toContain("af_heart");
    const mp3 = await s().speak({ model: "kokoro", input: "Hello", voice: "af_heart", speed: 1.1, format: "mp3" });
    expect(mp3.mime).toBe("audio/mpeg");
    expect(mp3.bytes.length).toBeGreaterThan(0);
    const wav = await s().speak({ model: "kokoro", input: "Hello", voice: "af_heart", speed: 1, format: "wav" });
    expect(sniffMime(wav.bytes, "")).toBe("audio/wav");
    const last = (await reqs()).filter((r) => r.path === "/v1/audio/speech").at(-1);
    expect(last.body).toMatchObject({ speed: 1, response_format: "wav", voice: "af_heart" });
  });
  it("clones a voice where the service supports it", async () => {
    const v = await s().clone("Dana", { bytes: new Uint8Array([1, 2, 3]), mime: "audio/wav" });
    expect(v).toBe("clone_dana");
    expect(await s().voices()).toContain("clone_dana");
  });
  it("refuses empty and over-long text", async () => {
    await expect(s().speak({ model: "k", input: " ", voice: "af_heart", speed: 1, format: "mp3" })).rejects.toThrow();
    await expect(
      s().speak({ model: "k", input: "a".repeat(5000), voice: "af_heart", speed: 1, format: "mp3" }),
    ).rejects.toThrow(/4000/);
  });
});
