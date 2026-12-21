/**
 * 1Password as a password source for agent computers (on-prem only), through a 1Password Connect server the
 * customer runs on their own network. Our own client of Connect's REST API (GET /v1/vaults/{vault}/items/{item},
 * bearer token); 1Password's SDKs are not used (not OSI-licensed). One request per sign-in, nothing cached.
 */
import type { FetchedLogin } from "./bitwarden";

export interface OnePasswordSource {
  kind: "1password";
  /** The Connect server, e.g. http://op-connect:8080 */
  connectUrl: string;
  token: string;
}

/** 1Password ids are 26 lowercase letters and digits; an item is named "vault id/item id". */
const OP_ID = /^[a-z0-9]{26}$/;

export function parseOnePasswordRef(ref: string): { vault: string; item: string } {
  const [vault, item, extra] = ref.trim().split("/");
  if (extra !== undefined || !OP_ID.test(vault ?? "") || !OP_ID.test(item ?? ""))
    throw new Error('A 1Password item is "vault id/item id" (two 26-character ids)');
  return { vault: vault!, item: item! };
}

export async function onePasswordLogin(
  src: OnePasswordSource,
  ref: string,
  f: typeof fetch = fetch,
): Promise<FetchedLogin> {
  const { vault, item } = parseOnePasswordRef(ref);
  const base = new URL(src.connectUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("The Connect address must be http(s)");
  const r = await f(`${base.origin}${base.pathname.replace(/\/+$/, "")}/v1/vaults/${vault}/items/${item}`, {
    headers: { authorization: `Bearer ${src.token}`, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`1Password Connect: the item could not be read (${r.status})`);
  const it = (await r.json()) as { fields?: { id?: string; purpose?: string; label?: string; value?: string }[] };
  const fields = it.fields ?? [];
  const by = (purpose: string, id: string) =>
    fields.find((x) => x.purpose === purpose)?.value ?? fields.find((x) => x.id === id)?.value ?? "";
  const password = by("PASSWORD", "password");
  if (!password) throw new Error("1Password: that item has no password");
  return { username: by("USERNAME", "username"), password };
}
