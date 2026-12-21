import {
  cleanMemoryText,
  deleteAllMemories,
  getMemoryPrefs,
  listMemories,
  looksSecret,
  saveMemories,
  setMemoryPrefs,
  withTenant,
} from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { embedOne } from "@/lib/server/memory";
import { memoryAudit, memoryOwnerFor } from "@/lib/server/memory-api";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

const botParam = (req: Request) => new URL(req.url).searchParams.get("bot");

/** The Memory page: settings and every item (yours, or a bot's for admins). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner, botName } = await memoryOwnerFor(ctx, botParam(req));
  const out = await withTenant(db(), ctx.tenantId, async (tx) => ({
    settings: await getSettings(tx, ctx.tenantId),
    prefs: await getMemoryPrefs(tx, ctx.tenantId, owner),
    items: await listMemories(tx, ctx.tenantId, owner),
  }));
  return json({
    owner: { type: owner.type, id: owner.id, name: botName ?? null },
    allowed: out.settings.allowMemory,
    remember: out.prefs.remember,
    paused: out.prefs.paused,
    items: out.items,
  });
});

/** Turn remembering on or off, or pause. Body: {remember?, paused?}. */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner } = await memoryOwnerFor(ctx, botParam(req));
  const body = await readJson<{ remember?: unknown; paused?: unknown }>(req);
  const patch: { remember?: boolean; paused?: boolean } = {};
  if (typeof body.remember === "boolean") patch.remember = body.remember;
  if (typeof body.paused === "boolean") patch.paused = body.paused;
  if (Object.keys(patch).length === 0) throw new HttpError(400, "Nothing to change");
  const next = await withTenant(db(), ctx.tenantId, async (tx) => {
    const s = await getSettings(tx, ctx.tenantId);
    if (!s.allowMemory && (patch.remember === true || patch.paused === false)) {
      throw new HttpError(403, "Your workspace admin has turned memory off", "memory_off");
    }
    return setMemoryPrefs(tx, ctx.tenantId, owner, patch);
  });
  await memoryAudit(ctx, owner, "memory.settings", patch);
  return json(next);
});

/** Add one memory by hand. Body: {text}. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner } = await memoryOwnerFor(ctx, botParam(req));
  const body = await readJson<{ text?: unknown }>(req);
  const raw = typeof body.text === "string" ? body.text : "";
  if (looksSecret(raw)) {
    throw new HttpError(400, "Memories can't hold passwords, codes, keys or account numbers", "memory_secret");
  }
  const text = cleanMemoryText(raw);
  if (!text) throw new HttpError(400, "Write a short sentence (4 to 300 characters)");
  const embedding = await embedOne(text);
  const ids = await withTenant(db(), ctx.tenantId, async (tx) => {
    const s = await getSettings(tx, ctx.tenantId);
    if (!s.allowMemory) throw new HttpError(403, "Your workspace admin has turned memory off", "memory_off");
    return saveMemories(tx, ctx.tenantId, owner, [{ text, embedding }], { type: "manual" });
  });
  if (ids.length === 0) throw new HttpError(409, "That is already remembered");
  await memoryAudit(ctx, owner, "memory.add", { count: 1, memory_source: "manual" }, ids[0]);
  return json({ id: ids[0] }, 201);
});

/** Delete all (yours, or the bot's). */
export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner } = await memoryOwnerFor(ctx, botParam(req));
  const n = await withTenant(db(), ctx.tenantId, (tx) => deleteAllMemories(tx, ctx.tenantId, owner));
  await memoryAudit(ctx, owner, "memory.delete_all", { count: n });
  return json({ deleted: n });
});
