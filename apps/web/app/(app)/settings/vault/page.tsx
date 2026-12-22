import { loadConfig } from "@inferazo/core";
import { VAULT_TRIAL_PRIVACY, vaultPrivacy } from "@/lib/privacy";
import { VaultView } from "./vault-view";

/** Settings → Vault: logins, payment cards, contact info, API keys and secrets (tabs, like Grok Bot), and imports. */
export default function Page() {
  const mode = loadConfig().mode;
  return <VaultView privacy={vaultPrivacy(mode)} available trialPrivacy={VAULT_TRIAL_PRIVACY} />;
}
