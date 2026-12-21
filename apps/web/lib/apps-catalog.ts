/**
 * The Apps catalog (the Connectors page): every app a workspace can connect, by category, with how it connects and
 * under which licence. Only our own connectors (packages/gateway/src/connectors) and open-source MCP servers with an
 * OSI licence from the vetted list (packages/gateway/catalog.json) can be connected. "planned" cards name the
 * open-source server we checked and why it is not connectable yet; they never link anywhere that connects.
 *
 * Licences checked 17 Dec 2026 on GitHub (SPDX id, last push):
 *   dominik1001/caldav-mcp MIT (2026-12-17) - CalDAV candidate; replaced by our own CalDAV connector (Dec 2026)
 *   designcomputer/mysql_mcp_server MIT (2026-10-28) - MySQL candidate, not yet vetted (needs a read-only mode)
 *   wso2/fhir-mcp-server Apache-2.0 (2026-11-06) - FHIR candidate, not yet vetted
 *   cbcoutinho/nextcloud-mcp-server AGPL-3.0 - not used (outside the catalog's licence list); WebDAV is our own
 *     connector
 *   bitwarden/mcp-server GPL-3.0 - not used in the catalog (GPL only as a separate unmodified program); planned
 * The connectable external servers and their licences are in packages/gateway/catalog.json.
 *
 * Pure data (no server imports): the page and unit tests read it.
 */

export const APP_CATEGORIES = [
  "Email & calendar",
  "Files",
  "Chat",
  "CRM & sales",
  "Finance & accounting",
  "Health",
  "Legal",
  "Projects & tasks",
  "Support",
  "Notes & data",
  "Developer",
  "Password managers",
  "Office systems",
] as const;
export type AppCategory = (typeof APP_CATEGORIES)[number];

export interface AppCard {
  id: string;
  name: string;
  category: AppCategory;
  summary: string;
  /** Connector kinds (connectors.kind) that count as this app; external servers use "external:<catalog id>". */
  kinds: string[];
  /** Where Connect goes. */
  connectHref?: string;
  /** ours = our own connector (Apache-2.0, this repo); oss = a vetted open-source MCP server; planned = not yet. */
  how: "ours" | "oss" | "planned" | "chat";
  licence: string;
  repo?: string;
  /** Data goes to a company outside the office's server (shown with the trial label on Inferazo Cloud). */
  external: boolean;
  /** Why a planned card can't be connected yet. */
  note?: string;
}

export const APP_CARDS: AppCard[] = [
  {
    id: "outlook",
    name: "Microsoft 365 mail and calendar",
    category: "Email & calendar",
    summary: "Read, draft and (if allowed) send Outlook mail; read the calendar and find free time.",
    kinds: ["outlook_mail", "outlook_calendar"],
    connectHref: "/connectors/new?provider=ms",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "google",
    name: "Gmail and Google Calendar",
    category: "Email & calendar",
    summary: "Read, label and draft Gmail; read the calendar and find free time.",
    kinds: ["gmail", "google_calendar"],
    connectHref: "/connectors/new?provider=gw",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "imap",
    name: "Own mail server (IMAP/SMTP)",
    category: "Email & calendar",
    summary: "Any mailbox on the office's own mail server, with an app password.",
    kinds: ["imap"],
    connectHref: "/connectors/new?provider=im",
    how: "ours",
    licence: "Apache-2.0",
    external: false,
  },
  {
    id: "caldav",
    name: "CalDAV calendar",
    category: "Email & calendar",
    summary: "Calendars on Nextcloud, Fastmail, iCloud, Radicale and other CalDAV servers: events and free time.",
    kinds: ["caldav"],
    connectHref: "/connectors/new?provider=biz&app=caldav",
    how: "ours",
    licence: "Apache-2.0",
    external: false,
  },
  {
    id: "carddav",
    name: "CardDAV contacts",
    category: "Email & calendar",
    summary: "Address books on Nextcloud, Fastmail, iCloud and other CardDAV servers.",
    kinds: ["carddav"],
    connectHref: "/connectors/new?provider=biz&app=carddav",
    how: "ours",
    licence: "Apache-2.0",
    external: false,
  },
  {
    id: "google-contacts",
    name: "Google Contacts",
    category: "Email & calendar",
    summary: "Search, read and (if allowed) change Google contacts.",
    kinds: ["google_contacts"],
    connectHref: "/connectors/new?provider=gw",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "onedrive",
    name: "OneDrive and SharePoint",
    category: "Files",
    summary: "Search and read OneDrive files; SharePoint sites, libraries and lists (changes if allowed).",
    kinds: ["onedrive", "sharepoint"],
    connectHref: "/connectors/new?provider=ms",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "google-drive",
    name: "Google Drive",
    category: "Files",
    summary: "Search and read files in Google Drive.",
    kinds: ["google_drive"],
    connectHref: "/connectors/new?provider=gw",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "google-sheets",
    name: "Google Sheets",
    category: "Notes & data",
    summary: "Find and read spreadsheets; add and change rows if allowed.",
    kinds: ["google_sheets"],
    connectHref: "/connectors/new?provider=gw",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "folder",
    name: "Folder on the server",
    category: "Files",
    summary: "A local folder or a mounted network share (SMB, NFS).",
    kinds: ["local_files", "external:filesystem"],
    connectHref: "/connectors/new?provider=fs",
    how: "ours",
    licence: "Apache-2.0",
    external: false,
  },
  {
    id: "webdav",
    name: "WebDAV / Nextcloud files",
    category: "Files",
    summary: "Files on Nextcloud, ownCloud or any WebDAV server: list, search, read, and upload if allowed.",
    kinds: ["webdav"],
    connectHref: "/connectors/new?provider=biz&app=webdav",
    how: "ours",
    licence: "Apache-2.0",
    external: false,
  },
  {
    id: "slack",
    name: "Slack",
    category: "Chat",
    summary: "Read channels and post where allowed, as a bot tool.",
    kinds: ["external:slack"],
    connectHref: "/connectors/new?provider=sl",
    how: "oss",
    licence: "MIT",
    repo: "korotovsky/slack-mcp-server",
    external: true,
  },
  {
    id: "teams",
    name: "Teams, Slack, WhatsApp, Telegram and GitHub",
    category: "Chat",
    summary:
      "Talk to bots from Teams, Slack, WhatsApp or Telegram, or start them from GitHub issues and pull requests; answers and approvals come back where people asked.",
    kinds: [],
    connectHref: "/ask/bots/chat",
    how: "chat",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "twenty",
    name: "Twenty CRM",
    category: "CRM & sales",
    summary: "Contacts, companies and deals in the open-source Twenty CRM.",
    kinds: ["external:twenty-crm"],
    connectHref: "/connectors/new?provider=apps&app=twenty-crm",
    how: "oss",
    licence: "MIT",
    repo: "mhenry3164/twenty-crm-mcp-server",
    external: true,
  },
  {
    id: "hubspot",
    name: "HubSpot",
    category: "CRM & sales",
    summary: "Contacts, companies, deals and notes; changes if allowed.",
    kinds: ["hubspot"],
    connectHref: "/connectors/new?provider=biz&app=hubspot",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "salesforce",
    name: "Salesforce",
    category: "CRM & sales",
    summary: "Search and read accounts, contacts, leads and opportunities; create, update and log tasks if allowed.",
    kinds: ["salesforce"],
    connectHref: "/connectors/new?provider=biz&app=salesforce",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "jira",
    name: "Jira",
    category: "Projects & tasks",
    summary: "Search and read issues (Cloud or Data Center); create, comment, move and assign if allowed.",
    kinds: ["jira"],
    connectHref: "/connectors/new?provider=biz&app=jira",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "linear",
    name: "Linear",
    category: "Projects & tasks",
    summary: "Search and read issues; create, update and comment if allowed.",
    kinds: ["linear"],
    connectHref: "/connectors/new?provider=biz&app=linear",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "zendesk",
    name: "Zendesk",
    category: "Support",
    summary: "Search and read tickets; reply, add notes and update if allowed (public replies wait for a person).",
    kinds: ["zendesk"],
    connectHref: "/connectors/new?provider=biz&app=zendesk",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "notion",
    name: "Notion",
    category: "Notes & data",
    summary: "Search and read pages and databases shared with the integration; write if allowed.",
    kinds: ["notion"],
    connectHref: "/connectors/new?provider=biz&app=notion",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "airtable",
    name: "Airtable",
    category: "Notes & data",
    summary: "Read bases, tables and records; create and update records if allowed.",
    kinds: ["airtable"],
    connectHref: "/connectors/new?provider=biz&app=airtable",
    how: "ours",
    licence: "Apache-2.0",
    external: true,
  },
  {
    id: "quickbooks",
    name: "QuickBooks Online",
    category: "Finance & accounting",
    summary: "Customers, invoices and bills.",
    kinds: ["external:quickbooks-online"],
    connectHref: "/connectors/new?provider=apps&app=quickbooks-online",
    how: "oss",
    licence: "Apache-2.0",
    repo: "intuit/quickbooks-online-mcp-server",
    external: true,
  },
  {
    id: "xero",
    name: "Xero",
    category: "Finance & accounting",
    summary: "Contacts, invoices and reports.",
    kinds: ["external:xero"],
    connectHref: "/connectors/new?provider=apps&app=xero",
    how: "oss",
    licence: "MIT",
    repo: "XeroAPI/xero-mcp-server",
    external: true,
  },
  {
    id: "fhir",
    name: "FHIR health records",
    category: "Health",
    summary: "Read patients, appointments and observations from a FHIR server.",
    kinds: [],
    how: "planned",
    licence: "Apache-2.0",
    repo: "wso2/fhir-mcp-server",
    external: false,
    note: "The open-source server (Apache-2.0) is being vetted; the Clinic pack's DICOM viewer is on Packs.",
  },
  {
    id: "legal-docs",
    name: "Contracts and matters",
    category: "Legal",
    summary: "Contract summaries and comparisons run on workspace documents with the Law pack and skills.",
    kinds: [],
    connectHref: "/packs",
    how: "chat",
    licence: "Apache-2.0",
    external: false,
    note: "No open-source legal practice-management server passed vetting yet.",
  },
  {
    id: "github",
    name: "GitHub",
    category: "Developer",
    summary: "Issues, pull requests and code.",
    kinds: ["external:github"],
    connectHref: "/connectors/new?provider=apps&app=github",
    how: "oss",
    licence: "MIT",
    repo: "github/github-mcp-server",
    external: true,
  },
  {
    id: "gitlab",
    name: "GitLab",
    category: "Developer",
    summary: "Issues, merge requests and code (gitlab.com or self-managed).",
    kinds: ["external:gitlab"],
    connectHref: "/connectors/new?provider=apps&app=gitlab",
    how: "oss",
    licence: "MIT",
    repo: "zereight/gitlab-mcp",
    external: true,
  },
  {
    id: "postgres",
    name: "PostgreSQL (read-only)",
    category: "Office systems",
    summary: "Ask questions of an office database; read-only.",
    kinds: ["external:postgres"],
    connectHref: "/connectors/new?provider=apps&app=postgres",
    how: "oss",
    licence: "MIT",
    repo: "crystaldba/postgres-mcp",
    external: false,
  },
  {
    id: "mysql",
    name: "MySQL (read-only)",
    category: "Office systems",
    summary: "Ask questions of a MySQL or MariaDB database; read-only.",
    kinds: [],
    how: "planned",
    licence: "MIT",
    repo: "designcomputer/mysql_mcp_server",
    external: false,
    note: "The open-source server (MIT) is being vetted for a read-only mode.",
  },
  {
    id: "bitwarden",
    name: "Bitwarden / Vaultwarden",
    category: "Password managers",
    summary: "Let a bot's computer sign in with a vault item, never showing the password to the model.",
    kinds: [],
    how: "planned",
    licence: "GPL-3.0",
    repo: "bitwarden/mcp-server",
    external: false,
    note: "Planned; it would run as a separate, unmodified program (GPL-3.0). Computer logins are kept by Agent computers today.",
  },
];

/** The card a connector belongs to ("external" connectors by their catalog id). */
export function cardFor(c: { kind: string; config?: Record<string, unknown> }): AppCard | undefined {
  const k = c.kind === "external" ? `external:${String(c.config?.catalogId ?? "")}` : c.kind;
  return APP_CARDS.find((a) => a.kinds.includes(k));
}

/** Search across app cards (name, category, summary). */
export function searchApps(q: string, cards: AppCard[] = APP_CARDS): AppCard[] {
  const w = q.trim().toLowerCase();
  if (!w) return cards;
  return cards.filter((a) => `${a.name} ${a.category} ${a.summary}`.toLowerCase().includes(w));
}
