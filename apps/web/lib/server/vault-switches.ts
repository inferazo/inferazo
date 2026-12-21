import { logActivity, tenantSettings, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Settings → Vault → Who can do what: the admin's switches for members and bots' computers (tenant_settings,
 * migration 0056). Defaults keep what existed before the switches:
 *   - membersSaveLogins (off): a member who started a computer task may tick "Securely save" on the chat's sign-in
 *     card. The login becomes a personal vault Login (owner = that member), used only in computer tasks that member
 *     starts. Off: members sign in once only, and personal logins are kept but not used.
 *   - membersApproveComputer (on): a member may approve or refuse the computer steps of a task they started.
 *   - membersUseCards (off): a member may approve a step that uses a saved payment card (off: only admins).
 *   - botsSignInWithoutAsking (on): a login's "Sign in without asking" is honoured; off: every sign-in waits.
 */
export interface VaultSwitches {
  membersSaveLogins: boolean;
  membersApproveComputer: boolean;
  membersUseCards: boolean;
  botsSignInWithoutAsking: boolean;
}

export const VAULT_SWITCH_DEFAULTS: VaultSwitches = {
  membersSaveLogins: false,
  membersApproveComputer: true,
  membersUseCards: false,
  botsSignInWithoutAsking: true,
};

const KEYS = Object.keys(VAULT_SWITCH_DEFAULTS) as (keyof VaultSwitches)[];

export const isAdminCtx = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);

export async function loadVaultSwitches(tenantId: string): Promise<VaultSwitches> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({
        membersSaveLogins: tenantSettings.membersSaveLogins,
        membersApproveComputer: tenantSettings.membersApproveComputer,
        membersUseCards: tenantSettings.membersUseCards,
        botsSignInWithoutAsking: tenantSettings.botsSignInWithoutAsking,
      })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, tenantId)),
  );
  return r ?? { ...VAULT_SWITCH_DEFAULTS };
}

/** Admins change any of the switches; every change is in the activity log. */
export async function saveVaultSwitches(ctx: TenantContext, b: Record<string, unknown>): Promise<VaultSwitches> {
  if (!isAdminCtx(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  const patch: Partial<VaultSwitches> = {};
  for (const k of KEYS) if (typeof b[k] === "boolean") patch[k] = b[k] as boolean;
  if (!Object.keys(patch).length) throw new HttpError(400, `Give one of ${KEYS.join(", ")} as true or false`);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.update(tenantSettings).set(patch).where(eq(tenantSettings.tenantId, ctx.tenantId));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "vault.switches_change",
      targetType: "tenant",
      targetId: ctx.tenantId,
      detail: patch,
    });
  });
  return loadVaultSwitches(ctx.tenantId);
}
