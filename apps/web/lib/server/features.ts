import { loadConfig } from "@inferazo/core";
import { featureSettings, type Tx } from "@inferazo/db";
import { binding, seal, unseal } from "@inferazo/gateway";
import { and, eq } from "drizzle-orm";
import { gw } from "./gateway";
import { HttpError } from "./http";

/**
 * Per-tenant settings of one M5 area (feature_settings), plus the rule for what Inferazo Cloud runs.
 *
 * Inferazo Cloud (saas) is one shared server. It does not run customer-chosen code or containers, and it sends
 * prompts only to zero-data-retention providers. So areas that need a sandbox on the server (coding, agent
 * computers) or a model OpenRouter does not offer with ZDR (images, video, speech) show a "runs on your own
 * server" demo in saas, unless the operator switches the area on with an env var (e.g. CODING_IN_SAAS=1).
 */
export type Feature =
  | "code"
  | "computers"
  | "media"
  | "voice"
  | "backups"
  | "updates"
  | "setup"
  | "invoices"
  | "activity"
  | "sso"
  | "botmail"
  | "meetings"
  | "create"
  | "brand"
  | "remote";

const SAAS_SWITCH: Partial<Record<Feature, string>> = {
  code: "CODING_IN_SAAS",
  computers: "COMPUTERS_IN_SAAS",
  media: "MEDIA_IN_SAAS",
  voice: "VOICE_IN_SAAS",
  // The meeting bot runs a browser in a container on the server: on-prem, or the trial when the operator allows it.
  meetings: "MEETINGS_IN_SAAS",
  create: "CREATE_IN_SAAS",
};

/** True when this area really runs here; false = show the "on your own server" demo state. */
export function runsHere(f: Feature, env: Record<string, string | undefined> = process.env): boolean {
  if (loadConfig().mode !== "saas") return true;
  const sw = SAAS_SWITCH[f];
  return sw ? env[sw] === "1" : true;
}

export function assertRunsHere(f: Feature): void {
  if (!runsHere(f)) {
    throw new HttpError(
      403,
      "This runs on your own server, not on app.inferazo.com. Book an install at https://inferazo.com/contact.html to try it on your hardware.",
      "runs_on_your_server",
    );
  }
}

export async function getFeature<T extends Record<string, unknown>>(
  tx: Tx,
  tenantId: string,
  feature: Feature,
): Promise<{ config: Partial<T>; hasSecrets: boolean; updatedAt: Date | null }> {
  const [r] = await tx
    .select()
    .from(featureSettings)
    .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, feature)));
  return { config: (r?.config ?? {}) as Partial<T>, hasSecrets: !!r?.secretsEnc, updatedAt: r?.updatedAt ?? null };
}

/** Merge config (and replace secrets when given; null clears them). */
export async function setFeature(
  tx: Tx,
  tenantId: string,
  feature: Feature,
  config: Record<string, unknown>,
  userId: string,
  secrets?: Record<string, string> | null,
): Promise<void> {
  const cur = await getFeature(tx, tenantId, feature);
  const merged = { ...cur.config, ...config };
  const secretsEnc =
    secrets === undefined
      ? undefined
      : secrets === null
        ? null
        : seal(secrets, gw().key, featureBinding(tenantId, feature));
  await tx
    .insert(featureSettings)
    .values({ tenantId, feature, config: merged, secretsEnc: secretsEnc ?? null, updatedBy: userId })
    .onConflictDoUpdate({
      target: [featureSettings.tenantId, featureSettings.feature],
      set: {
        config: merged,
        ...(secretsEnc !== undefined ? { secretsEnc } : {}),
        updatedBy: userId,
        updatedAt: new Date(),
      },
    });
}

function featureBinding(tenantId: string, feature: Feature): string {
  return binding(tenantId, `feature:${feature}`);
}

export async function getFeatureSecrets(
  tx: Tx,
  tenantId: string,
  feature: Feature,
): Promise<Record<string, string> | null> {
  const [r] = await tx
    .select({ s: featureSettings.secretsEnc })
    .from(featureSettings)
    .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, feature)));
  if (!r?.s) return null;
  return unseal<Record<string, string>>(r.s, gw().key, featureBinding(tenantId, feature));
}

/** Seal one value bound to a record of this tenant (e.g. a repository token). */
export function sealFor(tenantId: string, recordId: string, value: unknown): string {
  return seal(value, gw().key, binding(tenantId, recordId));
}

export function unsealFor<T>(tenantId: string, recordId: string, blob: string): T {
  return unseal<T>(blob, gw().key, binding(tenantId, recordId));
}
