import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "@inferazo/core";
import { logActivity, updateBundles, withTenant } from "@inferazo/db";
import { and, desc, eq } from "drizzle-orm";
import type { TenantContext } from "../context";
import { HttpError } from "../http";
import { db } from "../services";
import { compareVersions, type SignedBundle, verifyBundle } from "./update-bundle";

/**
 * Updates on an install (on-prem only). Bundles arrive in UPDATES_DIR/incoming/ (copied from a USB stick, or
 * uploaded on the page); each is verified and listed. An admin approves an install time; the web app writes
 * UPDATES_DIR/approved/<version>.json. The host's updater (scripts/apply-update.sh, cron/systemd on the host, the
 * only thing with Docker access) re-checks the signature, pulls the images by digest, restarts, and writes
 * UPDATES_DIR/status/<version>.json, which this page reads back. The web container never gets the Docker socket.
 */
export function updatesDir(): string {
  return path.resolve(process.env.UPDATES_DIR || path.resolve(loadConfig().storageDir, "..", "updates"));
}

export const BASE_VERSION = () => process.env.INFERAZO_RECIPE_VERSION || "2026.12";

type Row = typeof updateBundles.$inferSelect;

export function assertOnprem(): void {
  if (loadConfig().mode === "saas") {
    throw new HttpError(
      403,
      "Inferazo updates app.inferazo.com; there is nothing to install here",
      "managed_by_inferazo",
    );
  }
}

function installedOf(rows: Row[]): string {
  const inst = rows.filter((r) => r.status === "installed").sort((a, b) => +(b.decidedAt ?? 0) - +(a.decidedAt ?? 0));
  return inst[0]?.version ?? BASE_VERSION();
}

async function rows(tenantId: string): Promise<Row[]> {
  return withTenant(db(), tenantId, (tx) =>
    tx.select().from(updateBundles).where(eq(updateBundles.tenantId, tenantId)).orderBy(desc(updateBundles.createdAt)),
  );
}

/** Register one bundle file's contents: verified or refused (with the reason), once per content digest. */
export async function register(ctx: TenantContext, raw: string, source: "upload" | "folder"): Promise<Row> {
  const all = await rows(ctx.tenantId);
  const v = verifyBundle(raw, installedOf(all));
  const id = (v.digest ?? "").slice(0, 32);
  const existing = all.find((r) => r.id === id);
  if (existing) return existing;
  const m = v.bundle?.manifest;
  const row = {
    id,
    tenantId: ctx.tenantId,
    version: typeof m?.version === "string" ? m.version.slice(0, 20) : "unknown",
    status: v.ok ? "verified" : "refused",
    signatureOk: v.ok || /^(not newer|needs )/.test(v.reason),
    keyId: v.bundle?.keyId?.slice(0, 64) ?? null,
    notes: v.ok ? m?.notes.slice(0, 4000) : v.reason,
    manifest: v.bundle ? (v.bundle.manifest as unknown as Record<string, unknown>) : {},
  };
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(updateBundles).values(row);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: v.ok ? "update.verified" : "update.refused",
      targetType: "update",
      targetId: id,
      detail: { version: row.version, source, ...(v.ok ? {} : { reason: v.reason }) },
    });
  });
  if (v.ok) {
    await mkdir(path.join(updatesDir(), "bundles"), { recursive: true });
    await writeFile(path.join(updatesDir(), "bundles", `${id}.izu.json`), raw);
  }
  return (await rows(ctx.tenantId)).find((r) => r.id === id) as Row;
}

/** Pick up bundles copied into incoming/ (e.g. from a USB stick). */
export async function scanIncoming(ctx: TenantContext): Promise<void> {
  const dir = path.join(updatesDir(), "incoming");
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names.filter((x) => x.endsWith(".izu.json")).slice(0, 20)) {
    const raw = await readFile(path.join(dir, n), "utf8").catch(() => null);
    if (raw && raw.length < 1_000_000) await register(ctx, raw, "folder");
  }
}

/** Read results the host's updater wrote (status/<version>.json) into the rows. */
export async function syncStatus(ctx: TenantContext): Promise<void> {
  const dir = path.join(updatesDir(), "status");
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const all = await rows(ctx.tenantId);
  for (const n of names.filter((x) => x.endsWith(".json"))) {
    let s: { bundleId?: string; state?: string; at?: string; log?: string };
    try {
      s = JSON.parse(await readFile(path.join(dir, n), "utf8"));
    } catch {
      continue;
    }
    const r = all.find((x) => x.id === s.bundleId);
    if (r?.status !== "approved") continue;
    const state = s.state === "installed" ? "installed" : s.state === "failed" ? "failed" : null;
    if (!state) continue;
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(updateBundles)
        .set({
          status: state,
          decidedAt: s.at ? new Date(s.at) : new Date(),
          notes: state === "failed" ? `install failed: ${String(s.log ?? "").slice(0, 500)}` : r.notes,
        })
        .where(and(eq(updateBundles.tenantId, ctx.tenantId), eq(updateBundles.id, r.id)));
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        action: `update.${state}`,
        targetType: "update",
        targetId: r.id,
        detail: { version: r.version },
      });
    });
  }
}

export async function overview(ctx: TenantContext) {
  await scanIncoming(ctx);
  await syncStatus(ctx);
  const all = await rows(ctx.tenantId);
  const installed = installedOf(all);
  return {
    installed,
    bundles: all.map((r) => ({
      id: r.id,
      version: r.version,
      status: r.status,
      signatureOk: r.signatureOk,
      keyId: r.keyId,
      notes: r.notes,
      changes: (r.manifest as { changes?: string[] }).changes ?? [],
      retest: (r.manifest as { retest?: unknown[] }).retest ?? [],
      images: (r.manifest as { images?: unknown[] }).images ?? [],
      released: (r.manifest as { released?: string }).released ?? null,
      installAt: r.installAt,
      decidedAt: r.decidedAt,
      createdAt: r.createdAt,
      canInstall: r.status === "verified" && compareVersions(r.version, installed) > 0,
      canRollBack: r.status === "installed" && compareVersions(r.version, installed) < 0,
    })),
  };
}

async function find(ctx: TenantContext, id: string): Promise<Row> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new HttpError(404, "Not found");
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(updateBundles)
      .where(and(eq(updateBundles.tenantId, ctx.tenantId), eq(updateBundles.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

/**
 * Approve installing a verified newer bundle at installAt, or rolling back to a previously installed one.
 * Writes the approval for the host's updater; nothing installs until then.
 */
export async function approve(ctx: TenantContext, id: string, installAt: Date) {
  const r = await find(ctx, id);
  const all = await rows(ctx.tenantId);
  const installed = installedOf(all);
  const rollback = r.status === "installed" && compareVersions(r.version, installed) < 0;
  if (!(r.status === "verified" || rollback)) throw new HttpError(409, `This bundle is ${r.status}`, "not_installable");
  if (all.some((x) => x.status === "approved" && x.id !== id)) {
    throw new HttpError(409, "Another update is already approved; cancel it first", "already_approved");
  }
  const raw = await readFile(path.join(updatesDir(), "bundles", `${id}.izu.json`), "utf8").catch(() => null);
  if (!raw) throw new HttpError(409, "The bundle file is missing; load it again", "bundle_missing");
  // Re-check the signature now (the file sits on disk between loading and approval).
  const v = verifyBundle(raw, rollback ? null : installed);
  if (!v.ok) throw new HttpError(409, `Refused: ${v.reason}`, "bundle_refused");
  const approval = {
    bundleId: id,
    version: r.version,
    installAt: installAt.toISOString(),
    rollback,
    approvedBy: ctx.email,
    approvedAt: new Date().toISOString(),
    bundle: JSON.parse(raw) as SignedBundle,
  };
  await mkdir(path.join(updatesDir(), "approved"), { recursive: true });
  await writeFile(path.join(updatesDir(), "approved", `${r.version}.json`), JSON.stringify(approval, null, 1));
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(updateBundles)
      .set({ status: "approved", installAt, decidedBy: ctx.userId, decidedAt: new Date() })
      .where(and(eq(updateBundles.tenantId, ctx.tenantId), eq(updateBundles.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: rollback ? "update.rollback_approved" : "update.approved",
      targetType: "update",
      targetId: id,
      detail: { version: r.version, installAt: approval.installAt },
    });
  });
  return { ok: true, version: r.version, installAt: approval.installAt, rollback };
}

/** Withdraw an approval the host has not acted on yet. */
export async function cancel(ctx: TenantContext, id: string) {
  const r = await find(ctx, id);
  if (r.status !== "approved") throw new HttpError(409, "Nothing to cancel", "not_approved");
  await rm(path.join(updatesDir(), "approved", `${r.version}.json`), { force: true });
  const wasInstalled = (await rows(ctx.tenantId)).some((x) => x.version === r.version && x.status === "installed");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(updateBundles)
      .set({ status: wasInstalled ? "installed" : "verified", installAt: null })
      .where(and(eq(updateBundles.tenantId, ctx.tenantId), eq(updateBundles.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "update.cancelled",
      targetType: "update",
      targetId: id,
      detail: { version: r.version },
    });
  });
  return { ok: true };
}

/** "Install tonight at 22:00": the next 22:00 in the server's time zone. */
export function tonightAt(hour = 22, now = new Date()): Date {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  if (d <= now) d.setDate(d.getDate() + 1);
  return d;
}
