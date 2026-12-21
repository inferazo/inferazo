/**
 * Who a Memory page request is about: the signed-in person's own memories, or (admins only) one bot's. The owner is
 * always the session's user or a bot of the session's tenant; another person's memories are never reachable.
 */
import { bots, logActivity, type MemoryOwner, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

export async function memoryOwnerFor(
  ctx: TenantContext,
  botId: string | null | undefined,
): Promise<{ owner: MemoryOwner; botName?: string }> {
  if (!botId) return { owner: { type: "user", id: ctx.userId } };
  if (ctx.role !== "owner" && ctx.role !== "admin") throw new HttpError(403, "Only admins manage a bot's memory");
  const [b] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId))),
  );
  if (!b) throw new HttpError(404, "Not found");
  return { owner: { type: "bot", id: b.id }, botName: b.name };
}

/** Activity for memory changes: counts and which owner, never the memory's text. */
export async function memoryAudit(
  ctx: TenantContext,
  owner: MemoryOwner,
  action: "memory.add" | "memory.edit" | "memory.delete" | "memory.delete_all" | "memory.settings",
  detail: Record<string, unknown> = {},
  targetId?: string,
) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: owner.type === "bot" ? "bot" : "memory",
      targetId: owner.type === "bot" ? owner.id : targetId,
      detail: { whose: owner.type, ...detail },
    }),
  );
}
