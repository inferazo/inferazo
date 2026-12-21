import catalogJson from "../../catalog.json" with { type: "json" };

/** The vetted list of external MCP servers (packages/gateway/catalog.json). */
export interface CatalogEnv {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
  default?: string;
}

export interface CatalogEntry {
  id: string;
  name: string;
  repo: string;
  licence: string;
  licenceFile: string;
  stars: number;
  lastPush: string;
  tested: string;
  transport: "stdio" | "http";
  launch: {
    docker?: { build?: string; commit?: string; image?: string; args?: string[]; pin?: string };
    node?: { entry?: string; package?: string; version?: string };
  };
  network: "none" | "egress";
  env: CatalogEnv[];
  readOnlyTools: string;
  defaultScope: { access: "read" | "readwrite"; tools: "readOnly" | "all" };
  keysFrom: string;
}

/**
 * OSI-approved licence ids a catalog entry may carry. Must stay a subset of licenses/policy.json (a unit test
 * compares them); "A OR B" passes when every alternative is listed.
 */
export const OSI_LICENCES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0"]);

export function licenceOk(licence: string): boolean {
  return licence.split(/\s+OR\s+/).every((l) => OSI_LICENCES.has(l.trim()));
}

export function loadCatalog(): CatalogEntry[] {
  const servers = (catalogJson as { servers: CatalogEntry[] }).servers;
  for (const s of servers) {
    if (!licenceOk(s.licence)) throw new Error(`catalog.json: ${s.id} has a non-OSI licence ${s.licence}`);
    if (!/^[a-z0-9-]+$/.test(s.id)) throw new Error(`catalog.json: bad id ${s.id}`);
  }
  return servers;
}

export function catalogEntry(id: unknown): CatalogEntry {
  const e = loadCatalog().find((s) => s.id === id);
  if (!e) throw new Error(`Unknown catalog server ${String(id)}`);
  return e;
}

/** Whether a tool of this server is read-only: the catalog's name pattern, or the server's own readOnlyHint. */
export function isReadOnly(entry: CatalogEntry, tool: { name: string; annotations?: { readOnlyHint?: boolean } }) {
  return new RegExp(entry.readOnlyTools).test(tool.name) || tool.annotations?.readOnlyHint === true;
}
