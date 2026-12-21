import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { memoryAudit, memoryOwnerFor } from "@/lib/server/memory-api";
import { saveImport } from "@/lib/server/memory-import";

export const dynamic = "force-dynamic";

/** Save the imported items the person kept. Body: {items: string[]}. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner } = await memoryOwnerFor(ctx, new URL(req.url).searchParams.get("bot"));
  const body = await readJson<{ items?: unknown }>(req);
  const r = await saveImport(ctx, owner, body.items);
  if (r.saved > 0) await memoryAudit(ctx, owner, "memory.add", { count: r.saved, memory_source: "import" });
  return json(r);
});
