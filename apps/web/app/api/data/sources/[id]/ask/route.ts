import { requireTenant } from "@/lib/server/context";
import { askSource } from "@/lib/server/data";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

/** Ask a question in plain language: {question, model?} → {sql, columns, rows, truncated, chart, model} or {cannot}. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ question?: string; model?: string | null }>(req);
  return json(await askSource(ctx, (await params).id, b.question ?? "", typeof b.model === "string" ? b.model : null));
});
