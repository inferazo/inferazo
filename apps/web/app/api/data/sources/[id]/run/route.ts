import { requireTenant } from "@/lib/server/context";
import { runSql } from "@/lib/server/data";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Run SQL a person edited: {sql}. Checked and limited exactly like the model's. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ sql?: string }>(req);
  return json(await runSql(ctx, (await params).id, b.sql ?? ""));
});
