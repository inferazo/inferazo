import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalStorage, uploadPartKey } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter, uploads, withTenant } from "@inferazo/db";
import { processScribeNote } from "@inferazo/scribe";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Chunked, resumable uploads for Scribe (POST /api/uploads, PUT parts, complete) against `next start`: parts in any
 * order, resume, the join is byte-exact, sessions are private to their tenant and person, Cancel deletes the parts,
 * the limits (Scribe is built in: no pack needed), and the worker keeps only a video's sound (16 kHz mono) before transcribing.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(here, "../fixtures/scribe");
const MB = 1024 * 1024;
const LIMITS = "Files up to 60 minutes / 500 MB";

let A: Client;
let B: Client;
let sam: Client;
let tenantA = "";
let tenantB = "";
let app: { db: Db; pool: import("pg").Pool };
const store = () => new LocalStorage(env.STORAGE_DIR as string);
const haveFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
/**
 * 61 minutes of quiet at 6 kbit/s (about 1.4 MB). Made before the first request: ffmpeg takes ~10 s, longer than the
 * server keeps an idle keep-alive connection, and the next request on that socket was reset (ECONNRESET).
 */
let LONG = "";

beforeAll(async () => {
  if (haveFfmpeg) {
    LONG = path.join(mkdtempSync(path.join(tmpdir(), "iz-long-")), "long.ogg");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=8000:cl=mono",
      "-t",
      "3660",
      "-c:a",
      "libopus",
      "-b:a",
      "6k",
      LONG,
    ]);
  }
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@up-a.example", "Uploads A"));
  ({ c: B, tenantId: tenantB } = await newTenant(base, outbox, "bob@up-b.example", "Uploads B"));
  await A.json("POST", "/api/admin/invitations", { email: "sam@up-a.example", role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@up-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });
  app = createDb(env.DATABASE_URL as string, 2);
});

afterAll(async () => {
  await app?.pool.end();
});

const start = (c: Client, over: Record<string, unknown> = {}) =>
  c.post("/api/uploads", {
    kind: "scribe",
    filename: "consult.mp4",
    mime: "video/mp4",
    size: 1000,
    meta: { consent: "yes", title: "Room 3" },
    ...over,
  });

/** Upload a whole buffer through the API (parts in the order given, default in order) and complete it. */
async function sendAll(c: Client, bytes: Uint8Array, name: string, mime: string, order?: number[]) {
  const u = (
    await c.json(
      "POST",
      "/api/uploads",
      { kind: "scribe", filename: name, mime, size: bytes.length, meta: { consent: "yes" } },
      201,
    )
  ).upload;
  for (const n of order ?? [...Array(u.partsTotal).keys()])
    await c.json("PUT", `/api/uploads/${u.id}/parts/${n}`, bytes.subarray(n * u.partBytes, (n + 1) * u.partBytes));
  return c.json("POST", `/api/uploads/${u.id}/complete`, undefined, 201);
}

describe("chunked scribe uploads", () => {
  it("check consent, size (the plain limits) and type before anything is stored", async () => {
    expect((await start(sam, { meta: {} })).status).toBe(400);
    const big = await start(sam, { size: 501 * MB });
    expect(big.status).toBe(413);
    expect((await big.json()).error).toBe(LIMITS);
    expect((await start(sam, { filename: "notes.exe", mime: "application/x-msdownload" })).status).toBe(415);
    for (const [filename, mime] of [
      ["a.mov", "video/quicktime"],
      ["b.mkv", "video/x-matroska"],
      ["c.webm", "video/webm"],
      ["d.mp3", "audio/mpeg"],
    ])
      expect((await start(sam, { filename, mime })).status).toBe(201);
  });

  it("parts arrive out of order and after a break; the joined file is byte-for-byte the original", async () => {
    const bytes = new Uint8Array(2 * 8 * MB + 1234);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 13)) & 255;
    const u = (
      await sam.json(
        "POST",
        "/api/uploads",
        {
          kind: "scribe",
          filename: "long.m4a",
          mime: "audio/mp4",
          size: bytes.length,
          meta: { consent: "yes", title: "Long one" },
        },
        201,
      )
    ).upload;
    expect(u).toMatchObject({ partBytes: 8 * MB, partsTotal: 3, partsDone: [] });
    const part = (n: number) => bytes.subarray(n * u.partBytes, (n + 1) * u.partBytes);

    await sam.json("PUT", `/api/uploads/${u.id}/parts/2`, part(2));
    await sam.json("PUT", `/api/uploads/${u.id}/parts/0`, part(0));
    // A wrong-sized part is refused; a part number past the end too.
    expect((await sam.put(`/api/uploads/${u.id}/parts/1`, part(1).subarray(0, 100))).status).toBe(400);
    expect((await sam.put(`/api/uploads/${u.id}/parts/3`, part(2))).status).toBe(400);
    // Completing too early names the missing parts and changes nothing.
    const early = await sam.post(`/api/uploads/${u.id}/complete`);
    expect(early.status).toBe(409);
    expect((await early.json()).code).toBe("parts_missing");

    // "Reload": the browser asks what is there and sends only the rest (and a repeat of part 0 is harmless).
    expect((await sam.json("GET", `/api/uploads/${u.id}`)).upload.partsDone).toEqual([0, 2]);
    await sam.json("PUT", `/api/uploads/${u.id}/parts/0`, part(0));
    await sam.json("PUT", `/api/uploads/${u.id}/parts/1`, part(1));
    expect((await sam.json("GET", `/api/uploads/${u.id}`)).upload.partsDone).toEqual([0, 1, 2]);

    const done = await sam.json("POST", `/api/uploads/${u.id}/complete`, undefined, 201);
    expect(done.note).toMatchObject({ title: "Long one", status: "transcribing", source: "upload", hasAudio: true });
    const audio = new Uint8Array(await (await sam.get(`/api/scribe/${done.note.id}/audio`)).arrayBuffer());
    expect(audio.length).toBe(bytes.length);
    expect(Buffer.compare(Buffer.from(audio), Buffer.from(bytes))).toBe(0);
    // The parts are gone; completing again answers the same session, no second note.
    expect(await store().size(tenantA, uploadPartKey(tenantA, u.id, 0))).toBeNull();
    const again = await sam.json("POST", `/api/uploads/${u.id}/complete`, undefined, 201);
    expect(again.upload.resultId).toBe(done.note.id);
    expect((await sam.json("GET", "/api/scribe")).notes.filter((n: any) => n.title === "Long one")).toHaveLength(1);
    await sam.json("DELETE", `/api/scribe/${done.note.id}`);
  }, 120_000);

  it("a session belongs to its tenant and its person: everyone else gets 404, and RLS hides the row", async () => {
    const u = (
      await sam.json(
        "POST",
        "/api/uploads",
        { kind: "scribe", filename: "x.wav", mime: "audio/wav", size: 10, meta: { consent: "yes" } },
        201,
      )
    ).upload;
    const ten = new Uint8Array(10).fill(7);
    for (const other of [B, A]) {
      expect((await other.get(`/api/uploads/${u.id}`)).status).toBe(404);
      expect((await other.put(`/api/uploads/${u.id}/parts/0`, ten)).status).toBe(404);
      expect((await other.post(`/api/uploads/${u.id}/complete`)).status).toBe(404);
      expect((await other.del(`/api/uploads/${u.id}`)).status).toBe(404);
    }
    expect(await store().size(tenantA, uploadPartKey(tenantA, u.id, 0))).toBeNull();
    const seenByB = await withTenant(app.db, tenantB, (tx) => tx.select().from(uploads).where(eq(uploads.id, u.id)));
    expect(seenByB).toEqual([]);
    const seenByA = await withTenant(app.db, tenantA, (tx) => tx.select().from(uploads).where(eq(uploads.id, u.id)));
    expect(seenByA).toHaveLength(1);
    // B's own session is B's row, invisible to A.
    const bu = (await (await start(B)).json()).upload;
    expect((await sam.get(`/api/uploads/${bu.id}`)).status).toBe(404);
  });

  it("Cancel deletes the parts and closes the session", async () => {
    const u = (
      await sam.json(
        "POST",
        "/api/uploads",
        { kind: "scribe", filename: "y.wav", mime: "audio/wav", size: 10, meta: { consent: "yes" } },
        201,
      )
    ).upload;
    await sam.json("PUT", `/api/uploads/${u.id}/parts/0`, new Uint8Array(10));
    expect(await store().size(tenantA, uploadPartKey(tenantA, u.id, 0))).toBe(10);
    await sam.json("DELETE", `/api/uploads/${u.id}`);
    expect(await store().size(tenantA, uploadPartKey(tenantA, u.id, 0))).toBeNull();
    expect((await sam.json("GET", `/api/uploads/${u.id}`)).upload.status).toBe("aborted");
    expect((await sam.put(`/api/uploads/${u.id}/parts/0`, new Uint8Array(10))).status).toBe(409);
    expect((await sam.post(`/api/uploads/${u.id}/complete`)).status).toBe(409);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toContain("upload.cancel");
  });
});

describe("the worker keeps only a video's sound", () => {
  const deps = () => ({
    db: app.db,
    files: store(),
    stt: { url: T.stt },
    meter: new PgSpendMeter(app.db),
    model: async () => {
      throw new Error("no model in this test");
    },
  });

  it("an mp4 becomes 16 kHz mono FLAC with its length, then is transcribed (a tone)", async () => {
    const done = await sendAll(sam, readFileSync(path.join(FIX, "tiny_video.mp4")), "clip.mp4", "video/mp4", [0]);
    await processScribeNote(deps(), tenantA, done.note.id);
    const n = (await sam.json("GET", `/api/scribe/${done.note.id}`)).note;
    expect(n.mime).toBe("audio/flac");
    expect(n.filename).toBe("clip.16k.flac");
    expect(n.durationS).toBeGreaterThan(2.8);
    expect(n.durationS).toBeLessThan(3.2);
    expect(n.status).toBe("failed");
    // Whisper may hear words in a pure tone; either way the extracted sound was transcribed (or found empty).
    expect(["No speech was heard in the recording", "no model in this test"]).toContain(n.error);
    const flac = new Uint8Array(await (await sam.get(`/api/scribe/${done.note.id}/audio`)).arrayBuffer());
    expect(Buffer.from(flac.subarray(0, 4)).toString("latin1")).toBe("fLaC");
  }, 120_000);

  it("a video with no sound track fails in plain words", async () => {
    const done = await sendAll(sam, readFileSync(path.join(FIX, "no_sound.mp4")), "silent.mp4", "video/mp4");
    await processScribeNote(deps(), tenantA, done.note.id);
    const n = (await sam.json("GET", `/api/scribe/${done.note.id}`)).note;
    expect(n.status).toBe("failed");
    expect(n.error).toBe("The file has no sound track");
  }, 60_000);

  it.skipIf(!haveFfmpeg)(
    "over 60 minutes stops with the plain limits",
    async () => {
      const file = LONG;
      expect(existsSync(file)).toBe(true);
      const done = await sendAll(sam, readFileSync(file), "long.ogg", "audio/ogg");
      await processScribeNote(deps(), tenantA, done.note.id);
      const n = (await sam.json("GET", `/api/scribe/${done.note.id}`)).note;
      expect(n.status).toBe("failed");
      expect(n.error).toBe(LIMITS);
    },
    180_000,
  );
});
