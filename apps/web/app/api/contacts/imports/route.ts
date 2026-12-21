import { importCsv, importList, importMailbox } from "@/lib/server/contacts";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Imports waiting or decided (admins: everyone's; members: their own) and the mailboxes you could import from. */
export const GET = handle(async (req) => json(await importList(await requireTenant(req))));

/**
 * Prepare an import: { source: "csv", filename, text } or { source: "mailbox", connectorId }. Nothing is added to
 * the contacts until an admin approves it.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ source?: string; filename?: string; text?: string; connectorId?: string }>(req);
  if (b?.source === "csv") return json(await importCsv(ctx, b), 201);
  if (b?.source === "mailbox") return json(await importMailbox(ctx, String(b.connectorId ?? "")), 201);
  throw new HttpError(400, "Import from a CSV file or a mailbox", "invalid");
});
