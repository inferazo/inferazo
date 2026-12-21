import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { loadVaultSwitches, saveVaultSwitches } from "@/lib/server/vault-switches";

export const dynamic = "force-dynamic";

/**
 * Settings → Vault → Who can do what: `{membersSaveLogins, membersApproveComputer, membersUseCards,
 * botsSignInWithoutAsking}`. Anyone signed in may read them (the chat uses them); admins change them with PATCH.
 */
export const GET = handle(async (req) => json(await loadVaultSwitches((await requireTenant(req)).tenantId)));
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await saveVaultSwitches(ctx, await readJson<Record<string, unknown>>(req)));
});
