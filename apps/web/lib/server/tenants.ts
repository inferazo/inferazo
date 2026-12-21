import { accessOf, loadConfig } from "@inferazo/core";
import { type Tx, tenantSettings } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { HttpError } from "./http";

export async function getSettings(tx: Tx, tenantId: string) {
  const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId));
  if (!s) throw new HttpError(409, "Workspace settings are missing", "no_settings");
  return s;
}

export function newTenantSettings(tenantId: string): typeof tenantSettings.$inferInsert {
  const cfg = loadConfig();
  if (cfg.mode === "saas") {
    return {
      tenantId,
      plan: "trial",
      trialEndsAt: new Date(Date.now() + cfg.trialDays * 86_400_000),
      spendCapUsd: cfg.trialSpendCapUsd,
    };
  }
  return { tenantId, plan: "onprem", trialEndsAt: null, spendCapUsd: null };
}

/**
 * Refuse runs, uploads and edits when the workspace is read-only: Inferazo Cloud ended, or a paid plan ended (canceled
 * past its period, or past due beyond the 7-day grace). Reading and export go on. On an install: never refuses.
 * (Name kept from before plans; core plans.ts accessOf decides.)
 */
export function assertTrialActive(s: typeof tenantSettings.$inferSelect): void {
  if (loadConfig().mode !== "saas" && s.plan === "onprem") return;
  const a = accessOf(s);
  if (a.level === "full") return;
  const url = `${loadConfig().appUrl.replace(/\/+$/, "")}/settings/billing`;
  throw new HttpError(402, `${a.reason} ${url}`, a.code ?? "trial_ended");
}
