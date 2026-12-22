import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, newTenant } from "./helpers";

/**
 * Inferazo Cloud's Ask → Voice and Images tabs as shipped: pictures and clips through kie.ai and speech through
 * OpenRouter (here the fakes, no spend), results copied into our own storage, daily limits, reservations against the $2 cap, labels naming the model, the cost in the
 * activity log, byte-range serving, and speech to text on the stack's real STT service.
 */
const trial = inject("saasTrial");
const fakeMedia = inject("fakeMedia");
const CLIP = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../fixtures/scribe/s00_sore_throat.webm");

async function waitFor<V>(fn: () => Promise<V>, done: (v: V) => boolean, ms = 20_000): Promise<V> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
}
const item = (c: Client, id: string) =>
  waitFor(
    async () => (await c.json("GET", `/api/media/items?ids=${id}`)).items[0],
    (x: any) => x && x.status !== "running",
  );

describe("Inferazo Cloud media through kie.ai and OpenRouter", () => {
  const base = trial.APP_URL as string;
  const outbox = trial.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let tenantA = "";
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "tia@trial-media.example", "Trial Media"));
  });
  afterAll(async () => {
    await owner.end();
  });

  it("Create is off here (no CREATE_IN_SAAS): /api/me says so, so Ask hides 'Make a carousel from this'", async () => {
    expect((await A.json("GET", "/api/me")).createAvailable).toBe(false);
  });

  it("the Images tab shows the Cloud models with their label and no trial warning", async () => {
    const r = await A.json("GET", "/api/media");
    expect(r.runsHere).toBe(false);
    // There is no free trial: paid workspaces saw "Trial only", so the warning is gone (86850fc).
    expect(r.trial.warning).toBeUndefined();
    expect(r.trial.image.label).toMatch(/^Made by Z-Image Turbo \(open weights, Apache-2\.0\) via kie\.ai/);
    expect(r.trial.limits).toMatchObject({ imagesPerDay: 10, videosPerDay: 1 });
  });

  it("makes a picture, labels it, meters it and logs its cost", async () => {
    const { ids } = await A.json(
      "POST",
      "/api/media",
      { kind: "image", prompt: "A lighthouse at dawn", size: "1:1" },
      202,
    );
    const i = await item(A, ids[0]);
    expect(i.status).toBe("ready");
    expect(i.label).toMatch(/^Made by Z-Image Turbo/);
    // Served from our own storage: the item never carries kie's URL.
    expect(JSON.stringify(i)).not.toMatch(/kie-files/);
    const f = await A.get(`/api/media/${ids[0]}/file`);
    expect(f.headers.get("content-type")).toBe("image/png");
    const reqs = await fakeRequests(fakeMedia);
    const sent = reqs.filter((x) => x.path === "/api/v1/jobs/createTask").pop();
    expect(sent.auth).toBe(true);
    expect(sent.body).toMatchObject({
      model: "z-image",
      input: { prompt: "A lighthouse at dawn", aspect_ratio: "1:1" },
    });
    expect(reqs.some((x) => x.path.startsWith("/kie-files/"))).toBe(true);
    const s = await owner.query("select spent_usd, reserved_usd from tenant_settings where tenant_id = $1", [tenantA]);
    expect(Number(s.rows[0].spent_usd)).toBeCloseTo(0.004, 6);
    expect(Number(s.rows[0].reserved_usd)).toBe(0);
    const log = await owner.query(
      "select detail, cost_usd from activity_log where tenant_id = $1 and action = 'media.generate'",
      [tenantA],
    );
    expect(log.rows[0].detail).toMatchObject({
      kind: "image",
      costUsd: 0.004,
      status: "ready",
      via: "kie.ai (hosted)",
    });
    expect(Number(log.rows[0].cost_usd)).toBeCloseTo(0.004, 6);
  });

  it("makes one clip a day, and refuses a clip the remaining cap can't cover", async () => {
    // Cap almost used: a 6 s 720p LTX clip reserves $0.33.
    await owner.query("update tenant_settings set spent_usd = 1.9 where tenant_id = $1", [tenantA]);
    const capped = await A.post("/api/media", { kind: "video", prompt: "Steam over a cup of tea", size: "16:9" });
    expect(capped.status).toBe(402);
    expect((await capped.json()).error).toMatch(/A clip costs about \$0\.33 and this workspace has \$0\.10/);
    await owner.query("update tenant_settings set spent_usd = 0 where tenant_id = $1", [tenantA]);

    const { ids } = await A.json(
      "POST",
      "/api/media",
      { kind: "video", prompt: "Steam over a cup of tea", size: "16:9" },
      202,
    );
    const v = await item(A, ids[0]);
    expect(v.status).toBe("ready");
    expect(v.label).toMatch(/LTX 2\.5 Fast \(open weights, Lightricks' LTX-2\.x community licence.*via kie\.ai/);
    const clipJob = (await fakeRequests(fakeMedia)).filter((x) => x.path === "/api/v1/jobs/createTask").pop();
    expect(clipJob.body).toMatchObject({
      model: "ltx/2-5-fast-text-to-video",
      input: { duration: 6, resolution: "720p", aspect_ratio: "16:9" },
    });
    const ranged = await A.req("GET", `/api/media/${ids[0]}/file`);
    expect(ranged.headers.get("accept-ranges")).toBe("bytes");
    const again = await A.post("/api/media", { kind: "video", prompt: "Another one", size: "16:9" });
    expect(again.status).toBe(429);
    expect((await again.json()).code).toBe("daily_limit");
  });

  it("speaks with Kokoro, serves the MP3 with byte ranges, labels it", async () => {
    const { id } = await A.json(
      "POST",
      "/api/voice",
      { text: "Thank you for calling.", voice: "af_heart", speed: 1 },
      202,
    );
    const clip = await waitFor(
      async () => (await A.json("GET", `/api/voice/items?ids=${id}`)).clips[0],
      (x: any) => x && x.status !== "running",
    );
    expect(clip.status).toBe("ready");
    expect(clip.label).toMatch(/same open model \(Kokoro 82M\)/);
    const res = await fetch(`${base}/api/voice/${id}/file`, {
      headers: { cookie: A.cookieHeader(), range: "bytes=0-3", "x-forwarded-for": A.ip },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(Buffer.from(await res.arrayBuffer()).toString("latin1", 0, 3)).toBe("ID3");
    const log = await owner.query(
      "select detail from activity_log where tenant_id = $1 and action = 'voice.generate'",
      [tenantA],
    );
    expect(log.rows[0].detail).toMatchObject({ kind: "speech", model: "hexgrad/kokoro-82m", status: "ready" });
    expect(log.rows[0].detail.costUsd).toBeGreaterThan(0);
  });

  it("transcribes a recording on our own STT service and keeps no audio", async () => {
    const fd = new FormData();
    fd.append("file", new Blob([readFileSync(CLIP)], { type: "audio/webm" }), "consult.webm");
    const r = await A.json("POST", "/api/voice/transcribe", fd);
    expect(r.text.toLowerCase()).toContain("throat");
    expect(r.durationS).toBeGreaterThan(1);
    const log = await owner.query(
      "select detail from activity_log where tenant_id = $1 and action = 'voice.transcribe'",
      [tenantA],
    );
    expect(log.rows).toHaveLength(1);
  }, 180_000);
});
