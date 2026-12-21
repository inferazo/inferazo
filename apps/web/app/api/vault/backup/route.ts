import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { createBackupNote, listBackupNotes } from "@/lib/server/vault";

export const dynamic = "force-dynamic";

/** The signed-in person's own 2-step backup notes (names only here). Nobody else sees them, not even admins or bots. */
export const GET = handle(async (req) => json(await listBackupNotes(await requireTenant(req))));

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await createBackupNote(ctx, await req.json()), 201);
});
