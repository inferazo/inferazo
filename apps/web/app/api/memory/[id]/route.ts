import { cleanMemoryText, deleteMemory, looksSecret, updateMemoryText, withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { embedOne } from "@/lib/server/memory";
import { memoryAudit, memoryOwnerFor } from "@/lib/server/memory-api";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };
const botParam = (req: Request) => new URL(req.url).searchParams.get("bot");

/** Edit a memory's text. Only the owner's own (or, for admins, the bot's) memories match; others are 404. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  const { owner } = await memoryOwnerFor(ctx, botParam(req));
  const body = await readJson<{ text?: unknown }>(req);
  const raw = typeof body.text === "string" ? body.text : "";
  if (looksSecret(raw)) {
    throw new HttpError(400, "Memories can't hold passwords, codes, keys or account numbers", "memory_secret");
  }
  const text = cleanMemoryText(raw);
  if (!text) throw new HttpError(400, "Write a short sentence (4 to 300 characters)");
  const embedding = await embedOne(text);
  const ok = await withTenant(db(), ctx.tenantId, (tx) =>
    updateMemoryText(tx, ctx.tenantId, owner, id, text, embedding),
  );
  if (!ok) throw new HttpError(404, "Not found");
  await memoryAudit(ctx, owner, "memory.edit", {}, id);
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  const { owner } = await memoryOwnerFor(ctx, botParam(req));
  const ok = await withTenant(db(), ctx.tenantId, (tx) => deleteMemory(tx, ctx.tenantId, owner, id));
  if (!ok) throw new HttpError(404, "Not found");
  await memoryAudit(ctx, owner, "memory.delete", {}, id);
  return json({ ok: true });
});
