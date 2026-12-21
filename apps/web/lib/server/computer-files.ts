import { tenantPrefix } from "@inferazo/core";
import {
  computerSessionSteps,
  computerSessions,
  computers,
  documents,
  libraryFiles,
  logActivity,
  type SessionDownload,
  type SessionRequest,
  systemScope,
  uploads,
  withSpaceScope,
  withTenant,
} from "@inferazo/db";
import { DOWNLOAD_LIMITS, FILE_TYPES, fileTypeOf, safeName } from "@inferazo/desk/file-types";
import { isBrowserService } from "@inferazo/desk/hosts";
import type { CallContext, ConnectorRecord, DeskFiles } from "@inferazo/gateway";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { assertId } from "./bots";
import { getComputerSettings } from "./computer-settings";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { HttpError, notFound } from "./http";
import { db, files } from "./services";
import { completeUpload, PART_BYTES, putPart, startUpload } from "./uploads";

/**
 * Files in and out of an agent computer, and the Library's "file" items.
 *
 * Downloads: the desktop saves them to its session's disk volume; deskctl's watcher (and the egress proxy for plain
 * http) enforce the admin's file types, largest file and folder quota, and the web app copies the watcher's records
 * into the session (computer_sessions.downloads) and the step log. Save to Library is a person's action (an admin in
 * the step log), or the bot's save_download tool after a person approved it. The file is streamed out of the desktop
 * (`deskctl cat-download`) in 8 MB parts into the chunked-upload path (uploads kind "file"), so a 20 GB file never
 * sits in memory, and it counts against the workspace's Library quota.
 *
 * Uploads: the bot's upload_file tool (always approved by a person first) copies a workspace document (Documents, or
 * a Library file) into the desktop's /tmp/uploads, read-only, and deskctl sets it in the page's file field.
 *
 * After the task, a desktop that downloaded files nobody saved yet stays up to FILES_HOLD_MINUTES (15) so people can
 * save them; then it and its volume are removed.
 */
export const FILES_HOLD_MINUTES = Number(process.env.COMPUTER_FILES_HOLD_MINUTES ?? 15);
const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;

const isAdmin = (ctx: { role: string }) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
const mimeOf = (type: string | null) => FILE_TYPES.find((t) => t.id === type)?.mime[0] ?? "application/octet-stream";

export function libraryFileKey(tenantId: string, id: string): string {
  assertId(id);
  return `${tenantPrefix(tenantId)}/library/${id}/file`;
}

// ---------------------------------------------------------------------------------------------------------------
// The Library quota

/** Bytes the workspace's Library holds (files) plus what open file uploads have reserved. */
export async function libraryUsedBytes(tenantId: string): Promise<number> {
  const [a, b] = await withTenant(db(), tenantId, async (tx) => [
    await tx
      .select({ n: sql<number>`coalesce(sum(${libraryFiles.bytes}), 0)::float` })
      .from(libraryFiles)
      .where(eq(libraryFiles.tenantId, tenantId)),
    await tx
      .select({ n: sql<number>`coalesce(sum(${uploads.sizeBytes}), 0)::float` })
      .from(uploads)
      .where(
        and(
          eq(uploads.tenantId, tenantId),
          eq(uploads.kind, "file"),
          eq(uploads.status, "open"),
          gt(uploads.expiresAt, new Date()),
        ),
      ),
  ]);
  return Number(a?.[0]?.n ?? 0) + Number(b?.[0]?.n ?? 0);
}

export async function assertLibraryRoom(tenantId: string, bytes: number): Promise<void> {
  const s = await getComputerSettings(tenantId);
  const quota = s.libraryQuotaGb * 1024 ** 3;
  const used = await libraryUsedBytes(tenantId);
  if (used + bytes > quota) {
    const gb = (n: number) => `${Math.round((n / 1024 ** 3) * 100) / 100} GB`;
    throw new HttpError(
      413,
      `The Library is full: ${gb(used)} of ${gb(quota)} used, and this file is ${gb(bytes)}. Delete files or ask an admin to raise the limit.`,
      "library_full",
    );
  }
}

/** Largest single Library file: the download limit of this mode (20 GB on an install, 500 MB in the trial). */
export function libraryFileMaxBytes(trial: boolean): number {
  return (trial ? DOWNLOAD_LIMITS.trialMaxMb : DOWNLOAD_LIMITS.onpremMaxMb) * 1024 * 1024;
}

/** The uploads kind "file" finisher: the joined file becomes a Library file. */
export async function createLibraryFile(
  ctx: Pick<TenantContext, "tenantId" | "userId" | "email">,
  i: { id: string; name: string; mime: string; bytes: number; source: string; sessionId?: string | null },
) {
  const type = fileTypeOf(i.name, i.mime);
  const [row] = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await tx
      .insert(libraryFiles)
      .values({
        id: i.id,
        tenantId: ctx.tenantId,
        name: i.name,
        mime: i.mime || mimeOf(type),
        type,
        bytes: i.bytes,
        storageKey: libraryFileKey(ctx.tenantId, i.id),
        source: i.source,
        sessionId: i.sessionId ?? null,
        createdBy: ctx.userId,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: i.source === "computer" ? "computer.saved_to_library" : "library.file_upload",
      targetType: "library_file",
      targetId: i.id,
      detail: { name: i.name.slice(0, 200), bytes: i.bytes, type, ...(i.sessionId ? { session: i.sessionId } : {}) },
    });
    return r;
  });
  return row!;
}

export async function deleteLibraryFile(ctx: TenantContext, id: string) {
  assertId(id);
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .select()
      .from(libraryFiles)
      .where(and(eq(libraryFiles.tenantId, ctx.tenantId), eq(libraryFiles.id, id)));
    if (!r) throw notFound();
    if (!isAdmin(ctx) && r.createdBy !== ctx.userId)
      throw new HttpError(403, "Only an admin or the person who saved it can delete it", "forbidden");
    await tx.delete(libraryFiles).where(and(eq(libraryFiles.tenantId, ctx.tenantId), eq(libraryFiles.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "library.file_delete",
      targetType: "library_file",
      targetId: id,
      detail: { name: r.name.slice(0, 200), bytes: r.bytes },
    });
    return r;
  });
  await files()
    .delete(ctx.tenantId, row.storageKey)
    .catch(() => {});
}

export async function libraryFileBlob(ctx: TenantContext, id: string) {
  assertId(id);
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(libraryFiles)
      .where(and(eq(libraryFiles.tenantId, ctx.tenantId), eq(libraryFiles.id, id))),
  );
  if (!r) throw notFound();
  return { row: r, blob: await files().blob(ctx.tenantId, r.storageKey, r.mime) };
}

// ---------------------------------------------------------------------------------------------------------------
// The session's downloads and requests (polled from the desktop and the egress proxy while it runs)

type Session = typeof computerSessions.$inferSelect;

async function loadSession(tenantId: string, id: string): Promise<Session | null> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
  );
  return r ?? null;
}

const browserTraffic = (url?: string | null) => {
  try {
    return !!url && isBrowserService(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Merge the watcher's file records into the session's; returns the ones that just finished or were refused. */
export function mergeDownloads(
  cur: SessionDownload[],
  seen: SessionDownload[],
): { next: SessionDownload[]; done: SessionDownload[] } {
  const key = (d: SessionDownload) => `${d.at}:${d.url ?? ""}`;
  const byKey = new Map(cur.map((d) => [key(d), d]));
  const done: SessionDownload[] = [];
  for (const d of seen) {
    const k = key(d);
    const was = byKey.get(k);
    if (was?.state === d.state && was.size === d.size) continue;
    if (d.state !== "in_progress" && was?.state !== d.state) done.push(d);
    byKey.set(k, { ...d, ...(was?.savedId ? { savedId: was.savedId } : {}) });
  }
  return { next: [...byKey.values()].sort((a, b) => a.at - b.at).slice(-500), done };
}

export async function recordFiles(
  tenantId: string,
  sessionId: string,
  seen: { files: SessionDownload[]; requests: SessionRequest[] },
  step: number,
  log: (action: string, detail: Record<string, unknown>) => Promise<void>,
) {
  const s = await loadSession(tenantId, sessionId);
  if (!s) return;
  // the browser's own background traffic is never the bot's download (the egress proxy drops it too)
  seen = { ...seen, files: seen.files.filter((f) => !browserTraffic(f.url)) };
  const { next, done } = mergeDownloads(s.downloads ?? [], seen.files);
  const reqs = seen.requests.length ? [...(s.requests ?? []), ...seen.requests].slice(-2000) : s.requests;
  if (!done.length && !seen.requests.length && next.length === (s.downloads ?? []).length) {
    // only progress changed (or nothing): keep the record fresh for the live view
    if (JSON.stringify(next) !== JSON.stringify(s.downloads))
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(computerSessions)
          .set({ downloads: next })
          .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, sessionId))),
      );
    return;
  }
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .update(computerSessions)
      .set({ downloads: next, requests: reqs })
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, sessionId)));
    for (const d of done) {
      const ok = d.state === "completed";
      await tx.insert(computerSessionSteps).values({
        id: crypto.randomUUID(),
        tenantId,
        sessionId,
        n: step,
        kind: "download",
        tool: null,
        args: { name: d.name, size: d.size, type: d.type, state: d.state },
        thought: null,
        summary: ok
          ? `Downloaded ${d.name} (${human(d.size)}${d.type ? `, ${d.type.toUpperCase()}` : ""})`
          : `Download ${d.state === "canceled" ? "cancelled" : "refused"}: ${d.name}${d.reason ? ` (${d.reason})` : ""}`,
        result: null,
        url: d.url ?? null,
        thumb: null,
        approvalId: null,
        ms: null,
        costUsd: null,
        isError: !ok,
      });
    }
  });
  for (const d of done)
    await log(d.state === "completed" ? "computer.download" : "computer.download_blocked", {
      name: d.name.slice(0, 200),
      size: d.size,
      type: d.type,
      ...(d.reason ? { why: d.reason.slice(0, 200) } : {}),
    });
}

export function human(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (v < 1024) return `${v} bytes`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

// ---------------------------------------------------------------------------------------------------------------
// Save to Library

/** The session (and its live desktop) a download can be saved from. */
async function liveSession(tenantId: string, id: string): Promise<Session & { containerId: string }> {
  const s = await loadSession(tenantId, id);
  if (!s) throw notFound();
  const holding = s.filesUntil && s.filesUntil.getTime() > Date.now();
  const active = !["done", "failed", "stopped"].includes(s.status);
  if (!s.containerId || !(active || holding))
    throw new HttpError(409, "The computer is gone, and its downloads with it", "files_gone");
  return s as Session & { containerId: string };
}

/**
 * Stream one downloaded file into the Library. `ctx` is the person saving it (or, for the bot's approved
 * save_download, the person who started the session).
 */
export async function saveDownload(
  ctx: Pick<TenantContext, "tenantId" | "userId" | "email" | "role">,
  sessionId: string,
  name: string,
): Promise<{ id: string; name: string; bytes: number }> {
  assertId(sessionId);
  const s = await liveSession(ctx.tenantId, sessionId);
  const d = [...(s.downloads ?? [])].reverse().find((x) => x.name === name && x.state === "completed");
  if (!d) throw new HttpError(404, "There is no finished download with that name");
  if (d.savedId) return { id: d.savedId, name: d.name, bytes: d.size };
  const trial = process.env.INFERAZO_MODE === "saas";
  if (d.size > libraryFileMaxBytes(trial)) throw new HttpError(413, "This file is larger than the Library takes");
  await assertLibraryRoom(ctx.tenantId, d.size);

  const fullCtx = ctx as TenantContext;
  const up = await startUpload(fullCtx, {
    kind: "file",
    filename: d.name,
    mime: mimeOf(d.type),
    size: d.size,
    meta: { source: "computer", sessionId },
  });
  // 8 MB parts, written as they arrive (backpressure on the exec stream): never the whole file in memory.
  let part = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const flush = async (final: boolean) => {
    while (pendingBytes >= PART_BYTES || (final && pendingBytes > 0)) {
      const all = Buffer.concat(pending);
      const take = all.subarray(0, Math.min(PART_BYTES, all.length));
      await putPart(fullCtx, up.id, part++, take);
      const rest = all.subarray(take.length);
      pending = rest.length ? [Buffer.from(rest)] : [];
      pendingBytes = rest.length;
    }
  };
  const n = await deskRunner().readDownload(s.containerId, d.name, async (c) => {
    pending.push(c);
    pendingBytes += c.length;
    if (pendingBytes >= PART_BYTES) await flush(false);
  });
  await flush(true);
  if (n !== d.size) throw new HttpError(502, "The file changed while it was being saved; try again");
  const done = (await completeUpload(fullCtx, up.id)) as { file?: { id: string } };
  const savedId = String(done.file?.id ?? "");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [cur] = await tx
      .select({ downloads: computerSessions.downloads })
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, ctx.tenantId), eq(computerSessions.id, sessionId)));
    const next = (cur?.downloads ?? []).map((x) => (x.at === d.at && x.name === d.name ? { ...x, savedId } : x));
    await tx
      .update(computerSessions)
      .set({ downloads: next })
      .where(and(eq(computerSessions.tenantId, ctx.tenantId), eq(computerSessions.id, sessionId)));
  });
  return { id: savedId, name: d.name, bytes: d.size };
}

/** An admin's Save to Library from the step log. */
export async function saveDownloadByPerson(ctx: TenantContext, sessionId: string, name: string) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  return saveDownload(ctx, sessionId, name);
}

// ---------------------------------------------------------------------------------------------------------------
// Upload a workspace document into the desktop

/**
 * A workspace document (or Library file) by id or name, looked up in the computer's own space: the call may run in
 * an approver's request, whose current space is not the computer's, so the space is never taken from the caller.
 * Documents of other spaces are not found (Library files are workspace-wide).
 */
async function findDocument(
  tenantId: string,
  computerId: string,
  ref: string,
): Promise<{ name: string; key: string; bytes: number }> {
  const r = ref.trim();
  const [pc] = await systemScope(() =>
    withTenant(db(), tenantId, (tx) =>
      tx
        .select({ spaceId: computers.spaceId })
        .from(computers)
        .where(and(eq(computers.tenantId, tenantId), eq(computers.id, computerId))),
    ),
  );
  if (!pc) throw new HttpError(404, "No such computer");
  return withSpaceScope(pc.spaceId, () => findInSpace(tenantId, r));
}

async function findInSpace(tenantId: string, r: string): Promise<{ name: string; key: string; bytes: number }> {
  return withTenant(db(), tenantId, async (tx) => {
    const docs = await tx
      .select()
      .from(documents)
      .where(eq(documents.tenantId, tenantId))
      .orderBy(desc(documents.createdAt))
      .limit(2000);
    const d =
      docs.find((x) => x.id === r) ??
      docs.find((x) => x.filename === r) ??
      docs.find((x) => x.filename.toLowerCase() === r.toLowerCase());
    if (d) return { name: d.filename, key: d.storageKey, bytes: d.sizeBytes };
    const lib = await tx
      .select()
      .from(libraryFiles)
      .where(eq(libraryFiles.tenantId, tenantId))
      .orderBy(desc(libraryFiles.createdAt))
      .limit(2000);
    const f =
      lib.find((x) => x.id === r) ??
      lib.find((x) => x.name === r) ??
      lib.find((x) => x.name.toLowerCase() === r.toLowerCase());
    if (f) return { name: f.name, key: f.storageKey, bytes: f.bytes };
    throw new HttpError(404, `There is no workspace document called ${r.slice(0, 100)}`);
  });
}

export async function containerForComputer(
  tenantId: string,
  computerId: string,
): Promise<{ containerId: string; sessionId: string | null }> {
  return withTenant(db(), tenantId, async (tx) => {
    const [pc] = await tx
      .select()
      .from(computers)
      .where(and(eq(computers.tenantId, tenantId), eq(computers.id, computerId)));
    if (!pc?.containerId) throw new HttpError(409, "The computer is not running");
    const [s] = await tx
      .select({ id: computerSessions.id })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.computerId, computerId),
          eq(computerSessions.containerId, pc.containerId),
          inArray(computerSessions.status, [
            "starting",
            "running",
            "paused",
            "waiting_approval",
            "waiting_person",
            "finishing",
            "done",
          ]),
        ),
      )
      .orderBy(desc(computerSessions.createdAt))
      .limit(1);
    return { containerId: pc.containerId, sessionId: s?.id ?? null };
  });
}

/** The gateway's DeskFiles for one computer connector (upload_file, save_download). */
export function deskFilesFor(record: ConnectorRecord): DeskFiles {
  const computerId = String((record.config as { computerId?: unknown }).computerId ?? "");
  const tenantId = record.tenantId;
  return {
    async upload(c: CallContext, ref: string) {
      if (c.tenantId !== tenantId) throw new Error("wrong workspace");
      const doc = await findDocument(tenantId, computerId, ref);
      if (doc.bytes > UPLOAD_MAX_BYTES) throw new HttpError(413, "Files up to 200 MB can be uploaded from a computer");
      const { containerId, sessionId } = await containerForComputer(tenantId, computerId);
      const data = await files().get(tenantId, doc.key);
      const path = await deskRunner().putUpload(containerId, safeName(doc.name), data);
      await withTenant(db(), tenantId, (tx) =>
        logActivity(tx, {
          tenantId,
          actorId: null,
          actorEmail: c.principal.label,
          action: "computer.upload",
          targetType: "computer_session",
          targetId: sessionId ?? computerId,
          detail: { name: doc.name.slice(0, 200), bytes: doc.bytes },
        }),
      );
      return { path, name: doc.name };
    },
    async save(c: CallContext, name: string) {
      if (c.tenantId !== tenantId) throw new Error("wrong workspace");
      const { sessionId } = await containerForComputer(tenantId, computerId);
      if (!sessionId) throw new HttpError(409, "Downloads are saved from a computer task");
      const s = await loadSession(tenantId, sessionId);
      // The person who started the session saves it (the gateway already had a person approve this call).
      return saveDownload(
        { tenantId, userId: s?.startedBy ?? "", email: c.principal.label, role: "admin" },
        sessionId,
        String(name),
      );
    },
  };
}
