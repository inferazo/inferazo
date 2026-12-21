import type { ConnectorInstance, ConnectorRecord } from "../types";
import type { AccessTokens, Endpoints } from "./oauth";

/** What a built-in connector gets when it is opened for one call. */
export interface BuiltinDeps {
  record: ConnectorRecord;
  config: Record<string, unknown>;
  /** Decrypted secrets for this connector only (password, or nothing for OAuth kinds). */
  secrets: Record<string, unknown>;
  /** OAuth kinds: a valid access token on demand, refreshed with the office's own app keys (or a pasted token). */
  tokens?: AccessTokens;
  endpoints: Endpoints;
  fetchFn: typeof fetch;
  mode: "saas" | "onprem";
  env: Record<string, string | undefined>;
}

export type BuiltinFactory = (d: BuiltinDeps) => ConnectorInstance;
