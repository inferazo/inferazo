import { loadConfig } from "@inferazo/core";
import { vaultPrivacy } from "@/lib/privacy";
import { VaultView } from "./vault-view";

/** Settings → Vault: logins, payment cards, contact info, API keys and secrets (tabs, like Grok Bot), and imports. */
export default function Page() {
  const mode = loadConfig().mode;
  return <VaultView privacy={vaultPrivacy(mode)} available={mode === "onprem"} />;
}
