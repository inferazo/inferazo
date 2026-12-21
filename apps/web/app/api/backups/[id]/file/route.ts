import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { backupFile, findBackup } from "@/lib/server/appliance/backups";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Download an encrypted backup (only the admins' private key opens it). */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  const b = await findBackup(ctx.tenantId, id);
  if (b.status !== "ok") throw new HttpError(404, "Not found");
  const file = backupFile(ctx.tenantId, id);
  const s = await stat(file).catch(() => null);
  if (!s) throw new HttpError(404, "The backup file is gone from the backup folder");
  const day = new Date(b.createdAt).toISOString().slice(0, 10);
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(s.size),
      "content-disposition": `attachment; filename="inferazo-backup-${day}-${id.slice(0, 8)}.izb"`,
      "cache-control": "no-store",
    },
  });
});
