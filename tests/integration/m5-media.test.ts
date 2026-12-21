import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * M5 Images & video and Voice over HTTP, against the fake media services (packages/media/test/fake-media.ts):
 * generation in the background, gallery, downloads, deletes, the real-people guard, cloning with consent,
 * admin-only settings, the saas rule that tenants never set service addresses, and tenant isolation.
 */
const saas = inject("saas");
const onprem = inject("onpremConn");
const fakeMedia = inject("fakeMedia");

async function waitFor<T>(fn: () => Promise<T>, done: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
}
const ready = (c: Client, ids: string[]) =>
  waitFor(
    async () => (await c.json("GET", `/api/media/items?ids=${ids.join(",")}`)).items as any[],
    (items) => items.length === ids.length && items.every((i) => i.status !== "running"),
  );
const clipReady = (c: Client, id: string) =>
  waitFor(
    async () => (await c.json("GET", `/api/voice/items?ids=${id}`)).clips[0],
    (x) => x && x.status !== "running",
  );

describe("saas: images & video and voice (switched on by the operator)", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let B: Client;
  let member: Client;
  let tenantA = "";
  let pics: string[] = [];
  let clipA = "";
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ana@media-a.example", "Media A"));
    ({ c: B } = await newTenant(base, outbox, "ben@media-b.example", "Media B"));
    await A.json("POST", "/api/admin/invitations", { email: "mo@media-a.example", role: "member" }, 201);
    member = await signIn(base, outbox, "mo@media-a.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    await member.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "mo@media-a.example").id,
    });
  });
  afterAll(async () => {
    await owner.end();
  });

  it("lists only offered models the service has (Qwen-Image is not offered)", async () => {
    const r = await A.json("GET", "/api/media");
    expect(r.runsHere).toBe(true);
    expect(r.images.models.map((m: any) => m.id)).toEqual(["flux2-klein-4b", "z-image-turbo"]);
    expect(r.video.models.map((m: any) => m.id)).toEqual(["wan2.2-ti2v-5b"]);
    expect(r.images.editing).toBe(true);
    expect(JSON.stringify(r.catalog.notOffered)).toContain("Qwen-Image 2.1");
  });

  it("makes pictures in the background, stores them under the tenant's prefix and serves them", async () => {
    const r = await A.json(
      "POST",
      "/api/media",
      { kind: "image", prompt: "Bright reception of a small law office", model: "z-image-turbo", size: "16:9", n: 2 },
      202,
    );
    pics = r.ids;
    const items = await ready(A, pics);
    expect(items.map((i) => i.status)).toEqual(["ready", "ready"]);
    const f = await A.get(`/api/media/${pics[0]}/file`);
    expect(f.status).toBe(200);
    expect(f.headers.get("content-type")).toBe("image/png");
    const rows = await owner.query("select storage_key from media_items where id = any($1)", [pics]);
    for (const row of rows.rows)
      expect(row.storage_key).toBe(`tenants/${tenantA}/media/${pics.find((p) => row.storage_key.includes(p))}/file`);
    const reqs = await (await fetch(`${fakeMedia}/__requests`)).json();
    const gen = reqs.filter((x: any) => x.path === "/v1/images/generations").at(-1);
    expect(gen.body).toMatchObject({ model: "z-image-turbo", n: 2, size: "1344x768" });
  });

  it("edits a finished picture and makes a 5-second clip", async () => {
    const e = await A.json(
      "POST",
      "/api/media",
      { kind: "edit", prompt: "warmer light", model: "z-image-turbo", size: "16:9", sourceId: pics[0] },
      202,
    );
    expect((await ready(A, e.ids))[0].status).toBe("ready");
    const v = await A.json(
      "POST",
      "/api/media",
      { kind: "video", prompt: "a market at dawn", model: "wan2.2-ti2v-5b", size: "16:9" },
      202,
    );
    const [clip] = await ready(A, v.ids);
    expect(clip.status).toBe("ready");
    expect((await A.get(`/api/media/${v.ids[0]}/file`)).headers.get("content-type")).toBe("video/mp4");
  });

  it("a failing service marks the item failed with its message", async () => {
    const r = await A.json(
      "POST",
      "/api/media",
      { kind: "image", prompt: "FAIL please", model: "z-image-turbo", size: "1:1", n: 1 },
      202,
    );
    const [i] = await ready(A, r.ids);
    expect(i.status).toBe("failed");
    expect(i.error).toMatch(/500/);
  });

  it("refuses models that are not offered, bad sizes and too many pictures", async () => {
    expect(
      (await A.post("/api/media", { kind: "image", prompt: "x", model: "qwen-image-2.1", size: "1:1" })).status,
    ).toBe(400);
    expect(
      (await A.post("/api/media", { kind: "image", prompt: "x", model: "z-image-turbo", size: "4:3" })).status,
    ).toBe(400);
    expect(
      (await A.post("/api/media", { kind: "image", prompt: "x", model: "z-image-turbo", size: "1:1", n: 5 })).status,
    ).toBe(400);
  });

  it("pictures of named real people are off until an admin allows them", async () => {
    const body = {
      kind: "image",
      prompt: "a portrait of Jane Smith at her desk",
      model: "flux2-klein-4b",
      size: "1:1",
      n: 1,
    };
    const r = await A.post("/api/media", body);
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("real_people_off");
    expect((await member.req("PUT", "/api/media/settings", { realPeople: true })).status).toBe(403);
    await A.json("PUT", "/api/media/settings", { realPeople: true });
    const ok = await A.json("POST", "/api/media", body, 202);
    await ready(A, ok.ids);
    await A.json("PUT", "/api/media/settings", { realPeople: false });
  });

  it("tenants in the trial never set service addresses; members can't read settings", async () => {
    const r = await A.req("PUT", "/api/media/settings", { images: { kind: "openai", url: "http://10.0.0.5/v1" } });
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("saas_fixed");
    expect(
      (await A.req("PUT", "/api/voice/settings", { speech: { kind: "openai-speech", url: "http://10.0.0.5" } })).status,
    ).toBe(400);
    expect((await member.get("/api/media/settings")).status).toBe(403);
    expect((await member.get("/api/voice/settings")).status).toBe(403);
    expect((await member.post("/api/media/settings/test", { area: "images" })).status).toBe(403);
  });

  it("logs each generation without the prompt text by default", async () => {
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    const g = log.find((l) => l.action === "media.generate");
    expect(g.model).toBeTruthy();
    expect(g.promptText ?? null).toBeNull();
  });

  it("speaks text as MP3 and WAV with a chosen voice and speed", async () => {
    const o = await A.json("GET", "/api/voice");
    expect(o.service.models.map((m: any) => m.id)).toEqual(["kokoro-82m"]);
    expect(o.service.voices).toContain("af_heart");
    const r = await A.json(
      "POST",
      "/api/voice",
      {
        text: "Thank you for calling Harbor Legal.",
        voice: "af_heart",
        model: "kokoro-82m",
        speed: 1.1,
        format: "mp3",
        title: "Phone greeting",
      },
      202,
    );
    clipA = r.id;
    expect((await clipReady(A, clipA)).status).toBe("ready");
    const f = await A.get(`/api/voice/${clipA}/file?download=1`);
    expect(f.headers.get("content-type")).toBe("audio/mpeg");
    expect(f.headers.get("content-disposition")).toContain("Phone greeting.mp3");
    const w = await A.json(
      "POST",
      "/api/voice",
      { text: "Hello", voice: "af_heart", model: "kokoro-82m", speed: 1, format: "wav" },
      202,
    );
    expect((await clipReady(A, w.id)).status).toBe("ready");
    expect((await A.get(`/api/voice/${w.id}/file`)).headers.get("content-type")).toBe("audio/wav");
    expect((await A.post("/api/voice", { text: "x", voice: "af_heart", model: "kokoro-82m", speed: 1.5 })).status).toBe(
      400,
    );
    const row = await owner.query("select storage_key from voice_clips where id = $1", [clipA]);
    expect(row.rows[0].storage_key).toBe(`tenants/${tenantA}/voice/${clipA}/file`);
  });

  it("clones a voice only for admins, only with consent, and records the consent", async () => {
    const form = (consent: string) => {
      const fd = new FormData();
      fd.append("name", "Dana");
      fd.append("speaker", "Dana Ortiz");
      fd.append("consent", consent);
      fd.append("sample", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "s.wav");
      return fd;
    };
    expect((await member.post("/api/voice/clone", form("yes"))).status).toBe(403);
    const no = await A.post("/api/voice/clone", form("no"));
    expect(no.status).toBe(400);
    expect((await no.json()).code).toBe("consent_required");
    const r = await A.json("POST", "/api/voice/clone", form("yes"), 201);
    expect(r.voice).toBe("clone_dana");
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    expect(log.find((l) => l.action === "voice.clone").detail).toMatchObject({ speaker: "Dana Ortiz" });
  });

  describe("Library (/api/library): the workspace's pictures, clips and speech in one list", () => {
    let mPic = "";
    let mClip = "";
    let failedId = "";
    let memberId = "";
    it("members see everything the workspace made, newest first, with who made it", async () => {
      const r = await member.json(
        "POST",
        "/api/media",
        { kind: "image", prompt: "Library test: a green door", model: "z-image-turbo", size: "1:1", n: 1 },
        202,
      );
      mPic = r.ids[0];
      expect((await ready(member, [mPic]))[0].status).toBe("ready");
      const c = await member.json(
        "POST",
        "/api/voice",
        { text: "Library test speech", voice: "af_heart", model: "kokoro-82m", speed: 1, format: "mp3" },
        202,
      );
      mClip = c.id ?? c.ids?.[0];
      expect((await clipReady(member, mClip)).status).toBe("ready");

      const lib = await member.json("GET", "/api/library");
      memberId = lib.me.id;
      expect(lib.me.admin).toBe(false);
      const ids = lib.items.map((i: any) => i.id);
      for (const id of [mPic, mClip, pics[0], clipA]) expect(ids).toContain(id);
      const times = lib.items.map((i: any) => i.createdAt);
      expect([...times].sort().reverse()).toEqual(times);
      const mine = lib.items.find((i: any) => i.id === mPic);
      expect(mine).toMatchObject({ type: "image", createdBy: memberId, createdByEmail: "mo@media-a.example" });
      expect(mine.deleteUrl).toBe(`/api/media/${mPic}`);
      expect(mine.url).toBe(`/api/media/${mPic}/file`);
      // A's items are listed for the member, without a delete.
      expect(lib.items.find((i: any) => i.id === pics[0]).deleteUrl).toBeNull();
      expect(lib.items.find((i: any) => i.id === clipA)).toMatchObject({ type: "audio", deleteUrl: null });
      expect(lib.people.map((p: any) => p.email).sort()).toEqual(["ana@media-a.example", "mo@media-a.example"]);
      failedId = lib.items.find((i: any) => i.status === "failed" && i.createdBy !== memberId).id;
    });

    it("filters by type, person and search on the server", async () => {
      const t = await A.json("GET", "/api/library?type=audio");
      expect(new Set(t.items.map((i: any) => i.type))).toEqual(new Set(["audio"]));
      expect(t.items.map((i: any) => i.id)).toContain(mClip);
      const p = await A.json("GET", `/api/library?person=${memberId}`);
      expect(p.items.map((i: any) => i.id).sort()).toEqual([mClip, mPic].sort());
      const q = await A.json("GET", "/api/library?q=GREEN%20DOOR");
      expect(q.items.map((i: any) => i.id)).toEqual([mPic]);
      // The admin may delete anyone's.
      expect(p.items.every((i: any) => i.deleteUrl)).toBe(true);
    });

    it("a member can't delete someone else's picture or clip (403), only their own; the admin can delete any", async () => {
      expect((await member.del(`/api/media/${failedId}`)).status).toBe(403);
      expect((await member.del(`/api/voice/${clipA}`)).status).toBe(403);
      expect((await A.get(`/api/media/${failedId}`)).status).toBe(200);
      expect((await A.get(`/api/voice/${clipA}`)).status).toBe(200);

      await member.json("DELETE", `/api/media/${mPic}`);
      expect((await member.get(`/api/media/${mPic}`)).status).toBe(404);
      await A.json("DELETE", `/api/voice/${mClip}`);
      await A.json("DELETE", `/api/media/${failedId}`);
      const ids = (await member.json("GET", "/api/library")).items.map((i: any) => i.id);
      for (const id of [mPic, mClip, failedId]) expect(ids).not.toContain(id);

      const log = (await A.json("GET", "/api/activity")).activity as any[];
      const del = (id: string) => log.find((a) => a.targetId === id && a.action.endsWith(".delete"));
      expect(del(mPic)).toMatchObject({ action: "media.delete", actorEmail: "mo@media-a.example" });
      expect(del(mClip)).toMatchObject({ action: "voice.delete", actorEmail: "ana@media-a.example" });
    });

    it("another workspace's library is empty and can't delete A's items", async () => {
      const b = await B.json("GET", "/api/library");
      expect(b.items).toEqual([]);
      expect(b.people).toEqual([]);
      expect((await B.json("GET", `/api/library?person=${memberId}`)).items).toEqual([]);
      expect((await B.del(`/api/media/${pics[0]}`)).status).toBe(404);
      expect((await A.get(`/api/media/${pics[0]}`)).status).toBe(200);
    });
  });

  describe("tenant isolation: B holds A's ids", () => {
    it("lists show none of A's pictures or clips", async () => {
      const m = await B.json("GET", "/api/media");
      expect(m.items).toEqual([]);
      const v = await B.json("GET", "/api/voice");
      expect(v.clips).toEqual([]);
      expect((await B.json("GET", `/api/media/items?ids=${pics.join(",")}`)).items).toEqual([]);
      expect((await B.json("GET", `/api/voice/items?ids=${clipA}`)).clips).toEqual([]);
    });
    it("read, download, delete and edit-from are 404", async () => {
      for (const p of [
        `/api/media/${pics[0]}`,
        `/api/media/${pics[0]}/file`,
        `/api/voice/${clipA}`,
        `/api/voice/${clipA}/file`,
      ]) {
        expect((await B.get(p)).status).toBe(404);
      }
      expect((await B.del(`/api/media/${pics[0]}`)).status).toBe(404);
      expect((await B.del(`/api/voice/${clipA}`)).status).toBe(404);
      const e = await B.post("/api/media", {
        kind: "edit",
        prompt: "x",
        model: "z-image-turbo",
        size: "1:1",
        sourceId: pics[0],
      });
      expect(e.status).toBe(404);
      // A's items are untouched.
      expect((await A.get(`/api/media/${pics[0]}/file`)).status).toBe(200);
    });
    it("A's own delete removes the file", async () => {
      await A.json("DELETE", `/api/media/${pics[1]}`);
      expect((await A.get(`/api/media/${pics[1]}`)).status).toBe(404);
      await A.json("DELETE", `/api/voice/${clipA}`);
      expect((await A.get(`/api/voice/${clipA}/file`)).status).toBe(404);
    });
  });
});

describe("onprem: the admin points each area at the office's own services", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;

  beforeAll(async () => {
    // The connectors suite may already have made this install's only workspace with the same owner.
    try {
      ({ c: A } = await newTenant(base, outbox, "olu@office-c.example", "Office C"));
    } catch {
      A = await signIn(base, outbox, "olu@office-c.example");
    }
  });

  it("nothing is set up until an admin adds a service", async () => {
    const r = await A.json("GET", "/api/media");
    expect(r.images.configured).toBe(false);
    const g = await A.post("/api/media", { kind: "image", prompt: "x", model: "flux2-klein-4b", size: "1:1" });
    expect(g.status).toBe(409);
    expect((await g.json()).code).toBe("not_configured");
  });

  it("ComfyUI: save, test, generate; the key is stored sealed and never returned", async () => {
    const s = await A.json("PUT", "/api/media/settings", {
      images: { kind: "comfyui", url: `${fakeMedia}/comfy`, apiKey: "office-comfy-key-not-real" },
    });
    expect(s.images).toMatchObject({ kind: "comfyui", hasKey: true });
    expect(JSON.stringify(s)).not.toContain("office-comfy-key-not-real");
    const t = await A.json("POST", "/api/media/settings/test", { area: "images" });
    expect(t.ok).toBe(true);
    expect(t.offered.map((o: any) => o.id)).toEqual(["flux2-klein-4b", "z-image-turbo"]);
    const r = await A.json(
      "POST",
      "/api/media",
      { kind: "image", prompt: "a desk", model: "flux2-klein-4b", size: "9:16", n: 1 },
      202,
    );
    expect((await ready(A, r.ids))[0].status).toBe("ready");
    const reqs = await (await fetch(`${fakeMedia}/__requests`)).json();
    const q = reqs.filter((x: any) => x.path === "/comfy/prompt").at(-1);
    expect(q.auth).toBe(true);
    expect(q.body.prompt["5"].inputs).toMatchObject({ width: 768, height: 1344 });
    const pgc = new pg.Client({ connectionString: T.ownerUrlFor("iz_onprem_conn") });
    await pgc.connect();
    const row = await pgc.query("select config::text, secrets_enc from feature_settings where feature = 'media'");
    await pgc.end();
    expect(row.rows[0].config).not.toContain("office-comfy-key-not-real");
    expect(row.rows[0].secrets_enc).not.toContain("office-comfy-key-not-real");
  });

  it("speech service: save, test and speak", async () => {
    await A.json("PUT", "/api/voice/settings", { speech: { kind: "openai-speech", url: `${fakeMedia}/v1` } });
    const t = await A.json("POST", "/api/voice/settings/test");
    expect(t).toMatchObject({ ok: true, voices: expect.any(Number) });
    const r = await A.json(
      "POST",
      "/api/voice",
      { text: "Hello", voice: "am_michael", model: "kokoro-82m", speed: 0.9 },
      202,
    );
    expect((await clipReady(A, r.id)).status).toBe("ready");
    // Cloning stays off until the admin says the service can clone.
    const fd = new FormData();
    fd.append("name", "X");
    fd.append("speaker", "X");
    fd.append("consent", "yes");
    fd.append("sample", new Blob([new Uint8Array([1])]), "s.wav");
    const c = await A.post("/api/voice/clone", fd);
    expect(c.status).toBe(409);
  });

  it("refuses non-http addresses", async () => {
    expect((await A.req("PUT", "/api/media/settings", { video: { kind: "comfyui", url: "file:///etc" } })).status).toBe(
      400,
    );
  });
});
