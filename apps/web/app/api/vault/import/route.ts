import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { importExport } from "@/lib/server/vault";
import { MAX_IMPORT_BYTES } from "@/lib/server/vault-import";

export const dynamic = "force-dynamic";

/**
 * Import a CSV, Bitwarden (.json/.csv) or 1Password (.1pux/.csv) export. Form fields: file; pick (JSON
 * { indices, botIds, useIn }) to save the ticked rows, else a preview without values. The file is read here and
 * never stored or sent anywhere.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose the export file");
  if (file.size > MAX_IMPORT_BYTES) throw new HttpError(413, "The file is larger than 5 MB");
  const pickRaw = form.get("pick");
  let pick: { indices: number[]; botIds: unknown; useIn: unknown } | undefined;
  if (typeof pickRaw === "string" && pickRaw) {
    try {
      const p = JSON.parse(pickRaw) as { indices?: unknown; botIds?: unknown; useIn?: unknown };
      pick = { indices: Array.isArray(p.indices) ? p.indices.map(Number) : [], botIds: p.botIds, useIn: p.useIn };
    } catch {
      throw new HttpError(400, "pick must be JSON");
    }
  }
  return json(await importExport(ctx, file.name, new Uint8Array(await file.arrayBuffer()), pick));
});
