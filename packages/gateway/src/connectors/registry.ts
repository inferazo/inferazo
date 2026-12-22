import type { ToolDef } from "../types";
import { AIRTABLE_KINDS } from "./airtable";
import type { BuiltinFactory } from "./common";
import { DAV_KINDS } from "./dav-kinds";
import type { AddressRule } from "./fields";
import { gmailConnector } from "./gmail";
import { googleCalendarConnector } from "./google-calendar";
import { GOOGLE_CONTACTS_KINDS } from "./google-contacts";
import { googleDriveConnector } from "./google-drive";
import { GOOGLE_SHEETS_KINDS } from "./google-sheets";
import { HUBSPOT_TOOLS, hubspotConnector, hubspotScopes } from "./hubspot";
import { imapConnector } from "./imap-mail";
import { JIRA_KINDS } from "./jira";
import { LINEAR_KINDS } from "./linear";
import { localFilesConnector } from "./local-files";
import { NOTION_KINDS } from "./notion";
import type { OAuthProvider } from "./oauth";
import { oneDriveConnector } from "./onedrive";
import { outlookCalendarConnector } from "./outlook-calendar";
import { outlookMailConnector } from "./outlook-mail";
import { SALESFORCE_KINDS } from "./salesforce";
import { SHAREPOINT_KINDS } from "./sharepoint";
import { CALENDAR_TOOLS, FILES_TOOLS, MAIL_DRAFT_TOOLS, MAIL_TOOLS } from "./tools";
import { ZENDESK_KINDS } from "./zendesk";

/** What a connector is for: the Apps page groups by it and the Test step reads with its probe. */
export type ConnectorFamily =
  "mail" | "calendar" | "files" | "contacts" | "crm" | "tasks" | "notes" | "data" | "support";

/** One thing the wizard asks for (an address, a user name, a token). Secret fields are sealed, never shown again. */
export interface ConnectorField {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  /** url: checked as an https address (http only on the office's own server); email: an address. */
  type?: "text" | "url" | "email";
}

/** Our own connectors. saas: false kinds are refused on Inferazo Cloud. */
export interface BuiltinKind {
  kind: string;
  label: string;
  family: ConnectorFamily;
  /** oauth: the office's own app and a sign-in; password/token: fields the admin types; none: nothing. */
  auth: "oauth" | "password" | "token" | "none";
  provider?: OAuthProvider;
  saas: boolean;
  tools: ToolDef[];
  /** Write tools a new connector allows by default (mail: drafts). */
  defaultWriteTools: string[];
  factory: BuiltinFactory;
  /** OAuth scopes to ask for, from the connector's config (send only when the admin switched it on). */
  scopes?: (config: Record<string, unknown>) => string[];
  /** password/token kinds: what the wizard asks for. Config fields are kept in config, secret ones sealed. */
  fields?: ConnectorField[];
  /** OAuth kinds that also take a pasted token instead of a sign-in (a HubSpot private app's token). */
  tokenField?: ConnectorField;
  /**
   * Write tools (create, change, delete) are offered only when the admin switched "Allow changes" on for the
   * connector (config.allowWrite). New connectors start with it off. Mail and calendars keep their own switches.
   */
  writeSwitch?: boolean;
  /** The Test step's harmless read: a read tool and its arguments. */
  probe?: { tool: string; args: Record<string, unknown> };
  /**
   * Checks and normalises the plain fields when the connector is added (e.g. an address: https, public in the
   * Inferazo Cloud). Throws a readable error.
   */
  checkConfig?: (config: Record<string, string>, rule: AddressRule) => Promise<Record<string, unknown>>;
  /** What the wizard shows: where the admin makes the key or app, the steps, and the user guide page. */
  setup?: ConnectorSetup;
}

export interface ConnectorSetup {
  /** Where in the app's own admin pages the key or OAuth app is made. */
  where: string;
  /** Short steps in plain words, in order. */
  steps: string[];
  /** The permissions or scopes to tick (least privilege). */
  permissions: string;
  /** Who can do it on the app's side. */
  who: string;
  /** The user guide page under docs/admin/connectors/, e.g. "hubspot.md". */
  doc: string;
}

const G = "https://www.googleapis.com/auth/";

export const BUILTIN_KINDS: Record<string, BuiltinKind> = {
  imap: {
    kind: "imap",
    label: "Mailbox on the office's own mail server (IMAP/SMTP)",
    family: "mail",
    auth: "password",
    saas: true,
    tools: MAIL_TOOLS,
    defaultWriteTools: MAIL_DRAFT_TOOLS,
    factory: imapConnector,
  },
  gmail: {
    kind: "gmail",
    label: "Gmail (Google Workspace)",
    family: "mail",
    auth: "oauth",
    provider: "google",
    saas: true,
    tools: MAIL_TOOLS,
    defaultWriteTools: MAIL_DRAFT_TOOLS,
    factory: gmailConnector,
    // gmail.modify = read, label and save drafts (the plan's pick). Google bundles sending into it, so the
    // gateway's scope (send_message off by default, daily cap, approval) is what keeps sending off.
    scopes: () => [`${G}gmail.modify`],
  },
  outlook_mail: {
    kind: "outlook_mail",
    label: "Outlook mail (Microsoft 365)",
    family: "mail",
    auth: "oauth",
    provider: "microsoft",
    saas: true,
    tools: MAIL_TOOLS,
    defaultWriteTools: MAIL_DRAFT_TOOLS,
    factory: outlookMailConnector,
    scopes: (c) => {
      const shared = typeof c.mailbox === "string" && c.mailbox !== "";
      const s = ["offline_access", "User.Read", shared ? "Mail.ReadWrite.Shared" : "Mail.ReadWrite"];
      if (c.allowSend === true) s.push(shared ? "Mail.Send.Shared" : "Mail.Send");
      return s;
    },
  },
  google_calendar: {
    kind: "google_calendar",
    label: "Google Calendar",
    family: "calendar",
    auth: "oauth",
    provider: "google",
    saas: true,
    tools: CALENDAR_TOOLS,
    defaultWriteTools: [],
    factory: googleCalendarConnector,
    scopes: (c) => [
      c.allowCreate === true ? `${G}calendar.events` : `${G}calendar.events.readonly`,
      `${G}calendar.freebusy`,
    ],
  },
  outlook_calendar: {
    kind: "outlook_calendar",
    label: "Outlook calendar (Microsoft 365)",
    family: "calendar",
    auth: "oauth",
    provider: "microsoft",
    saas: true,
    tools: CALENDAR_TOOLS,
    defaultWriteTools: [],
    factory: outlookCalendarConnector,
    scopes: (c) => {
      const shared = typeof c.mailbox === "string" && c.mailbox !== "";
      const rw = c.allowCreate === true ? "Calendars.ReadWrite" : "Calendars.Read";
      return ["offline_access", "User.Read", shared ? `${rw}.Shared` : rw];
    },
  },
  google_drive: {
    kind: "google_drive",
    label: "Google Drive",
    family: "files",
    auth: "oauth",
    provider: "google",
    saas: true,
    tools: FILES_TOOLS,
    defaultWriteTools: [],
    factory: googleDriveConnector,
    scopes: () => [`${G}drive.readonly`],
  },
  onedrive: {
    kind: "onedrive",
    label: "OneDrive / SharePoint files (Microsoft 365)",
    family: "files",
    auth: "oauth",
    provider: "microsoft",
    saas: true,
    tools: FILES_TOOLS,
    defaultWriteTools: [],
    factory: oneDriveConnector,
    scopes: () => ["offline_access", "User.Read", "Files.Read.All"],
  },
  hubspot: {
    kind: "hubspot",
    label: "HubSpot CRM",
    family: "crm",
    auth: "oauth",
    provider: "hubspot",
    saas: true,
    tools: HUBSPOT_TOOLS,
    defaultWriteTools: [],
    factory: hubspotConnector,
    scopes: hubspotScopes,
    tokenField: {
      key: "token",
      label: "Private app access token (instead of signing in)",
      secret: true,
      placeholder: "pat-eu1-…",
      help: "HubSpot → Settings → Integrations → Private apps → your app → Access token",
    },
    writeSwitch: true,
    probe: { tool: "search_records", args: { object: "contacts", limit: 1 } },
    setup: {
      where: "HubSpot → Settings → Integrations → Private apps (a token), or developers.hubspot.com → Apps (sign-in)",
      steps: [
        "Private app: Create a private app named Inferazo, tick the scopes below, Create app, copy the access token.",
        "Or a sign-in app: in a HubSpot developer account create a public app, add the redirect URL shown here, copy its client ID and secret.",
      ],
      permissions:
        "crm.objects.contacts.read, crm.objects.companies.read, crm.objects.deals.read (and the .write scopes only if bots may change records)",
      who: "A HubSpot super admin",
      doc: "hubspot.md",
    },
  },
  // Business apps (one file each; their docs are docs/admin/connectors/<doc>).
  ...SHAREPOINT_KINDS,
  ...GOOGLE_SHEETS_KINDS,
  ...GOOGLE_CONTACTS_KINDS,
  ...SALESFORCE_KINDS,
  ...DAV_KINDS,
  ...JIRA_KINDS,
  ...LINEAR_KINDS,
  ...NOTION_KINDS,
  ...AIRTABLE_KINDS,
  ...ZENDESK_KINDS,
  local_files: {
    kind: "local_files",
    label: "Folder on the server (local or a mounted network share)",
    family: "files",
    auth: "none",
    saas: false,
    tools: FILES_TOOLS,
    defaultWriteTools: [],
    factory: localFilesConnector,
  },
};

/**
 * The tools a built-in connector offers with its settings: sending mail only when the admin switched
 * "Allow sending" on for that connector, creating events only with "Allow creating events". Scopes then
 * decide who may use what is offered.
 */
export function offeredTools(
  kind: string,
  config: Record<string, unknown>,
  tools: ToolDef[],
  def: BuiltinKind | undefined = builtinKind(kind),
): ToolDef[] {
  return tools.filter((t) => {
    if (def?.writeSwitch && t.access === "write") return config.allowWrite === true;
    if (t.name === "send_message") return config.allowSend === true && (kind !== "imap" || Boolean(config.smtpHost));
    if (t.name === "create_event") return config.allowCreate === true;
    return true;
  });
}

export function builtinKind(kind: string): BuiltinKind | undefined {
  return Object.hasOwn(BUILTIN_KINDS, kind) ? BUILTIN_KINDS[kind] : undefined;
}

/** Whether a connector kind may be added in this mode, and why not. */
export function kindAllowed(
  kind: string,
  mode: "saas" | "onprem",
  env: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; reason: string } {
  if (kind === "external") {
    if (mode === "saas" && env.GATEWAY_EXTERNAL_IN_SAAS !== "1") {
      return {
        ok: false,
        reason:
          "Runs on your own server: other apps run as separate programs with the office's own keys, so they start only on the office's own server, not on the shared app.inferazo.com.",
      };
    }
    return { ok: true };
  }
  if (kind === "custom_mcp") return { ok: true }; // transport and address rules: custom/custom.ts checkCustomConfig
  if (kind === "computer") {
    if (mode === "saas" && env.COMPUTERS_IN_SAAS !== "1") {
      return {
        ok: false,
        reason:
          "Runs on your own server: agent computers are sandboxed desktops on the office's own server, not on the shared app.inferazo.com.",
      };
    }
    return { ok: true };
  }
  const k = builtinKind(kind);
  if (!k) return { ok: false, reason: `Unknown connector type ${kind}` };
  if (mode === "saas" && !k.saas) {
    return {
      ok: false,
      reason:
        kind === "local_files"
          ? "Runs on your own server: a shared folder exists only on the office's own server, not on app.inferazo.com."
          : `Runs on your own server: ${k.label} is reached with the office's own keys from the office's own server, not from app.inferazo.com.`,
    };
  }
  return { ok: true };
}
