import { activityLog } from "./app-schema";
import type { Tx } from "./client";

export interface ActivityEntry {
  tenantId: string;
  actorId?: string | null;
  actorEmail?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: Record<string, unknown>;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  /** Stored only when the tenant turned prompt logging on; pass it and let the caller decide. */
  promptText?: string | null;
}

/** Write an activity row inside an existing tenant transaction. */
export async function logActivity(tx: Tx, e: ActivityEntry): Promise<void> {
  await tx.insert(activityLog).values({
    id: crypto.randomUUID(),
    tenantId: e.tenantId,
    actorId: e.actorId ?? null,
    actorEmail: e.actorEmail ?? null,
    action: e.action,
    targetType: e.targetType ?? null,
    targetId: e.targetId ?? null,
    detail: e.detail ?? {},
    model: e.model ?? null,
    promptTokens: e.promptTokens ?? null,
    completionTokens: e.completionTokens ?? null,
    costUsd: e.costUsd ?? null,
    promptText: e.promptText ?? null,
  });
}
