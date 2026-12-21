import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig, SYSTEM_TENANT, tenantLogger, tenantPrefix } from "@inferazo/core";
import {
  billingSubscriptions,
  logActivity,
  openRawRow,
  shredWorkspace,
  systemScope,
  TENANT_TABLES,
  tenantSettings,
  vaultItems,
  withTenant,
} from "@inferazo/db";
import { installKey, openVault, vaultBinding, vaultKey } from "@inferazo/gateway";
import { eq, sql } from "drizzle-orm";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { backupRoot } from "../appliance/backups";
import type { TenantContext } from "../context";
import { forgetEntitlements } from "../entitlements";
import { HttpError } from "../http";
import { db, files } from "../services";
import { paymentProvider } from "./service";

/**
 * Data rights (docs/cloud-plans.md "Your data"): one-click export of the whole workspace and account deletion with a
 * 30-day grace. Both work in every state, read-only included; export also works on an install.
 *
 * The export is a zip: README.txt, tables/<table>.json (every workspace table: bots, chats and messages, rooms, routines,
 * pages, docs, memories, contacts, library and Vault metadata ...), files/<path> (every stored file). Left out: secret
 * columns (anything sealed or hashed: connector keys, tokens, saved browser sessions, Vault values) and billing rows.
 * Vault values come only when the person gives a passphrase: then vault-secrets.enc holds them re-encrypted to it
 * (scrypt N=2^15 r=8 p=1 + AES-256-GCM, format in the README), so nobody at Inferazo can read the file either.
 */
// content_keys: wrapped data keys, of no use outside this server (the export is written decrypted).
const SKIP_TABLES = new Set(["billing_subscriptions", "billing_topups", "content_keys", "content_encryption"]);
const SECRET_COLUMN = /(_enc|_hash|^secret|secret$|^token|_token$|password|cookies|private_key|_pem$)/i;

export function stripSecrets(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = SECRET_COLUMN.test(k) && v !== null ? "[not exported]" : v;
  return out;
}

/** Re-encrypt values to a passphrase (pure: tests decrypt it back). */
export function sealToPassphrase(value: unknown, passphrase: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return {
    format: "inferazo-vault-export-1",
    kdf: { name: "scrypt", N: 1 << 15, r: 8, p: 1, salt: salt.toString("base64") },
    cipher: { name: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64") },
    data: data.toString("base64"),
  };
}

async function* walk(dir: string, root: string): AsyncGenerator<string> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(dir, n);
    const st = await stat(p);
    if (st.isDirectory()) yield* walk(p, root);
    else if (st.isFile()) yield path.relative(root, p).split(path.sep).join("/");
  }
}

const README = (tenantName: string, withVault: boolean) => `Inferazo workspace export: ${tenantName}
Made ${new Date().toISOString()}

tables/<name>.json  every row of the workspace's tables, as JSON (secret columns read "[not exported]")
files/...           every file the workspace stored (documents, library, recordings, pictures ...)
${
  withVault
    ? `vault-secrets.enc   your Vault's values, encrypted to the passphrase you chose:
                    key = scrypt(passphrase, salt, 32, N, r, p) from "kdf"; AES-256-GCM with "cipher".iv and .tag over "data"
`
    : "Vault values were not exported (no passphrase given): tables/vault_items.json lists the items without values.\n"
}
Move to your own server: install Inferazo (docs/self-hosting/install.md), then follow docs/move-to-your-own-server.md.
`;

/** Build the export zip in a temp folder; returns its path and a cleanup. */
export async function buildExport(
  ctx: Pick<TenantContext, "tenantId" | "tenantName" | "userId" | "email" | "role">,
  opts: { passphrase?: string | null } = {},
): Promise<{ file: string; cleanup: () => Promise<void> }> {
  if (ctx.role !== "owner" && ctx.role !== "admin")
    throw new HttpError(403, "Only the workspace's owner or an admin can export it", "forbidden");
  const pass = opts.passphrase?.trim() || null;
  if (pass && pass.length < 12) throw new HttpError(400, "Choose a passphrase of at least 12 characters");
  const dir = await mkdtemp(path.join(os.tmpdir(), "iz-export-"));
  const file = path.join(dir, "export.zip");
  const out = createWriteStream(file);
  const done = new Promise<void>((resolve, reject) => {
    out.on("finish", () => resolve());
    out.on("error", reject);
  });
  let failed: Error | null = null;
  const zip = new Zip((err, chunk, final) => {
    if (err) failed = err;
    else out.write(Buffer.from(chunk));
    if (final || err) out.end();
  });
  const add = (name: string, data: Uint8Array, compress = true) => {
    const f = compress ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    zip.add(f);
    f.push(data, true);
  };
  try {
    let vault: { name: string; kind: string; site: string | null; value: Record<string, string> }[] = [];
    let skippedVault = 0;
    // Every space's rows: the export is the whole workspace, like a backup.
    await systemScope(() =>
      withTenant(db(), ctx.tenantId, async (tx) => {
        for (const t of TENANT_TABLES) {
          if (SKIP_TABLES.has(t)) continue;
          const r = await tx.execute(sql`select * from ${sql.identifier(t)} where tenant_id = ${ctx.tenantId}`);
          add(
            `tables/${t}.json`,
            Buffer.from(
              JSON.stringify(
                r.rows.map((x) => stripSecrets(openRawRow(t, x as Record<string, unknown>))),
                null,
                1,
              ),
            ),
          );
        }
        if (pass) {
          const key = vaultKey(
            installKey({ CONNECTOR_SECRET_KEY: process.env.CONNECTOR_SECRET_KEY, APP_SECRET: loadConfig().appSecret }),
            ctx.tenantId,
          );
          for (const v of await tx.select().from(vaultItems).where(eq(vaultItems.tenantId, ctx.tenantId))) {
            // Items moved from old computer logins (legacy) and password-manager links are left out: no value here.
            if (v.legacyBotId || v.linked || (v.ownerId && v.ownerId !== ctx.userId)) {
              skippedVault++;
              continue;
            }
            try {
              vault.push({
                name: v.name,
                kind: v.kind,
                site: v.site,
                value: openVault(v.secretEnc, key, vaultBinding(ctx.tenantId, v.id, v.kind)),
              });
            } catch {
              skippedVault++;
            }
          }
        }
      }),
    );
    if (pass)
      add(
        "vault-secrets.enc",
        Buffer.from(JSON.stringify({ ...sealToPassphrase(vault, pass), skipped: skippedVault })),
      );
    vault = [];
    add("README.txt", Buffer.from(README(ctx.tenantName, !!pass)));
    const root = path.resolve(loadConfig().storageDir, tenantPrefix(ctx.tenantId));
    // Through storage get(): encrypted files are written decrypted into the export.
    for await (const rel of walk(root, root))
      add(`files/${rel}`, await files().get(ctx.tenantId, `${tenantPrefix(ctx.tenantId)}/${rel}`), false);
    zip.end();
    await done;
    if (failed) throw failed;
  } catch (e) {
    out.destroy();
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "workspace.export",
      targetType: "workspace",
      targetId: ctx.tenantId,
      detail: { vault: !!pass },
    }),
  );
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Stream a built export as a download, deleting it afterwards. */
export function exportResponse(x: { file: string; cleanup: () => Promise<void> }, name: string): Response {
  const rs = createReadStream(x.file);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      rs.on("data", (b) => c.enqueue(new Uint8Array(b as Buffer)));
      rs.on("end", () => {
        c.close();
        void x.cleanup();
      });
      rs.on("error", (e) => {
        c.error(e);
        void x.cleanup();
      });
    },
    cancel() {
      rs.destroy();
      void x.cleanup();
    },
  });
  const safe = name.replace(/[^\w.-]+/g, "-").slice(0, 60) || "workspace";
  return new Response(body, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="inferazo-${safe}-${new Date().toISOString().slice(0, 10)}.zip"`,
      "cache-control": "no-store",
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Account deletion with 30 days of grace

export const DELETE_GRACE_DAYS = 30;

export async function requestDeletion(ctx: TenantContext, b: { confirm?: unknown }) {
  if (ctx.role !== "owner") throw new HttpError(403, "Only the workspace's owner can delete it", "forbidden");
  if (String(b.confirm ?? "").trim() !== ctx.tenantName)
    throw new HttpError(400, "Type the workspace's name to confirm", "confirm_name");
  const at = new Date(Date.now() + DELETE_GRACE_DAYS * 86_400_000);
  const sub = await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(tenantSettings)
      .set({ deleteAfter: at, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "workspace.delete_request",
      targetType: "workspace",
      targetId: ctx.tenantId,
      detail: { deleteAfter: at.toISOString() },
    });
    const [s] = await tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.tenantId, ctx.tenantId));
    return s;
  });
  // No renewal while it waits to be deleted (hosted only).
  if (sub?.subscriptionId && !sub.cancelAtPeriodEnd && loadConfig().mode === "saas")
    await paymentProvider()
      ?.cancelAtPeriodEnd(sub.subscriptionId)
      .catch((e) => tenantLogger(ctx.tenantId).warn("cancel on delete failed", { error: (e as Error).message }));
  forgetEntitlements(ctx.tenantId);
  return { deleteAfter: at };
}

export async function undoDeletion(ctx: TenantContext) {
  if (ctx.role !== "owner") throw new HttpError(403, "Only the workspace's owner can do this", "forbidden");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(tenantSettings)
      .set({ deleteAfter: null, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "workspace.delete_undo",
      targetType: "workspace",
      targetId: ctx.tenantId,
      detail: {},
    });
  });
  return { ok: true };
}

/** Delete workspaces whose 30 days are over: files first, then every row (the database checks the date again). */
export async function deletionTick(): Promise<number> {
  const rows = (await db().execute<{ tenant_id: string }>(sql`select tenant_id from due_account_deletions()`)).rows;
  let n = 0;
  for (const { tenant_id: tenantId } of rows) {
    try {
      await rm(path.resolve(loadConfig().storageDir, tenantPrefix(tenantId)), { recursive: true, force: true });
      const r = await db().execute<{ ok: boolean }>(sql`select delete_due_workspace(${tenantId}) as ok`);
      if (r.rows[0]?.ok) {
        n++;
        // Crypto-shredding: the workspace's key file (or Vault key) goes too, so a database dump or backup made before
        // today can no longer be opened (docs/security/encryption-at-rest.md "Deleting a workspace").
        await shredWorkspace(db(), tenantId);
        // Its own backups (Admin → Backups) carry its key file: they go with it.
        await rm(path.join(backupRoot(), tenantId), { recursive: true, force: true });
      }
      tenantLogger(SYSTEM_TENANT).info("workspace deleted after its 30-day grace", { target_id: tenantId });
    } catch (e) {
      tenantLogger(tenantId).warn("workspace deletion failed", { error: (e as Error).message });
    }
  }
  return n;
}
