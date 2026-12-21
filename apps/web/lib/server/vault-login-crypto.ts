import { openVault, sealVault, type VaultValue, vaultBinding, vaultKey } from "@inferazo/gateway";
import { loginBinding, openLogin, workspaceLoginKey } from "./computer-logins-crypto";

/**
 * Opening and sealing a vault Login (kind "login", Settings → Vault → Logins), with no server imports so it can be
 * tested alone.
 *
 * A login saved in the vault is sealed like every vault item (vault key, binding "<tenant>:<id>:login"). A login moved
 * from computer_logins by migration 0051 kept its old blob: legacy_bot_id names the bot it was saved for, and it opens
 * with the computer-login key and binding "<tenant>:<bot>:<site>:<password|vault_item>". Saving a new value seals it the
 * vault way and clears legacy_bot_id.
 *
 * The value is { username, password } for a password kept here, or { source, item } when the password lives in a
 * connected password manager (linked set) and is fetched at each sign-in.
 */
export interface LoginRow {
  id: string;
  tenantId: string;
  site: string | null;
  linked: string | null;
  legacyBotId: string | null;
  secretEnc: string;
}

export function openLoginItem(r: LoginRow, install: Buffer): VaultValue {
  if (r.legacyBotId) {
    return openLogin<VaultValue>(
      r.secretEnc,
      workspaceLoginKey(r.tenantId, install),
      loginBinding(r.tenantId, r.legacyBotId, r.site ?? "", r.linked ? "vault_item" : "password"),
    );
  }
  return openVault(r.secretEnc, vaultKey(install, r.tenantId), vaultBinding(r.tenantId, r.id, "login"));
}

export function sealLoginItem(tenantId: string, id: string, value: VaultValue, install: Buffer): string {
  return sealVault(value, vaultKey(install, tenantId), vaultBinding(tenantId, id, "login"));
}
