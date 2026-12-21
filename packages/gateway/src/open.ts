import type { BuiltinDeps } from "./connectors/common";
import {
  type DeskFiles,
  type DeskLocal,
  type DeskLogins,
  type DeskSession,
  type DeskTerminal,
  desktopConnector,
} from "./connectors/desktop";
import {
  type Endpoints,
  endpoints,
  OAUTH_PROVIDER_LABEL,
  type OAuthApp,
  type OAuthProvider,
  type OAuthTokens,
  staticToken,
  TokenSource,
} from "./connectors/oauth";
import { builtinKind, kindAllowed, offeredTools } from "./connectors/registry";
import { type CustomPool, type CustomSecrets, checkCustomConfig, type OAuthState } from "./custom/custom";
import { catalogEntry } from "./external/catalog";
import type { ExternalPool, Launch } from "./external/runner";
import type { ConnectorOpener } from "./gateway";
import type { ConnectorRecord } from "./types";
import { binding, seal, unseal } from "./vault";

export interface OpenerOptions {
  key: Buffer;
  mode: "saas" | "onprem";
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  endpoints?: Endpoints;
  /** The tenant's own OAuth app keys for a provider, decrypted. */
  getOAuthApp(tenantId: string, provider: OAuthProvider): Promise<OAuthApp | null>;
  saveSecrets(tenantId: string, connectorId: string, secretsEnc: string): Promise<void>;
  pool: ExternalPool;
  /** How external servers start: "docker" (default) or "process" (dev and trusted fixtures). */
  externalRunner?: "docker" | "process";
  /** process runner: where each catalog server's code is installed (dir containing <id>/). */
  externalDir?: string;
  /** Hand-added MCP servers (kind "custom_mcp"). */
  customPool?: CustomPool;
  /** Where a custom server's OAuth sign-in returns (…/connectors/callback/mcp). */
  mcpRedirect?: string;
  /** Tests: fetch for custom remote servers. */
  customFetch?: typeof fetch;
  /** Agent computers (kind "computer"): the deskctl MCP session of the record's running desktop. */
  desk?: (record: ConnectorRecord) => Promise<DeskSession>;
  /** Saved passwords for a computer's bots (on-prem only; absent on Inferazo Cloud, so sign_in is not offered). */
  deskLogins?: DeskLogins;
  /** Files in and out of a computer (upload_file, save_download), for the record's desktop. */
  deskFiles?: (record: ConnectorRecord) => DeskFiles;
  /** The bot terminal (run_command, read_output) in the record's desktop; each bot's switch is checked per call. */
  deskTerminal?: (record: ConnectorRecord) => DeskTerminal;
  /** Inferazo Connect: open_local_address (the person's allowed local addresses, through their computer). */
  deskLocal?: (record: ConnectorRecord) => DeskLocal;
}

export function openSecrets(key: Buffer, r: ConnectorRecord): Record<string, unknown> {
  return r.secretsEnc ? unseal(r.secretsEnc, key, binding(r.tenantId, r.id)) : {};
}

export function sealSecrets(key: Buffer, tenantId: string, connectorId: string, v: Record<string, unknown>): string {
  return seal(v, key, binding(tenantId, connectorId));
}

/** Builds the gateway's opener: decrypts a connector's secrets under its own tenant binding and starts it. */
export function createOpener(o: OpenerOptions): ConnectorOpener {
  const env = o.env ?? process.env;
  const e = o.endpoints ?? endpoints(env);
  return async (record: ConnectorRecord) => {
    const allowed = kindAllowed(record.kind, o.mode, env);
    if (!allowed.ok) throw new Error(allowed.reason);
    const secrets = openSecrets(o.key, record);

    if (record.kind === "computer") {
      if (!o.desk) throw new Error("Agent computers are not set up on this server");
      return desktopConnector(
        await o.desk(record),
        o.mode === "onprem" ? o.deskLogins : undefined,
        o.deskFiles?.(record),
        o.deskTerminal?.(record),
        o.deskLocal?.(record),
      );
    }

    if (record.kind === "custom_mcp") {
      if (!o.customPool) throw new Error("Hand-added MCP servers are not set up on this server");
      const rule = { mode: o.mode, env };
      const config = checkCustomConfig(record.config, rule);
      const sec = secrets as CustomSecrets;
      return o.customPool.instance({
        tenantId: record.tenantId,
        connectorId: record.id,
        config,
        secrets: sec,
        rule,
        oauthRedirect: o.mcpRedirect,
        fetchFn: o.customFetch,
        saveOAuth: async (st: OAuthState) => {
          await o.saveSecrets(
            record.tenantId,
            record.id,
            sealSecrets(o.key, record.tenantId, record.id, { ...secrets, oauth: st }),
          );
        },
      });
    }

    if (record.kind === "external") {
      const entry = catalogEntry(record.config.catalogId);
      const vars: Record<string, string> = {};
      const given = {
        ...((record.config.env as Record<string, string>) ?? {}),
        ...((secrets.env as Record<string, string>) ?? {}),
      };
      for (const v of entry.env) {
        const val = given[v.name] ?? v.default;
        if (val !== undefined && val !== "") vars[v.name] = String(val);
        else if (v.required) throw new Error(`${entry.name} needs ${v.label}`);
      }
      const runner = o.externalRunner ?? (env.GATEWAY_EXTERNAL_RUNNER === "process" ? "process" : "docker");
      const launch: Launch = {
        tenantId: record.tenantId,
        connectorId: record.id,
        entry,
        env: vars,
        runner,
        image: typeof record.config.image === "string" ? record.config.image : undefined,
        dockerNetwork: env.GATEWAY_DOCKER_NETWORK,
        extraHosts: (env.GATEWAY_DOCKER_EXTRA_HOSTS ?? "")
          .split(",")
          .map((h) => h.trim())
          .filter((h) => /^[\w.-]+:[\w.:-]+$/.test(h)),
      };
      if (runner === "process") {
        const dir = o.externalDir ?? env.GATEWAY_EXTERNAL_DIR;
        if (!dir || !entry.launch.node?.entry) throw new Error(`${entry.name} cannot run as a local process here`);
        launch.command = process.execPath;
        launch.cwd = `${dir}/${entry.id}`;
        launch.args = [`${dir}/${entry.id}/${entry.launch.node.entry}`];
      }
      return o.pool.instance(launch);
    }

    const def = builtinKind(record.kind);
    if (!def) throw new Error(`Unknown connector type ${record.kind}`);
    const deps: BuiltinDeps = {
      record,
      config: record.config,
      secrets,
      endpoints: e,
      fetchFn: o.fetchFn ?? fetch,
      mode: o.mode,
      env,
    };
    if (def.auth === "oauth" && def.provider && typeof secrets.token === "string" && secrets.token) {
      // A token the admin pasted instead of a sign-in (HubSpot private app): used as it is, never refreshed.
      deps.tokens = staticToken(secrets.token);
    } else if (def.auth === "oauth" && def.provider) {
      const app = await o.getOAuthApp(record.tenantId, def.provider);
      if (!app) throw new Error(`No ${OAUTH_PROVIDER_LABEL[def.provider]} app keys saved for this workspace`);
      const tokens = secrets.tokens as OAuthTokens | undefined;
      if (!tokens?.accessToken) throw new Error("Not signed in yet: finish the connection in the wizard");
      deps.tokens = new TokenSource(
        tokens,
        app,
        async (t) => {
          await o.saveSecrets(
            record.tenantId,
            record.id,
            sealSecrets(o.key, record.tenantId, record.id, { ...secrets, tokens: t }),
          );
        },
        e,
        o.fetchFn ?? fetch,
      );
    }
    const inst = def.factory(deps);
    return {
      listTools: async () => offeredTools(record.kind, record.config, await inst.listTools()),
      callTool: async (name, args) => {
        const offered = offeredTools(record.kind, record.config, await inst.listTools());
        if (!offered.some((t) => t.name === name)) throw new Error(`${name} is switched off for ${record.name}`);
        return inst.callTool(name, args);
      },
      close: inst.close?.bind(inst),
    };
  };
}
