import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalStorage, scribeLiveChunkKey } from "@inferazo/core";
import { createDb, type Db, scribeLiveSessions, withTenant } from "@inferazo/db";
import { deleteExpiredLiveSessions } from "@inferazo/scribe";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Scribe "Record now" sent in pieces while it records (/api/scribe/live) against `next start` and the stack's real
 * speech service: consent first, pieces in any order and again after a dropped connection, finish names what is
 * missing, the joined audio is byte-for-byte the recording, a lost tab's recording becomes a note from what arrived,
 * the live clip is transcribed and never stored, sessions are private to their person and tenant, and abandoned
 * sessions are cleaned up.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const here = path.dirname(fileURLToPath(import.meta.url));
const CLIP = new Uint8Array(readFileSync(path.resolve(here, "../fixtures/scribe/s00_sore_throat.webm")));

let A: Client;
let B: Client;
let sam: Client;
let tenantA = "";
let tenantB = "";
let app: { db: Db; pool: import("pg").Pool };
const store = () => new LocalStorage(env.STORAGE_DIR as string);

/** The recording cut the way a recorder hands it over: pieces of `size` bytes, in order. */
function pieces(size: number) {
  const out: Uint8Array[] = [];
  for (let i = 0; i < CLIP.length; i += size) out.push(CLIP.subarray(i, i + size));
  return out;
}

const begin = async (c: Client, over: Record<string, unknown> = {}) =>
  (await c.json("POST", "/api/scribe/live", { consent: true, mime: "audio/webm;codecs=opus", ...over }, 201)).session;

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@live-a.example", "Live A"));
  ({ c: B, tenantId: tenantB } = await newTenant(base, outbox, "bob@live-b.example", "Live B"));
  await A.json("POST", "/api/admin/invitations", { email: "sam@live-a.example", role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@live-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });
  app = createDb(env.DATABASE_URL as string, 2);
});

afterAll(async () => {
  await app?.pool.end();
});

describe("scribe record now, sent while recording", () => {
  it("needs consent and a recording format; the consent is in the activity log", async () => {
    expect((await sam.post("/api/scribe/live", { mime: "audio/webm" })).status).toBe(400);
    expect((await sam.post("/api/scribe/live", { consent: true, mime: "text/plain" })).status).toBe(415);
    const s = await begin(sam, { title: "Board room" });
    expect(s).toMatchObject({ title: "Board room", status: "open", received: [], mime: "audio/webm" });
    const acts = (await A.json("GET", "/api/activity")).activity;
    expect(acts.find((x: any) => x.action === "scribe.live_start")).toBeTruthy();
    await sam.json("DELETE", `/api/scribe/live/${s.id}`);
  });

  it("pieces arrive out of order and again after a drop; finish names what is missing; the audio is exact", async () => {
    const parts = pieces(40_000);
    expect(parts.length).toBeGreaterThan(3);
    const s = await begin(sam, { title: "Dropped link" });
    const put = (n: number) => sam.json("PUT", `/api/scribe/live/${s.id}/pieces/${n}`, parts[n]);
    await put(0);
    await put(2);
    // The same piece again (a retry whose first answer was lost) is counted once.
    await put(2);
    const mid = (await sam.json("GET", `/api/scribe/live/${s.id}`)).session;
    expect(mid.received).toEqual([0, 2]);
    expect(mid.bytes).toBe(parts[0]!.length + parts[2]!.length);
    // Stop while pieces are still missing: nothing is written, the missing ones are named.
    const early = await sam.post(`/api/scribe/live/${s.id}/finish`, { count: parts.length });
    expect(early.status).toBe(409);
    const body = await early.json();
    expect(body.code).toBe("missing");
    expect(body.missing).toEqual([...parts.keys()].filter((n) => n !== 0 && n !== 2));
    expect((await sam.put(`/api/scribe/live/${s.id}/pieces/x`, parts[1])).status).toBe(400);
    expect((await sam.put(`/api/scribe/live/${s.id}/pieces/1`, new Uint8Array(0))).status).toBe(400);
    for (const n of body.missing) await put(n);
    const done = await sam.json("POST", `/api/scribe/live/${s.id}/finish`, { count: parts.length }, 201);
    expect(done).toMatchObject({ pieces: parts.length, complete: true });
    expect(done.note).toMatchObject({ title: "Dropped link", source: "record", hasAudio: true });
    const audio = new Uint8Array(await (await sam.get(`/api/scribe/${done.note.id}/audio`)).arrayBuffer());
    expect(Buffer.compare(Buffer.from(audio), Buffer.from(CLIP))).toBe(0);
    // The pieces are gone, the session is closed: no second note, no more pieces.
    expect(await store().size(tenantA, scribeLiveChunkKey(tenantA, s.id, 0))).toBeNull();
    expect((await sam.post(`/api/scribe/live/${s.id}/finish`, { count: parts.length })).status).toBe(409);
    expect((await sam.put(`/api/scribe/live/${s.id}/pieces/0`, parts[0])).status).toBe(409);
    expect((await sam.json("GET", "/api/scribe/live")).sessions.map((x: any) => x.id)).not.toContain(s.id);
    await sam.json("DELETE", `/api/scribe/${done.note.id}`);
  }, 120_000);

  it("a lost tab: the recording is listed, and a note is written from what arrived", async () => {
    const parts = pieces(40_000);
    const s = await begin(sam, { title: "Phone died" });
    await sam.json("PUT", `/api/scribe/live/${s.id}/pieces/0`, parts[0]);
    await sam.json("PUT", `/api/scribe/live/${s.id}/pieces/1`, parts[1]);
    const open = (await sam.json("GET", "/api/scribe/live")).sessions;
    expect(open.find((x: any) => x.id === s.id)).toMatchObject({ title: "Phone died", received: [0, 1] });
    const done = await sam.json("POST", `/api/scribe/live/${s.id}/finish`, {}, 201);
    expect(done).toMatchObject({ pieces: 2, complete: false });
    const audio = new Uint8Array(await (await sam.get(`/api/scribe/${done.note.id}/audio`)).arrayBuffer());
    expect(audio.length).toBe(parts[0]!.length + parts[1]!.length);
    await sam.json("DELETE", `/api/scribe/${done.note.id}`);
    // Nothing recorded: no note.
    const empty = await begin(sam);
    expect((await sam.post(`/api/scribe/live/${empty.id}/finish`, {})).status).toBe(400);
    await sam.json("DELETE", `/api/scribe/live/${empty.id}`);
  }, 60_000);

  it("the live clip is transcribed and not stored; a clip the speech service can't read switches it off", async () => {
    const s = await begin(sam);
    expect(s.liveTranscript).toBe(true);
    const r = await sam.json("POST", `/api/scribe/live/${s.id}/preview?n=0&seconds=50`, CLIP);
    expect(r.text.toLowerCase()).toMatch(/throat|sore|days|fever/);
    // Slower than real time means off (with the reason); faster means it stays on.
    expect(Boolean(r.liveOff)).toBe(r.ms > 50_000);
    const after = (await sam.json("GET", `/api/scribe/live/${s.id}`)).session;
    expect(after.liveText).toBe(r.text);
    expect(after.received).toEqual([]);
    expect(await store().size(tenantA, scribeLiveChunkKey(tenantA, s.id, 0))).toBeNull();
    const bad = await sam.json("POST", `/api/scribe/live/${s.id}/preview?n=1&seconds=20`, new Uint8Array(900).fill(3));
    if (!r.liveOff) {
      expect(bad.liveTranscript).toBe(false);
      expect(bad.liveOff).toContain("The full note is still written");
    }
    const off = await sam.json("POST", `/api/scribe/live/${s.id}/preview?n=2&seconds=20`, CLIP);
    expect(off).toMatchObject({ text: "", liveTranscript: false });
    await sam.json("DELETE", `/api/scribe/live/${s.id}`);
  }, 180_000);

  it("a recording belongs to its person and tenant: everyone else gets 404 and RLS hides the row", async () => {
    const s = await begin(sam);
    const bit = new Uint8Array(600).fill(1);
    await sam.json("PUT", `/api/scribe/live/${s.id}/pieces/0`, bit);
    for (const other of [B, A]) {
      expect((await other.get(`/api/scribe/live/${s.id}`)).status).toBe(404);
      expect((await other.put(`/api/scribe/live/${s.id}/pieces/1`, bit)).status).toBe(404);
      expect((await other.post(`/api/scribe/live/${s.id}/preview?n=0&seconds=20`, bit)).status).toBe(404);
      expect((await other.post(`/api/scribe/live/${s.id}/finish`, {})).status).toBe(404);
      expect((await other.del(`/api/scribe/live/${s.id}`)).status).toBe(404);
      expect((await other.json("GET", "/api/scribe/live")).sessions).toEqual([]);
    }
    const q = (t: string) =>
      withTenant(app.db, t, (tx) => tx.select().from(scribeLiveSessions).where(eq(scribeLiveSessions.id, s.id)));
    expect(await q(tenantB)).toEqual([]);
    expect(await q(tenantA)).toHaveLength(1);
    // Throwing it away deletes the pieces at once.
    await sam.json("DELETE", `/api/scribe/live/${s.id}`);
    expect(await store().size(tenantA, scribeLiveChunkKey(tenantA, s.id, 0))).toBeNull();
    expect((await sam.put(`/api/scribe/live/${s.id}/pieces/1`, bit)).status).toBe(409);
  });

  it("a recording left open for a day is cleaned up by the worker's nightly pass", async () => {
    const s = await begin(sam);
    await sam.json("PUT", `/api/scribe/live/${s.id}/pieces/0`, new Uint8Array(600).fill(1));
    const due = () => app.db.execute<{ id: string; tenant_id: string }>(sql`select * from expired_live_sessions()`);
    expect((await due()).rows.map((r) => r.id)).not.toContain(s.id);
    await withTenant(app.db, tenantA, (tx) =>
      tx
        .update(scribeLiveSessions)
        .set({ updatedAt: new Date(Date.now() - 25 * 3600_000) })
        .where(eq(scribeLiveSessions.id, s.id)),
    );
    const rows = (await due()).rows.filter((r) => r.id === s.id);
    expect(rows).toEqual([{ id: s.id, tenant_id: tenantA }]);
    await deleteExpiredLiveSessions({ db: app.db, files: store() }, rows);
    expect(await store().size(tenantA, scribeLiveChunkKey(tenantA, s.id, 0))).toBeNull();
    expect((await sam.json("GET", `/api/scribe/live/${s.id}`)).session.status).toBe("discarded");
  });
});
