/**
 * Chunked, resumable uploads (one helper and API for every big file): the browser asks for an upload session, sends
 * the file in parts of PART_BYTES (8 MB, far under the reverse proxy's 50 MB body limit), in any order and again
 * after a dropped connection, then asks for it to be completed. Parts sit under the tenant's storage prefix
 * (tenants/<id>/uploads/<upload>/part-N); completing joins them in order into the file's final key and hands it to
 * the kind's finisher (a scribe note). Sessions are tenant rows under RLS and belong to the person who started them.
 *
 * Kinds today: "scribe" (recordings and videos up to 500 MB) and "file" (Library files: a person's upload, or a file
 * an agent computer downloaded and a person saved; up to 20 GB on an install, 500 MB in the trial, within the
 * workspace's Library quota), and "create" (recordings, videos and pictures for Ask → Create, up
 * to 500 MB). Documents (25 MB) and Voice samples (10 MB) are far below the 50 MB wall and keep their
 * single-request uploads; a new kind registers a spec here.
 */
import { createAssetKey, scribeAudioKey, tenantPrefix, uploadPartKey } from "@inferazo/core";
import { logActivity, type Tx, uploads, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { assertId } from "./bots";
import type { TenantContext } from "./context";
import { assertCreate, assetKind, recordAsset, safeAssetName } from "./create/service";
import { safeFilename } from "./documents";
import { HttpError, notFound } from "./http";
import {
  assertCanAddRecording,
  checkRecording,
  checkTemplate,
  createScribeNote,
  noteTitle,
  publicNote,
} from "./scribe";
import { db, files } from "./services";

export const PART_BYTES = 8 * 1024 * 1024;
export const UPLOAD_TTL_MS = 24 * 3_600_000;

type Upload = typeof uploads.$inferSelect;

interface KindSpec {
  /** Check the file (name, type, size, meta) before anything is stored; returns the cleaned name and type. */
  start(
    ctx: TenantContext,
    i: { filename: string; mime: string; size: number; meta: Record<string, unknown> },
  ): Promise<{
    filename: string;
    mime: string;
    meta: Record<string, unknown>;
  }>;
  /** Where the joined file goes, for a new result id. */
  key(tenantId: string, resultId: string): string;
  /** Make the result from the joined file; returns what the API answers. */
  finish(ctx: TenantContext, u: Upload, resultId: string): Promise<Record<string, unknown>>;
}

const KINDS: Record<string, KindSpec> = {
  file: {
    async start(ctx, i) {
      const { assertLibraryRoom, libraryFileMaxBytes } = await import("./computer-files");
      const { fileTypeOf, FILE_TYPES } = await import("@inferazo/desk/file-types");
      const max = libraryFileMaxBytes(process.env.INFERAZO_MODE === "saas");
      if (i.size < 1) throw new HttpError(400, "The file is empty");
      if (i.size > max) throw new HttpError(413, `Library files up to ${Math.round(max / 1024 ** 3) || 0.5} GB here`);
      const type = fileTypeOf(i.filename, i.mime);
      if (!type)
        throw new HttpError(
          400,
          "The Library takes PDF, CSV, Excel, Word, text, PNG, JPEG, ZIP, DICOM and NIfTI files",
        );
      await assertLibraryRoom(ctx.tenantId, i.size);
      const sessionId = typeof i.meta.sessionId === "string" ? i.meta.sessionId : null;
      return {
        filename: i.filename,
        mime: FILE_TYPES.find((t) => t.id === type)?.mime[0] ?? "application/octet-stream",
        meta: { source: i.meta.source === "computer" && sessionId ? "computer" : "upload", sessionId },
      };
    },
    key: (tenantId, resultId) => `${tenantPrefix(tenantId)}/library/${resultId}/file`,
    async finish(ctx, u, resultId) {
      const { createLibraryFile } = await import("./computer-files");
      const f = await createLibraryFile(ctx, {
        id: resultId,
        name: u.filename,
        mime: u.mime,
        bytes: u.sizeBytes,
        source: String(u.meta.source ?? "upload"),
        sessionId: typeof u.meta.sessionId === "string" ? u.meta.sessionId : null,
      });
      return { file: { id: f.id, name: f.name, bytes: f.bytes, type: f.type } };
    },
  },
  scribe: {
    async start(ctx, i) {
      const r = checkRecording({ ...i, consent: i.meta.consent });
      await assertCanAddRecording(ctx);
      const template = await checkTemplate(ctx, i.meta.template);
      return {
        ...r,
        meta: {
          template: template.id,
          title: noteTitle(i.meta.title),
          source: i.meta.source === "record" ? "record" : "upload",
          consent: "yes",
        },
      };
    },
    key: scribeAudioKey,
    async finish(ctx, u, resultId) {
      const note = await createScribeNote(ctx, {
        id: resultId,
        title: String(u.meta.title),
        source: u.meta.source === "record" ? "record" : "upload",
        filename: u.filename,
        mime: u.mime,
        size: u.sizeBytes,
        template: typeof u.meta.template === "string" ? u.meta.template : undefined,
      });
      return { note: publicNote(note) };
    },
  },
  create: {
    async start(_ctx, i) {
      assertCreate();
      const kind = assetKind(i.mime);
      if (!kind) throw new HttpError(415, "Pictures, videos (MP4, MOV, WebM) or sounds (MP3, WAV, M4A)");
      if (i.size > 500 * 1024 * 1024) throw new HttpError(413, "Up to 500 MB");
      return { filename: safeAssetName(i.filename), mime: i.mime, meta: {} };
    },
    key: createAssetKey,
    async finish(ctx, u, resultId) {
      const kind = assetKind(u.mime)!;
      await recordAsset(ctx, {
        id: resultId,
        key: createAssetKey(ctx.tenantId, resultId),
        kind,
        name: u.filename,
        mime: u.mime,
        bytes: u.sizeBytes,
      });
      return { asset: { id: resultId, kind, name: u.filename, bytes: u.sizeBytes } };
    },
  },
};

export function publicUpload(u: Upload) {
  return {
    id: u.id,
    kind: u.kind,
    filename: u.filename,
    size: u.sizeBytes,
    partBytes: u.partBytes,
    partsTotal: u.partsTotal,
    partsDone: [...u.partsDone].sort((a, b) => a - b),
    status: u.status,
    resultId: u.resultId,
  };
}

/** An upload session of this tenant started by this person, or 404 (another tenant's id is simply not there). */
export async function ownUpload(tx: Tx, ctx: TenantContext, id: string): Promise<Upload> {
  assertId(id);
  const [u] = await tx
    .select()
    .from(uploads)
    .where(and(eq(uploads.tenantId, ctx.tenantId), eq(uploads.id, id), eq(uploads.createdBy, ctx.userId)));
  if (!u) throw notFound();
  return u;
}

export async function startUpload(
  ctx: TenantContext,
  i: { kind?: unknown; filename?: unknown; mime?: unknown; size?: unknown; meta?: unknown },
) {
  const spec = KINDS[String(i.kind)];
  if (!spec) throw new HttpError(400, "Unknown upload kind");
  const size = Number(i.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, "Give the file size in bytes");
  const meta = i.meta && typeof i.meta === "object" ? (i.meta as Record<string, unknown>) : {};
  const c = await spec.start(ctx, {
    filename: safeFilename(String(i.filename ?? "") || "file"),
    mime: String(i.mime ?? ""),
    size,
    meta,
  });
  const id = crypto.randomUUID();
  const [u] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(uploads)
      .values({
        id,
        tenantId: ctx.tenantId,
        createdBy: ctx.userId,
        kind: String(i.kind),
        filename: c.filename,
        mime: c.mime,
        sizeBytes: size,
        partBytes: PART_BYTES,
        partsTotal: Math.ceil(size / PART_BYTES),
        meta: c.meta,
        expiresAt: new Date(Date.now() + UPLOAD_TTL_MS),
      })
      .returning(),
  );
  return publicUpload(u!);
}

/** The size part n must have: PART_BYTES, except the last, which holds what is left. */
export function partSize(u: Pick<Upload, "sizeBytes" | "partBytes" | "partsTotal">, n: number): number {
  return n === u.partsTotal - 1 ? u.sizeBytes - n * u.partBytes : u.partBytes;
}

export async function putPart(ctx: TenantContext, id: string, n: number, data: Uint8Array) {
  const u = await withTenant(db(), ctx.tenantId, (tx) => ownUpload(tx, ctx, id));
  if (u.status !== "open") throw new HttpError(409, "This upload is finished or was cancelled");
  if (!Number.isInteger(n) || n < 0 || n >= u.partsTotal) throw new HttpError(400, "No such part");
  const want = partSize(u, n);
  if (data.length !== want) throw new HttpError(400, `Part ${n} must be ${want} bytes, got ${data.length}`);
  await files().put(ctx.tenantId, uploadPartKey(ctx.tenantId, id, n), data);
  // Parts may arrive in parallel: add this one in a single statement, never a read-then-write of the list.
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(uploads)
      .set({
        partsDone: sql`(select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb)
          from jsonb_array_elements(${uploads.partsDone} || ${JSON.stringify([n])}::jsonb) as x)`,
      })
      .where(and(eq(uploads.tenantId, ctx.tenantId), eq(uploads.id, id), eq(uploads.status, "open")))
      .returning(),
  );
  if (!r) throw new HttpError(409, "This upload is finished or was cancelled");
  return publicUpload(r);
}

/** Join the parts in order (checking each is there and whole), then make the kind's result. Safe to call twice. */
export async function completeUpload(ctx: TenantContext, id: string) {
  const store = files();
  // Claim the session so two "complete" calls cannot both build the result.
  const claimed = await withTenant(db(), ctx.tenantId, async (tx) => {
    const u = await ownUpload(tx, ctx, id);
    if (u.status === "complete") return { u, already: true };
    if (u.status !== "open") throw new HttpError(409, "This upload was cancelled");
    const missing: number[] = [];
    for (let n = 0; n < u.partsTotal; n++)
      if ((await store.size(ctx.tenantId, uploadPartKey(ctx.tenantId, id, n))) !== partSize(u, n)) missing.push(n);
    if (missing.length)
      throw new HttpError(409, `${missing.length} part(s) of the file are missing; send them again`, "parts_missing");
    const resultId = crypto.randomUUID();
    const [c] = await tx
      .update(uploads)
      .set({ status: "complete", resultId })
      .where(and(eq(uploads.tenantId, ctx.tenantId), eq(uploads.id, id), eq(uploads.status, "open")))
      .returning();
    if (!c) throw new HttpError(409, "This upload is already being completed");
    return { u: c, already: false };
  });
  const spec = KINDS[claimed.u.kind]!;
  if (claimed.already) return { upload: publicUpload(claimed.u) };
  const resultId = claimed.u.resultId!;
  const key = spec.key(ctx.tenantId, resultId);
  try {
    await store.delete(ctx.tenantId, key);
    for (let n = 0; n < claimed.u.partsTotal; n++)
      await store.append(ctx.tenantId, key, await store.get(ctx.tenantId, uploadPartKey(ctx.tenantId, id, n)));
    if ((await store.size(ctx.tenantId, key)) !== claimed.u.sizeBytes)
      throw new Error("joined file has the wrong size");
    const out = await spec.finish(ctx, claimed.u, resultId);
    await store.delete(ctx.tenantId, uploadPartKey(ctx.tenantId, id, 0));
    return { upload: publicUpload(claimed.u), ...out };
  } catch (e) {
    // Reopen so the browser can try again; the parts are still there.
    await store.delete(ctx.tenantId, key).catch(() => {});
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(uploads)
        .set({ status: "open", resultId: null })
        .where(and(eq(uploads.tenantId, ctx.tenantId), eq(uploads.id, id))),
    );
    throw e;
  }
}

/** Cancel: delete the parts and close the session. */
export async function abortUpload(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const u = await ownUpload(tx, ctx, id);
    if (u.status !== "open") return;
    await files().delete(ctx.tenantId, uploadPartKey(ctx.tenantId, id, 0));
    await tx
      .update(uploads)
      .set({ status: "aborted" })
      .where(and(eq(uploads.tenantId, ctx.tenantId), eq(uploads.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "upload.cancel",
      targetType: "upload",
      targetId: id,
      detail: { kind: u.kind, size: u.sizeBytes, parts: u.partsDone.length },
    });
  });
}
