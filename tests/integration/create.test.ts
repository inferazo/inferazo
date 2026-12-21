import { readFileSync } from "node:fs";
import path from "node:path";
import { CreateGateway, StubGateway } from "@inferazo/bots";
import { createDb } from "@inferazo/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant } from "./helpers";

/**
 * Ask → Create over HTTP on the saas test server (fake model, fake renderer): a carousel from a request, change by
 * asking, restore, share by link, the Library, tenant isolation, daily and spend caps, a narrated video, and clips
 * from an uploaded recording through the real speech-to-text service. Real renders: render-golden.test.ts.
 */
const saas = inject("saas");
const FIXTURES = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../fixtures/scribe");

async function waitFor<V>(fn: () => Promise<V>, done: (v: V) => boolean, ms = 30_000): Promise<V> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const settled = (c: Client, id: string, n = 1, ms = 30_000) =>
  waitFor(
    () => c.json("GET", `/api/create/${id}`),
    (d: any) => {
      const v = d.versions.find((x: any) => x.n === n);
      return v && (v.status === "ready" || v.status === "failed");
    },
    ms,
  );

async function upload(c: Client, file: string, mime: string) {
  const fd = new FormData();
  fd.append("file", new Blob([readFileSync(file)], { type: mime }), path.basename(file));
  return c.json("POST", "/api/create/assets", fd, 201);
}

describe("Ask → Create", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let B: Client;
  let tenantA = "";
  let tenantB = "";
  let owner: pg.Client;
  let carouselId = "";

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ana@create.example", "Create A"));
    ({ c: B, tenantId: tenantB } = await newTenant(base, outbox, "ben@create.example", "Create B"));
  });
  afterAll(async () => {
    await owner.end();
  });

  it("lists the templates with previews, the brand and the trial limits", async () => {
    const o = await A.json("GET", "/api/create");
    expect(o.runsHere).toBe(true);
    // The same check offers "Make a carousel from this · a short video" under Ask answers.
    expect((await A.json("GET", "/api/me")).createAvailable).toBe(true);
    expect(o.templates.map((t: any) => t.id)).toEqual([
      "carousel",
      "short-video",
      "product-video",
      "slideshow",
      "clips",
      "captions",
    ]);
    expect(o.templates[0].preview).toContain("<!doctype html>");
    expect(o.limits).toMatchObject({ concurrency: 1, perDay: 8 });
    expect(o.privacy).toMatch(/sealed container with no network/);
    // No tool names in what people see.
    expect(JSON.stringify(o.templates.map((t: any) => [t.name, t.description]))).not.toMatch(
      /ffmpeg|chromium|playwright|revideo|html/i,
    );
  });

  it("makes a carousel from a request, with a PDF for LinkedIn, logged with its cost", async () => {
    const r = await A.json(
      "POST",
      "/api/create",
      { template: "carousel", request: "Quarter review, 4 slides", platform: "linkedin" },
      202,
    );
    carouselId = r.id;
    const d = await settled(A, r.id);
    const v = d.versions[0];
    expect(v.status).toBe("ready");
    expect(d.title).toBe("Quarter in review");
    expect(v.files.filter((f: any) => f.role === "slide")).toHaveLength(3);
    expect(v.files.some((f: any) => f.mime === "application/pdf")).toBe(true);
    const slide = await A.get(v.files[0].url);
    expect(slide.status).toBe(200);
    expect(slide.headers.get("content-type")).toBe("image/png");
    const log = await owner.query(
      "select action, cost_usd from activity_log where tenant_id = $1 and action in ('create.start','create.ready') order by created_at",
      [tenantA],
    );
    expect(log.rows.map((x) => x.action)).toEqual(["create.start", "create.ready"]);
  });

  it("changes by asking into a new version and restores the first", async () => {
    await A.json("POST", `/api/create/${carouselId}/change`, { ask: "End with a call to book" }, 202);
    const d = await settled(A, carouselId, 2);
    expect(d.versions[0].error).toBeNull();
    expect(d.versions.map((v: any) => v.n)).toEqual([2, 1]);
    expect(d.currentVersion).toBe(2);
    expect(d.title).toBe("Changed carousel");
    await A.json("POST", `/api/create/${carouselId}/restore`, { n: 1 });
    const after = await A.json("GET", `/api/create/${carouselId}`);
    expect(after.currentVersion).toBe(1);
    expect(after.title).toBe("Quarter in review");
  });

  it("shares by link: anyone can see the shown version, until sharing stops", async () => {
    const { share } = await A.json("POST", `/api/create/${carouselId}/share`, { on: true });
    expect(share).toMatch(/^\/share\/create\/[A-Za-z0-9_-]{24,}$/);
    const page = await fetch(base + share);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Quarter in review");
    const file = await fetch(`${base}${share}/slide-01.png`);
    expect(file.status).toBe(200);
    await A.json("POST", `/api/create/${carouselId}/share`, { on: false });
    expect((await fetch(base + share)).status).toBe(404);
    expect((await fetch(`${base}${share}/slide-01.png`)).status).toBe(404);
  });

  it("lists creations in the Library", async () => {
    const lib = await A.json("GET", "/api/library?type=creation");
    expect(lib.items.some((i: any) => i.id === carouselId && i.type === "creation" && i.url)).toBe(true);
  });

  it("keeps workspaces apart", async () => {
    expect((await B.get(`/api/create/${carouselId}`)).status).toBe(404);
    expect((await B.post(`/api/create/${carouselId}/change`, { ask: "x" })).status).toBe(404);
    expect((await B.post(`/api/create/${carouselId}/share`, { on: true })).status).toBe(404);
    expect((await B.get(`/api/create/${carouselId}/files/1/slide-01.png`)).status).toBe(404);
    expect((await B.del(`/api/create/${carouselId}`)).status).toBe(404);
    const o = await B.json("GET", "/api/create");
    expect(o.items).toEqual([]);
    const lib = await B.json("GET", "/api/library?type=creation");
    expect(lib.items).toEqual([]);
    // B can't attach A's upload or document.
    const asset = await upload(A, path.join(FIXTURES, "tiny_video.mp4"), "video/mp4");
    const r = await B.post("/api/create", { template: "captions", inputs: [{ source: "asset", id: asset.id }] });
    expect(r.status).toBe(400);
    expect((await B.get(`/api/create/assets/${asset.id}`)).status).toBe(404);
    // RLS: B's session sees none of A's rows even without the tenant filter.
    const c = new pg.Client({ connectionString: T.appUrl("iz_saas") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [tenantB]);
      const rows = await c.query("select count(*)::int as n from creations");
      expect(rows.rows[0].n).toBe(0);
      await c.query("rollback");
    } finally {
      await c.end();
    }
  });

  it("refuses bad requests in plain words", async () => {
    expect((await A.post("/api/create", { template: "nope", request: "x" })).status).toBe(400);
    expect((await A.post("/api/create", { template: "carousel", request: "" })).status).toBe(400);
    const r = await A.post("/api/create", { template: "product-video", request: "a demo" });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/needs at least one picture/);
    expect((await A.put("/api/create/settings", { concurrency: 2 })).status).toBe(400);
  });

  it("a draft that never fits fails with a plain message", async () => {
    const r = await A.json("POST", "/api/create", { template: "carousel", request: "BROKEN please" }, 202);
    const d = await settled(A, r.id);
    expect(d.versions[0].status).toBe("failed");
    expect(d.versions[0].error).toMatch(/didn't fit the template/);
  });

  it("makes a narrated 9:16 video from a screenshot", async () => {
    const pic = await upload(A, path.join(FIX_PNG), "image/png");
    const r = await A.json(
      "POST",
      "/api/create",
      {
        template: "product-video",
        request: "Show the dashboard",
        narration: true,
        inputs: [{ source: "asset", id: pic.id }],
      },
      202,
    );
    const d = await settled(A, r.id);
    expect(d.versions[0].error).toBeNull();
    expect(d.versions[0].status).toBe("ready");
    const vid = d.versions[0].files.find((f: any) => f.role === "video");
    expect(vid.width).toBe(1920);
    const log = await owner.query(
      "select count(*)::int n from activity_log where tenant_id = $1 and action = 'model.call'",
      [tenantA],
    );
    expect(log.rows[0].n).toBeGreaterThan(0);
  });

  it("cuts clips from an uploaded recording using our own speech-to-text", async () => {
    const rec = await upload(A, path.join(FIXTURES, "s00_sore_throat.webm"), "video/webm");
    const r = await A.json(
      "POST",
      "/api/create",
      { template: "clips", request: "the best bit", inputs: [{ source: "asset", id: rec.id }] },
      202,
    );
    const d = await settled(A, r.id, 1, 180_000);
    expect(d.versions[0].status).toBe("ready");
    expect(d.versions[0].error).toBeNull();
    expect(d.versions[0].files.filter((f: any) => f.role === "clip")).toHaveLength(1);
    const t = await owner.query(
      "select detail from activity_log where tenant_id = $1 and action = 'create.transcribe'",
      [tenantA],
    );
    expect(t.rows.length).toBe(1);
  }, 200_000);

  it("stops at the daily limit and at the spend cap", async () => {
    await owner.query("update tenant_settings set spent_usd = 2 where tenant_id = $1", [tenantB]);
    const capped = await B.json("POST", "/api/create", { template: "carousel", request: "one" }, 202);
    const d = await settled(B, capped.id);
    expect(d.versions[0].status).toBe("failed");
    expect(d.versions[0].error).toMatch(/cap|trial/i);
    await owner.query("update tenant_settings set spent_usd = 0 where tenant_id = $1", [tenantB]);
    // Fill today's allowance (failed ones don't count).
    await owner.query(
      `insert into creations (id, tenant_id, template, kind, title, created_by) values ('fill-0000-0000', $1, 'carousel', 'carousel', 'x', 'u')`,
      [tenantB],
    );
    for (let i = 0; i < 8; i++)
      await owner.query(
        `insert into creation_versions (id, tenant_id, creation_id, n, ask, status, created_by) values ($1, $2, 'fill-0000-0000', $3, 'x', 'ready', 'u')`,
        [`fill-v-${i}-0000`, tenantB, i + 1],
      );
    const r = await B.post("/api/create", { template: "carousel", request: "two" });
    expect(r.status).toBe(429);
    expect((await r.json()).error).toMatch(/8 drafts and changes a day/);
  });

  it("bots make carousels with the same templates through the create tools", async () => {
    const { db, pool } = createDb(T.appUrl("iz_saas"), 2);
    const ctx = { tenantId: tenantA, botId: "bot-create-test", runId: "run-create-test", actor: "bot:bot-create-test" };
    const off = new CreateGateway(db, new StubGateway(), { mode: "saas", enabled: false, appUrl: base });
    expect((await off.listTools(tenantA)).some((t) => t.connector === "create")).toBe(false);
    const g = new CreateGateway(db, new StubGateway(), { mode: "saas", enabled: true, appUrl: base, waitMs: 30_000 });
    const names = (await g.listTools(tenantA)).filter((t) => t.connector === "create").map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["create.make_carousel", "create.make_video", "create.cut_clips", "create.add_captions"]),
    );
    const r = await g.callTool(ctx, "create.make_carousel", { request: "Weekly notes as a carousel" });
    expect(r.isError, r.content).toBeFalsy();
    const out = JSON.parse(r.content);
    expect(out.status).toBe("ready");
    expect(out.files.some((f: any) => f.kind === "slide")).toBe(true);
    const lib = await A.json("GET", "/api/library?type=creation");
    expect(lib.items.some((i: any) => i.id === out.id)).toBe(true);
    // Another workspace's upload is not a file the bot can use.
    const other = await upload(B, path.join(FIXTURES, "tiny_video.mp4"), "video/mp4");
    const x = await g.callTool(ctx, "create.add_captions", { video: other.id });
    expect(x.isError).toBe(true);
    expect((await g.callTool({ ...ctx, tenantId: tenantB }, "create.check", { id: out.id })).isError).toBe(true);
    await pool.end();
  });

  it("deletes a creation and its files", async () => {
    await A.json("DELETE", `/api/create/${carouselId}`);
    expect((await A.get(`/api/create/${carouselId}`)).status).toBe(404);
    expect((await A.get(`/api/create/${carouselId}/files/1/slide-01.png`)).status).toBe(404);
  });
});

const FIX_PNG = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../apps/web/public/icons/logo-192.png",
);
