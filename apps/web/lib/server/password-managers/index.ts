import { type BitwardenSource, bitwardenLogin, type FetchedLogin } from "./bitwarden";
import { type OnePasswordSource, onePasswordLogin, parseOnePasswordRef } from "./onepassword";

export type { FetchedLogin };
export type PasswordSource = BitwardenSource | OnePasswordSource;
export const SOURCE_KINDS = ["bitwarden", "1password"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const SOURCE_NAMES: Record<SourceKind, string> = {
  bitwarden: "Bitwarden / Vaultwarden",
  "1password": "1Password",
};

/** Checks an item reference before it is saved (Bitwarden: the item's UUID; 1Password: "vault id/item id"). */
export function checkItemRef(kind: SourceKind, ref: string): string {
  const v = ref.trim();
  if (kind === "bitwarden") {
    if (!/^[0-9a-f-]{36}$/i.test(v))
      throw new Error("A Bitwarden item id is a UUID (in the web vault: the item's address)");
    return v.toLowerCase();
  }
  parseOnePasswordRef(v);
  return v;
}

/** Fetches one login from the source, just in time for a sign-in. Nothing is kept afterwards. */
export function fetchLogin(src: PasswordSource, ref: string, f: typeof fetch = fetch): Promise<FetchedLogin> {
  return src.kind === "bitwarden" ? bitwardenLogin(src, ref, f) : onePasswordLogin(src, ref, f);
}
