import { randomBytes, randomUUID } from "node:crypto";
import { createAssetKey, loadConfig } from "@inferazo/core";
import { FONTS, PLATFORMS, STYLES, sceneHtml, slideHtml, type Template } from "@inferazo/create";
import {
  type Creation,
  type CreationInput,
  type CreationVersion,
  createAssets,
  creations,
  creationVersions,
  documents,
  logActivity,
  mediaItems,
  type Tx,
  voiceClips,
  withTenant,
} from "@inferazo/db";
import { and, count, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { createPrivacy } from "../../privacy";
import type { TenantContext } from "../context";
import { getFeature, setFeature } from "../features";
import { HttpError } from "../http";
import { resolveModel } from "../models";
import { db, files } from "../services";
import { assertTrialActive, getSettings } from "../tenants";
import { picturesAvailable, speechSource } from "./ai";
import { brandFor, type CreateFeatureConfig, createRunsHere, limitsFor, maxConcurrency } from "./config";
import { kick } from "./engine";
import { templatesForTenant } from "./templates";

/**
 * Ask → Create (docs/create.md): what the API does. Creations belong to the workspace: every member sees them (as
 * in the Library); the person who made one and admins may change, share and delete it. Every query filters by
 * tenant and runs under RLS; another workspace's ids are 404.
 */
export interface Who {
  tenantId: string;
  userId: string;
  email: string;
  role: TenantContext["role"];
}

const ID = /^[A-Za-z0-9-]{8,64}$/;
const isAdmin = (w: Pick<Who, "role">) => w.role === "owner" || w.role === "admin";

export function assertCreate(): void {
  if (!createRunsHere())
    throw new HttpError(
      403,
      loadConfig().mode === "saas"
        ? "Create is not switched on at app.inferazo.com."
        : "Create is not set up on this server yet (the render image is missing).",
      "create_off",
    );
}

async function audit(tx: Tx, w: Who, action: string, targetId: string | null, detail: Record<string, unknown> = {}) {
  await logActivity(tx, {
    tenantId: w.tenantId,
    actorId: w.userId,
    actorEmail: w.email,
    action,
    targetType: "creation",
    targetId: targetId ?? undefined,
    detail,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

const fileUrl = (c: Pick<Creation, "id">, n: number, name: string) => `/api/create/${c.id}/files/${n}/${name}`;

export function publicVersion(c: Pick<Creation, "id">, v: CreationVersion) {
  return {
    n: v.n,
    ask: v.ask,
    status: v.status,
    stage: v.stage,
    error: v.error,
    costUsd: Number(v.costUsd),
    tookS: v.tookS,
    model: v.model,
    createdAt: v.createdAt.toISOString(),
    files: v.files.map((f) => ({
      name: f.name,
      mime: f.mime,
      bytes: f.bytes,
      role: f.role,
      width: f.width ?? null,
      height: f.height ?? null,
      seconds: f.seconds ?? null,
      title: f.title ?? null,
      url: fileUrl(c, v.n, f.name),
    })),
    spec: v.spec,
  };
}

export function coverOf(c: Creation, v: CreationVersion | undefined): string | null {
  if (!v || v.status !== "ready") return null;
  const f = v.files.find((x) => x.role === "slide" || x.role === "poster") ?? null;
  return f ? fileUrl(c, v.n, f.name) : null;
}

export async function creationOf(tx: Tx, w: Who, id: string): Promise<Creation> {
  if (!ID.test(id)) throw new HttpError(404, "Not found");
  const [c] = await tx
    .select()
    .from(creations)
    .where(and(eq(creations.tenantId, w.tenantId), eq(creations.id, id)));
  if (!c) throw new HttpError(404, "Not found");
  return c;
}

function canChange(w: Who, c: Creation) {
  return isAdmin(w) || c.createdBy === w.userId;
}

export async function listCreations(w: Who, limit = 100) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(creations)
      .where(eq(creations.tenantId, w.tenantId))
      .orderBy(desc(creations.updatedAt))
      .limit(limit);
    if (!rows.length) return [];
    const vs = await tx
      .select()
      .from(creationVersions)
      .where(
        and(
          eq(creationVersions.tenantId, w.tenantId),
          inArray(
            creationVersions.creationId,
            rows.map((r) => r.id),
          ),
        ),
      );
    return rows.map((c) => {
      const mine = vs.filter((v) => v.creationId === c.id);
      const cur = mine.find((v) => v.n === c.currentVersion);
      const latest = mine.reduce<CreationVersion | undefined>((a, v) => (!a || v.n > a.n ? v : a), undefined);
      return {
        id: c.id,
        title: c.title,
        kind: c.kind,
        template: c.template,
        origin: c.origin,
        createdBy: c.createdBy,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        versions: mine.length,
        currentVersion: c.currentVersion,
        status: latest?.status ?? "queued",
        stage: latest?.stage ?? null,
        cover: coverOf(c, cur),
        costUsd: mine.reduce((a, v) => a + Number(v.costUsd), 0),
        shared: !!c.shareToken,
      };
    });
  });
}

export async function getCreation(w: Who, id: string) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const c = await creationOf(tx, w, id);
    const vs = await tx
      .select()
      .from(creationVersions)
      .where(and(eq(creationVersions.tenantId, w.tenantId), eq(creationVersions.creationId, id)))
      .orderBy(desc(creationVersions.n));
    return {
      id: c.id,
      title: c.title,
      kind: c.kind,
      template: c.template,
      inputs: c.inputs,
      options: c.options,
      origin: c.origin,
      createdBy: c.createdBy,
      createdAt: c.createdAt.toISOString(),
      currentVersion: c.currentVersion,
      share: c.shareToken ? `/share/create/${c.shareToken}` : null,
      canChange: canChange(w, c),
      versions: vs.map((v) => publicVersion(c, v)),
    };
  });
}

/** One finished file: the storage key and its type, for the file route. */
export async function creationFile(w: Who, id: string, n: number, name: string) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const c = await creationOf(tx, w, id);
    return fileOf(tx, c, n, name);
  });
}

async function fileOf(tx: Tx, c: Creation, n: number, name: string) {
  const [v] = await tx
    .select()
    .from(creationVersions)
    .where(
      and(eq(creationVersions.tenantId, c.tenantId), eq(creationVersions.creationId, c.id), eq(creationVersions.n, n)),
    );
  const f = v?.status === "ready" ? v.files.find((x) => x.name === name) : undefined;
  if (!f) throw new HttpError(404, "Not found");
  return {
    key: f.key,
    mime: f.mime,
    name: `${
      c.title
        .replace(/[^\w -]+/g, "")
        .trim()
        .slice(0, 50) || "creation"
    }-${f.name}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Starting, changing, restoring, deleting

export interface StartInput {
  template?: unknown;
  request?: unknown;
  size?: unknown;
  style?: unknown;
  platform?: unknown;
  captions?: unknown;
  narration?: unknown;
  voice?: unknown;
  /** Index into inputs of an attached sound to play under a video. */
  sound?: unknown;
  inputs?: unknown;
}

const MAX_REQUEST = 4000;
const MAX_INPUTS = 20;

async function resolveInputs(tx: Tx, w: Who, raw: unknown): Promise<CreationInput[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_INPUTS) throw new HttpError(400, `Attach up to ${MAX_INPUTS} files`);
  const out: CreationInput[] = [];
  for (const [i, r] of raw.entries()) {
    const source = String((r as Record<string, unknown>)?.source ?? "");
    const ref = String((r as Record<string, unknown>)?.id ?? "");
    if (!ID.test(ref)) throw new HttpError(400, "Unknown attachment");
    const id = `in${i + 1}`;
    if (source === "asset") {
      const [a] = await tx
        .select()
        .from(createAssets)
        .where(and(eq(createAssets.tenantId, w.tenantId), eq(createAssets.id, ref)));
      if (!a) throw new HttpError(400, "Unknown attachment");
      out.push({ id, source, ref, kind: a.kind as CreationInput["kind"], name: a.name });
    } else if (source === "media") {
      const [m] = await tx
        .select()
        .from(mediaItems)
        .where(and(eq(mediaItems.tenantId, w.tenantId), eq(mediaItems.id, ref)));
      if (!m || m.status !== "ready") throw new HttpError(400, "Unknown attachment");
      out.push({ id, source, ref, kind: m.kind === "video" ? "video" : "image", name: m.prompt.slice(0, 80) });
    } else if (source === "voice") {
      const [v] = await tx
        .select()
        .from(voiceClips)
        .where(and(eq(voiceClips.tenantId, w.tenantId), eq(voiceClips.id, ref)));
      if (!v || v.status !== "ready") throw new HttpError(400, "Unknown attachment");
      out.push({ id, source, ref, kind: "audio", name: v.title });
    } else if (source === "document") {
      const [d] = await tx
        .select()
        .from(documents)
        .where(and(eq(documents.tenantId, w.tenantId), eq(documents.id, ref)));
      if (!d) throw new HttpError(400, "Unknown attachment");
      out.push({ id, source, ref, kind: "text", name: d.filename });
    } else throw new HttpError(400, "Unknown attachment");
  }
  return out;
}

function cleanOptions(t: Template, b: StartInput, inputs: CreationInput[]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  const size = b.size === undefined ? t.defaults.size : String(b.size);
  if (!t.sizes.some((s) => s.id === size)) throw new HttpError(400, `Pick one of the sizes for ${t.name}`);
  o.size = size;
  if (b.style !== undefined) {
    if (!(STYLES as readonly string[]).includes(String(b.style))) throw new HttpError(400, "Pick a style");
    o.style = String(b.style);
  }
  if (t.kind === "carousel") {
    const p = b.platform === undefined ? (t.defaults.platform ?? "linkedin") : String(b.platform);
    if (!(PLATFORMS as readonly string[]).includes(p)) throw new HttpError(400, "Pick LinkedIn, Instagram or X");
    o.platform = p;
  }
  if (t.kind === "video" || t.kind === "clips")
    o.captions = b.captions === undefined ? (t.defaults.captions ?? true) : b.captions === true;
  if (t.kind === "video") {
    o.narration = b.narration === undefined ? (t.defaults.narration ?? false) : b.narration === true;
    if (b.voice !== undefined) {
      if (!/^[\w.:-]{1,80}$/.test(String(b.voice))) throw new HttpError(400, "Pick a voice");
      o.voice = String(b.voice);
    }
    if (b.sound !== undefined && b.sound !== null && b.sound !== "") {
      const s = inputs.find((i) => i.id === String(b.sound));
      if (!s || s.kind !== "audio") throw new HttpError(400, "The sound must be one of the attached sounds");
      o.sound = s.id;
    }
  }
  if (t.kind === "captions") {
    o.style = ["bold", "clean", "boxed"].includes(String(b.style)) ? String(b.style) : "bold";
    o.position = "bottom";
  }
  return o;
}

async function assertUnderDaily(tx: Tx, w: Who) {
  const limits = await limitsFor(tx, w.tenantId);
  if (!limits.perDay) return;
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const [r] = await tx
    .select({ n: count() })
    .from(creationVersions)
    .where(
      and(
        eq(creationVersions.tenantId, w.tenantId),
        ne(creationVersions.status, "failed"),
        gte(creationVersions.createdAt, since),
      ),
    );
  if ((r?.n ?? 0) >= limits.perDay)
    throw new HttpError(
      429,
      `app.inferazo.com allows ${limits.perDay} drafts and changes a day per workspace, and today's are used. Try again tomorrow (UTC).`,
      "daily_limit",
    );
}

export async function startCreation(w: Who, b: StartInput, o: { origin?: "app" | "bot" | "api"; botId?: string } = {}) {
  assertCreate();
  const templates = await templatesForTenant(w.tenantId);
  const t = templates.find((x) => x.id === String(b.template ?? ""));
  if (!t) throw new HttpError(400, "Pick what to make");
  const request = String(b.request ?? "").trim();
  if (t.kind !== "captions" && !request) throw new HttpError(400, "Say what you want in a sentence or two");
  if (request.length > MAX_REQUEST) throw new HttpError(400, `Up to ${MAX_REQUEST} characters`);
  const id = randomUUID();
  await withTenant(db(), w.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, w.tenantId));
    await assertUnderDaily(tx, w);
    const inputs = await resolveInputs(tx, w, b.inputs);
    if (t.needs === "images" && !inputs.some((i) => i.kind === "image"))
      throw new HttpError(400, `${t.name} needs at least one picture or screenshot attached`);
    if (t.needs === "video" && !inputs.some((i) => i.kind === "video" && i.source === "asset"))
      throw new HttpError(400, `${t.name} needs a video or recording uploaded here`);
    const options = cleanOptions(t, b, inputs);
    await tx.insert(creations).values({
      id,
      tenantId: w.tenantId,
      template: t.id,
      kind: t.kind,
      title: (request || t.name).slice(0, 80),
      inputs,
      options,
      origin: o.origin ?? "app",
      botId: o.botId ?? null,
      createdBy: w.userId,
    });
    await tx.insert(creationVersions).values({
      id: randomUUID(),
      tenantId: w.tenantId,
      creationId: id,
      n: 1,
      ask: request || "Add captions",
      status: "queued",
      stage: "Waiting for a free slot",
      createdBy: w.userId,
    });
    await audit(tx, w, "create.start", id, {
      template: t.id,
      kind: t.kind,
      inputs: inputs.length,
      origin: o.origin ?? "app",
    });
  });
  kick();
  return { id };
}

/** "Change by asking": a new version from the shown one plus the request. Older versions stay restorable. */
export async function changeCreation(w: Who, id: string, ask: unknown) {
  assertCreate();
  const text = String(ask ?? "").trim();
  if (!text) throw new HttpError(400, "Say what to change");
  if (text.length > MAX_REQUEST) throw new HttpError(400, `Up to ${MAX_REQUEST} characters`);
  const n = await withTenant(db(), w.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, w.tenantId));
    const c = await creationOf(tx, w, id);
    if (!canChange(w, c))
      throw new HttpError(403, "Only the person who made it or an admin can change it", "forbidden");
    const busy = await tx
      .select({ n: count() })
      .from(creationVersions)
      .where(
        and(
          eq(creationVersions.tenantId, w.tenantId),
          eq(creationVersions.creationId, id),
          inArray(creationVersions.status, ["queued", "drafting", "rendering"]),
        ),
      );
    if ((busy[0]?.n ?? 0) > 0) throw new HttpError(409, "Wait for the version being made to finish", "busy");
    await assertUnderDaily(tx, w);
    const [last] = await tx
      .select({ n: sql<number>`max(${creationVersions.n})` })
      .from(creationVersions)
      .where(and(eq(creationVersions.tenantId, w.tenantId), eq(creationVersions.creationId, id)));
    const n = Number(last?.n ?? 0) + 1;
    await tx.insert(creationVersions).values({
      id: randomUUID(),
      tenantId: w.tenantId,
      creationId: id,
      n,
      ask: text,
      status: "queued",
      stage: "Waiting for a free slot",
      createdBy: w.userId,
    });
    await tx
      .update(creations)
      .set({ updatedAt: new Date() })
      .where(and(eq(creations.tenantId, w.tenantId), eq(creations.id, id)));
    await audit(tx, w, "create.change", id, { version: n });
    return n;
  });
  kick();
  return { n };
}

export async function restoreVersion(w: Who, id: string, n: number) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const c = await creationOf(tx, w, id);
    if (!canChange(w, c))
      throw new HttpError(403, "Only the person who made it or an admin can change it", "forbidden");
    const [v] = await tx
      .select()
      .from(creationVersions)
      .where(
        and(eq(creationVersions.tenantId, w.tenantId), eq(creationVersions.creationId, id), eq(creationVersions.n, n)),
      );
    if (!v || v.status !== "ready") throw new HttpError(400, "Only a finished version can be restored");
    await tx
      .update(creations)
      .set({
        currentVersion: n,
        title: String((v.spec as { title?: string } | null)?.title ?? c.title),
        updatedAt: new Date(),
      })
      .where(and(eq(creations.tenantId, w.tenantId), eq(creations.id, id)));
    await audit(tx, w, "create.restore", id, { version: n });
    return { currentVersion: n };
  });
}

export async function deleteCreation(w: Who, id: string) {
  const key = await withTenant(db(), w.tenantId, async (tx) => {
    const c = await creationOf(tx, w, id);
    if (!canChange(w, c))
      throw new HttpError(403, "Only the person who made it or an admin can delete it", "forbidden");
    await tx
      .delete(creationVersions)
      .where(and(eq(creationVersions.tenantId, w.tenantId), eq(creationVersions.creationId, id)));
    await tx.delete(creations).where(and(eq(creations.tenantId, w.tenantId), eq(creations.id, id)));
    await audit(tx, w, "create.delete", id, { title: c.title });
    return `tenants/${w.tenantId}/create/${id}/x`;
  });
  // Removes the creation's whole folder (every version's files).
  await files()
    .delete(w.tenantId, key)
    .catch(() => {});
  return { ok: true };
}

/** Share by link (read-only page with the files), like report pages; off removes the link. */
export async function setShare(w: Who, id: string, on: boolean) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const c = await creationOf(tx, w, id);
    if (!canChange(w, c)) throw new HttpError(403, "Only the person who made it or an admin can share it", "forbidden");
    const token = on ? (c.shareToken ?? randomBytes(24).toString("base64url")) : null;
    await tx
      .update(creations)
      .set({ shareToken: token })
      .where(and(eq(creations.tenantId, w.tenantId), eq(creations.id, id)));
    await audit(tx, w, on ? "create.share" : "create.unshare", id);
    return { share: token ? `/share/create/${token}` : null };
  });
}

/** The public, read-only view of a shared creation: its shown version's files. */
export async function sharedCreation(token: string) {
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(token)) return null;
  const r = await db().execute(sql`SELECT * FROM creation_by_share(${token})`);
  const row = (r as unknown as { rows: { tenant_id: string; id: string }[] }).rows[0];
  if (!row) return null;
  return withTenant(db(), row.tenant_id, async (tx) => {
    const [c] = await tx
      .select()
      .from(creations)
      .where(and(eq(creations.tenantId, row.tenant_id), eq(creations.id, row.id)));
    if (!c || c.shareToken !== token) return null;
    const [v] = await tx
      .select()
      .from(creationVersions)
      .where(
        and(
          eq(creationVersions.tenantId, c.tenantId),
          eq(creationVersions.creationId, c.id),
          eq(creationVersions.n, c.currentVersion),
        ),
      );
    if (!v || v.status !== "ready") return { title: c.title, kind: c.kind, files: [], tenantId: c.tenantId };
    return {
      title: c.title,
      kind: c.kind,
      tenantId: c.tenantId,
      files: v.files.map((f) => ({
        name: f.name,
        mime: f.mime,
        role: f.role,
        title: f.title ?? null,
        width: f.width ?? null,
        height: f.height ?? null,
        url: `/share/create/${token}/${f.name}`,
      })),
    };
  });
}

export async function sharedFile(token: string, name: string) {
  const s = await sharedCreation(token);
  if (!s) return null;
  const r = await db().execute(sql`SELECT * FROM creation_by_share(${token})`);
  const row = (r as unknown as { rows: { tenant_id: string; id: string }[] }).rows[0];
  if (!row) return null;
  return withTenant(db(), row.tenant_id, async (tx) => {
    const [c] = await tx
      .select()
      .from(creations)
      .where(and(eq(creations.tenantId, row.tenant_id), eq(creations.id, row.id)));
    if (!c) return null;
    const f = await fileOf(tx, c, c.currentVersion, name).catch(() => null);
    return f ? { ...f, tenantId: c.tenantId } : null;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Uploads for Create

const KINDS: [RegExp, "image" | "video" | "audio"][] = [
  [/^image\/(png|jpeg|webp|gif)$/, "image"],
  [/^video\/(mp4|quicktime|webm)$/, "video"],
  [/^audio\/(mpeg|mp3|wav|x-wav|wave|mp4|x-m4a|ogg|flac|aac)$/, "audio"],
];

export function assetKind(mime: string): "image" | "video" | "audio" | null {
  return KINDS.find(([re]) => re.test(mime))?.[1] ?? null;
}

export function safeAssetName(name: string): string {
  return (name.split(/[\\/]/).pop() ?? "file").replace(/[^\w.\- ()]+/g, "_").slice(0, 120) || "file";
}

/** Single-request upload (pictures, logos, short clips); recordings over 45 MB go through the chunked uploads API. */
export async function uploadAsset(w: Who, file: unknown) {
  assertCreate();
  if (!(file instanceof File) || file.size === 0) throw new HttpError(400, "Choose a file");
  if (file.size > 45 * 1024 * 1024)
    throw new HttpError(413, "Files over 45 MB upload in parts: use the upload button on the page");
  const kind = assetKind(file.type);
  if (!kind) throw new HttpError(415, "Pictures (PNG, JPEG, WebP), videos (MP4, MOV, WebM) or sounds (MP3, WAV, M4A)");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return saveAsset(w, { name: safeAssetName(file.name), mime: file.type, bytes });
}

export async function saveAsset(w: Who, a: { name: string; mime: string; bytes: Uint8Array }) {
  const kind = assetKind(a.mime);
  if (!kind) throw new HttpError(415, "That kind of file can't be used here");
  const id = randomUUID();
  const key = createAssetKey(w.tenantId, id);
  await files().put(w.tenantId, key, a.bytes);
  await recordAsset(w, { id, key, kind, name: a.name, mime: a.mime, bytes: a.bytes.length });
  return { id, kind, name: a.name, bytes: a.bytes.length };
}

export async function recordAsset(
  w: Who,
  a: { id: string; key: string; kind: "image" | "video" | "audio"; name: string; mime: string; bytes: number },
) {
  await withTenant(db(), w.tenantId, async (tx) => {
    await tx.insert(createAssets).values({
      id: a.id,
      tenantId: w.tenantId,
      kind: a.kind,
      name: a.name,
      mime: a.mime,
      bytes: a.bytes,
      storageKey: a.key,
      meta: imageMeta(a),
      createdBy: w.userId,
    });
    await audit(tx, w, "create.upload", a.id, { kind: a.kind, size: a.bytes });
  });
}

function imageMeta(_a: { kind: string }): Record<string, unknown> {
  return {};
}

export async function listAssets(w: Who) {
  return withTenant(db(), w.tenantId, async (tx) =>
    (
      await tx
        .select()
        .from(createAssets)
        .where(eq(createAssets.tenantId, w.tenantId))
        .orderBy(desc(createAssets.createdAt))
        .limit(200)
    ).map((a) => ({
      id: a.id,
      kind: a.kind,
      name: a.name,
      bytes: a.bytes,
      createdAt: a.createdAt.toISOString(),
      url: `/api/create/assets/${a.id}`,
    })),
  );
}

export async function assetFile(w: Who, id: string) {
  if (!ID.test(id)) throw new HttpError(404, "Not found");
  const [a] = await withTenant(db(), w.tenantId, (tx) =>
    tx
      .select()
      .from(createAssets)
      .where(and(eq(createAssets.tenantId, w.tenantId), eq(createAssets.id, id))),
  );
  if (!a) throw new HttpError(404, "Not found");
  return a;
}

// ---------------------------------------------------------------------------------------------------------------
// Overview, brand and admin settings

export async function createOverview(ctx: TenantContext) {
  const w: Who = ctx;
  const runs = createRunsHere();
  const mode = loadConfig().mode;
  const templates = await templatesForTenant(ctx.tenantId);
  const { brand, limits, usedToday, model } = await withTenant(db(), ctx.tenantId, async (tx) => {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const [u] = await tx
      .select({ n: count() })
      .from(creationVersions)
      .where(
        and(
          eq(creationVersions.tenantId, ctx.tenantId),
          ne(creationVersions.status, "failed"),
          gte(creationVersions.createdAt, since),
        ),
      );
    return {
      brand: await brandFor(tx, ctx.tenantId),
      limits: await limitsFor(tx, ctx.tenantId),
      usedToday: u?.n ?? 0,
      model: await resolveModel(tx, ctx.tenantId, await getSettings(tx, ctx.tenantId), "ask").catch(() => null),
    };
  });
  const speech = runs ? await speechSource(w).catch(() => null) : null;
  return {
    runsHere: runs,
    mode,
    admin: isAdmin(w),
    privacy: createPrivacy(mode, {
      model: model?.model,
      cloud: mode === "onprem" && !!model?.metered,
      narration: !!speech,
      pictures: picturesAvailable(),
    }),
    templates: templates.map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      description: t.description,
      needs: t.needs,
      takesDocuments: t.takesDocuments,
      defaults: t.defaults,
      sizes: t.sizes,
      preview: previewHtml(t, brand),
      pack: t.pack ?? null,
    })),
    brand: { ...brand, logoUrl: brand.logoAssetId ? `/api/create/assets/${brand.logoAssetId}` : null },
    fonts: FONTS,
    styles: STYLES,
    limits: { ...limits, usedToday },
    narration: speech ? { voices: speech.voices } : null,
    pictures: limits.pictures && picturesAvailable(),
    items: runs ? await listCreations(w, 60) : [],
  };
}

/** The card's preview: the sample's first slide or scene, in the workspace's brand (no pictures, no scripts). */
export function previewHtml(t: Template, brand: { colors: [string, string]; font: string }): string | null {
  const b = { colors: brand.colors, font: brand.font } as Parameters<typeof slideHtml>[2];
  try {
    if (t.sample?.kind === "carousel") return slideHtml(t.sample, 0, b, { assets: {} });
    if (t.sample?.kind === "video") return sceneHtml(t.sample, 0, b, { assets: {} });
  } catch {}
  return null;
}

export async function saveBrand(ctx: TenantContext, b: Record<string, unknown>) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can change the brand", "forbidden");
  const colors = Array.isArray(b.colors) ? b.colors.map(String) : null;
  if (!colors || colors.length !== 2 || !colors.every((c) => /^#[0-9a-fA-F]{6}$/.test(c)))
    throw new HttpError(400, "Two colours, like #1f3a5f");
  if (!(FONTS as readonly string[]).includes(String(b.font))) throw new HttpError(400, "Pick one of the fonts");
  let logoAssetId: string | null = null;
  if (b.logoAssetId) {
    const a = await assetFile(ctx, String(b.logoAssetId));
    if (a.kind !== "image") throw new HttpError(400, "The logo must be a picture");
    logoAssetId = a.id;
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(tx, ctx.tenantId, "brand", { colors, font: String(b.font), logoAssetId }, ctx.userId);
    await audit(tx, ctx, "admin.create_brand_change", null, {
      colors: colors.join(" "),
      font: String(b.font),
      logo: !!logoAssetId,
    });
  });
  return { ok: true };
}

export async function saveCreateSettings(ctx: TenantContext, b: Record<string, unknown>) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  const conf: CreateFeatureConfig = {};
  if (b.concurrency !== undefined) {
    const n = Math.floor(Number(b.concurrency));
    if (!(n >= 1 && n <= maxConcurrency())) throw new HttpError(400, `Renders at once: 1 to ${maxConcurrency()}`);
    if (loadConfig().mode === "saas" && n !== 1) throw new HttpError(400, "app.inferazo.com makes one at a time");
    conf.concurrency = n;
  }
  if (b.narration !== undefined) conf.narration = b.narration === true;
  if (b.pictures !== undefined) conf.pictures = b.pictures === true;
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(tx, ctx.tenantId, "create", conf, ctx.userId);
    await audit(tx, ctx, "admin.create_settings", null, conf as Record<string, unknown>);
  });
  return withTenant(db(), ctx.tenantId, async (tx) => ({
    config: (await getFeature<CreateFeatureConfig>(tx, ctx.tenantId, "create")).config,
  }));
}
