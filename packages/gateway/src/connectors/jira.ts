import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { basicAuth, checkAppUrl, needString } from "./fields";
import { httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, json, requireString } from "./tools";

/**
 * Jira Cloud and Jira Data Center / Server through Jira's own REST API, with a token the admin made (our own code).
 * Cloud: the person's email and an API token (Basic), REST v3, descriptions and comments in Atlassian Document
 * Format (ADF). Data Center: a personal access token (Bearer), REST v2, descriptions and comments as plain text.
 * An email in the settings means Cloud; no email means Data Center.
 *
 * No delete tool: a deleted Jira issue cannot be brought back, so bots close issues with transition_issue instead.
 */
const str = (description: string) => ({ type: "string", description });
const limit = { type: "integer", minimum: 1, maximum: 50, description: "How many (default 20)" };
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const key = str("Issue key, e.g. OPS-12");
const labels = { type: "array", items: { type: "string" }, maxItems: 20, description: "Labels (no spaces)" };

export const JIRA_TOOLS: ToolDef[] = [
  {
    name: "search_issues",
    access: "read",
    description: "Find issues by words in their text, or with a JQL query. Newest change first.",
    inputSchema: obj({
      query: str("Words to look for"),
      jql: str('A JQL query instead of words, e.g. project = OPS AND status = "In Progress"'),
      limit,
    }),
  },
  {
    name: "get_issue",
    access: "read",
    description: "Read one issue: summary, status, people, description and the latest comments as text.",
    inputSchema: obj({ key }, ["key"]),
  },
  {
    name: "list_projects",
    access: "read",
    description: "List the projects (key and name).",
    inputSchema: obj({ limit }),
  },
  {
    name: "create_issue",
    access: "write",
    description: "Create an issue in a project.",
    inputSchema: obj(
      {
        project: str("Project key, e.g. OPS"),
        type: str("Issue type name (default Task)"),
        summary: str("One-line summary"),
        description: str("Plain-text description"),
        labels,
      },
      ["project", "summary"],
    ),
  },
  {
    name: "update_issue",
    access: "write",
    description: "Change an issue's summary, description, priority or labels.",
    inputSchema: obj(
      {
        key,
        summary: str("New summary"),
        description: str("New plain-text description (replaces the old one)"),
        priority: str("Priority name, e.g. High"),
        labels,
      },
      ["key"],
    ),
  },
  {
    name: "add_comment",
    access: "write",
    description: "Add a comment to an issue.",
    inputSchema: obj({ key, body: str("The comment, plain text") }, ["key", "body"]),
  },
  {
    name: "transition_issue",
    access: "write",
    description: "Move an issue to another status, by the transition or status name (e.g. Done).",
    inputSchema: obj({ key, to: str("Transition or status name") }, ["key", "to"]),
  },
  {
    name: "assign_issue",
    access: "write",
    description: "Assign an issue to a person (email on Cloud, user name on Data Center), or to nobody with none.",
    inputSchema: obj({ key, assignee: str('Email or user name, or "none"') }, ["key", "assignee"]),
  },
];

// ---------------------------------------------------------------------------------------------------------------
// Atlassian Document Format (Cloud): to and from plain text

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

const BLOCKS = new Set(["paragraph", "heading", "blockquote", "codeBlock", "rule", "panel", "table", "tableRow"]);

/** ADF (or a plain string on Data Center) as plain text: paragraphs on lines, list items with "- ". */
export function adfToText(n: unknown): string {
  if (typeof n === "string") return n;
  if (!n || typeof n !== "object") return "";
  const walk = (x: AdfNode, ordered = false, i = 0): string => {
    switch (x.type) {
      case "text":
        return x.text ?? "";
      case "hardBreak":
        return "\n";
      case "mention":
        return String(x.attrs?.text ?? "@someone");
      case "emoji":
        return String(x.attrs?.text ?? x.attrs?.shortName ?? "");
      case "inlineCard":
        return String(x.attrs?.url ?? "");
      case "rule":
        return "---\n";
      case "bulletList":
      case "orderedList":
        return `${(x.content ?? []).map((c, k) => walk(c, x.type === "orderedList", k)).join("")}`;
      case "listItem": {
        const inner = (x.content ?? [])
          .map((c) => walk(c))
          .join("")
          .trim();
        return `${ordered ? `${i + 1}.` : "-"} ${inner}\n`;
      }
      case "tableCell":
      case "tableHeader":
        return `${(x.content ?? [])
          .map((c) => walk(c))
          .join("")
          .trim()} | `;
      default: {
        const inner = (x.content ?? []).map((c) => walk(c)).join("");
        return BLOCKS.has(x.type ?? "") ? `${inner.trimEnd()}\n` : inner;
      }
    }
  };
  return walk(n as AdfNode)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain text as an ADF document: one paragraph per blank-line block, line breaks kept. */
export function textToAdf(text: string) {
  const paras = text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    type: "doc",
    version: 1,
    content: paras.map((p) => ({
      type: "paragraph",
      content: p
        .split("\n")
        .flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line }] : [])]),
    })),
  };
}

// ---------------------------------------------------------------------------------------------------------------

const KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
const PROJECT = /^[A-Z][A-Z0-9_]{0,19}$/;

function keyOf(args: Record<string, unknown>): string {
  const k = requireString(args, "key").trim().toUpperCase();
  if (!KEY.test(k)) throw new Error("An issue key looks like OPS-12");
  return k;
}

function labelsOf(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error("labels must be a list");
  return v.map((l) => {
    const s = String(l).trim();
    if (!/^[^\s]{1,255}$/.test(s)) throw new Error(`A label has no spaces: ${s}`);
    return s;
  });
}

/** A JQL string value in double quotes (backslash and quote escaped). */
const jqlString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

interface JiraIssue {
  key: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    assignee?: { displayName?: string; emailAddress?: string } | null;
    reporter?: { displayName?: string } | null;
    priority?: { name?: string } | null;
    issuetype?: { name?: string };
    project?: { key?: string; name?: string };
    labels?: string[];
    created?: string;
    updated?: string;
    description?: unknown;
    comment?: { comments?: { author?: { displayName?: string }; created?: string; body?: unknown }[] };
  };
}

class Jira implements ConnectorInstance {
  private readonly cloud: boolean;
  constructor(private readonly d: BuiltinDeps) {
    this.cloud = typeof d.config.email === "string" && d.config.email !== "";
  }

  private async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    // The office typed this address: checked again on every call (on Inferazo Cloud: https, public addresses).
    const site = await checkAppUrl(this.d.config.site, { mode: this.d.mode, env: this.d.env }, "The Jira address");
    const token = needString(this.d.secrets, "token", "The Jira API token");
    const base = `${site.origin}${site.pathname.replace(/\/+$/, "")}/rest/api/${this.cloud ? 3 : 2}`;
    return httpCall<T>(method, `${base}${path}`, body, {
      fetchFn: this.d.fetchFn,
      authorization: this.cloud ? basicAuth(String(this.d.config.email), token) : `Bearer ${token}`,
      noRedirects: true,
    });
  }

  private site(): string {
    return String(this.d.config.site).replace(/\/+$/, "");
  }

  private body(text: string) {
    return this.cloud ? textToAdf(text) : text;
  }

  private view(i: JiraIssue) {
    const f = i.fields ?? {};
    return {
      key: i.key,
      summary: f.summary ?? "",
      status: f.status?.name ?? "",
      type: f.issuetype?.name ?? "",
      priority: f.priority?.name ?? "",
      assignee: f.assignee?.displayName ?? "",
      updated: f.updated ?? "",
      link: `${this.site()}/browse/${i.key}`,
    };
  }

  async listTools() {
    return JIRA_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_issues": {
        const jql = typeof args.jql === "string" ? args.jql.trim() : "";
        const words = typeof args.query === "string" ? args.query.trim() : "";
        if (jql.length > 2000 || words.length > 300) throw new Error("The search is too long");
        const q = jql || (words ? `text ~ ${jqlString(words)} ORDER BY updated DESC` : "ORDER BY updated DESC");
        const p = new URLSearchParams({
          jql: q,
          maxResults: String(clampLimit(args.limit, 20)),
          fields: "summary,status,assignee,priority,issuetype,updated",
        });
        // Cloud's search moved to /search/jql (the old /search is retired there); Data Center keeps /search.
        const r = await this.api<{ issues?: JiraIssue[] }>("GET", `${this.cloud ? "/search/jql" : "/search"}?${p}`);
        return json((r.issues ?? []).map((i) => this.view(i)));
      }
      case "get_issue": {
        const k = keyOf(args);
        const p = new URLSearchParams({
          fields:
            "summary,status,assignee,reporter,priority,issuetype,project,labels,created,updated,description,comment",
        });
        const i = await this.api<JiraIssue>("GET", `/issue/${k}?${p}`);
        const f = i.fields ?? {};
        const comments = (f.comment?.comments ?? []).slice(-5).map((c) => ({
          by: c.author?.displayName ?? "",
          at: c.created ?? "",
          text: clip(adfToText(c.body), 3000),
        }));
        return json({
          ...this.view(i),
          project: f.project?.key ?? "",
          reporter: f.reporter?.displayName ?? "",
          labels: f.labels ?? [],
          created: f.created ?? "",
          description: clip(adfToText(f.description)),
          comments,
        });
      }
      case "list_projects": {
        const n = clampLimit(args.limit, 50);
        const list = this.cloud
          ? ((await this.api<{ values?: { key: string; name: string }[] }>("GET", `/project/search?maxResults=${n}`))
              .values ?? [])
          : (await this.api<{ key: string; name: string }[]>("GET", "/project")).slice(0, n);
        return json(list.map((p) => ({ key: p.key, name: p.name })));
      }
      case "create_issue": {
        const project = requireString(args, "project").trim().toUpperCase();
        if (!PROJECT.test(project)) throw new Error("A project key looks like OPS");
        const summary = requireString(args, "summary").trim().slice(0, 255);
        const type = typeof args.type === "string" && args.type.trim() ? args.type.trim().slice(0, 60) : "Task";
        const ls = labelsOf(args.labels);
        const fields: Record<string, unknown> = { project: { key: project }, issuetype: { name: type }, summary };
        if (typeof args.description === "string" && args.description.trim())
          fields.description = this.body(args.description.slice(0, 30_000));
        if (ls) fields.labels = ls;
        const r = await this.api<{ key: string }>("POST", "/issue", { fields });
        return json({ created: r.key, link: `${this.site()}/browse/${r.key}` });
      }
      case "update_issue": {
        const k = keyOf(args);
        const fields: Record<string, unknown> = {};
        if (typeof args.summary === "string" && args.summary.trim()) fields.summary = args.summary.trim().slice(0, 255);
        if (typeof args.description === "string") fields.description = this.body(args.description.slice(0, 30_000));
        if (typeof args.priority === "string" && args.priority.trim())
          fields.priority = { name: args.priority.trim().slice(0, 60) };
        const ls = labelsOf(args.labels);
        if (ls) fields.labels = ls;
        if (!Object.keys(fields).length) throw new Error("Give at least one thing to change");
        await this.api("PUT", `/issue/${k}`, { fields });
        return json({ updated: k, changed: Object.keys(fields) });
      }
      case "add_comment": {
        const k = keyOf(args);
        const text = requireString(args, "body").slice(0, 30_000);
        const r = await this.api<{ id: string }>("POST", `/issue/${k}/comment`, { body: this.body(text) });
        return json({ comment: r.id, on: k });
      }
      case "transition_issue": {
        const k = keyOf(args);
        const to = requireString(args, "to").trim().toLowerCase();
        const r = await this.api<{ transitions?: { id: string; name: string; to?: { name?: string } }[] }>(
          "GET",
          `/issue/${k}/transitions`,
        );
        const list = r.transitions ?? [];
        const t = list.find((x) => x.name.toLowerCase() === to) ?? list.find((x) => x.to?.name?.toLowerCase() === to);
        if (!t)
          throw new Error(
            `No transition "${args.to}" for ${k}. Possible: ${list.map((x) => x.to?.name ?? x.name).join(", ") || "none"}`,
          );
        await this.api("POST", `/issue/${k}/transitions`, { transition: { id: t.id } });
        return json({ moved: k, to: t.to?.name ?? t.name });
      }
      case "assign_issue": {
        const k = keyOf(args);
        const who = requireString(args, "assignee").trim();
        if (who.length > 200) throw new Error("assignee is too long");
        if (who.toLowerCase() === "none") {
          await this.api("PUT", `/issue/${k}/assignee`, this.cloud ? { accountId: null } : { name: null });
          return json({ unassigned: k });
        }
        if (this.cloud) {
          const users = await this.api<{ accountId: string; displayName?: string; emailAddress?: string }[]>(
            "GET",
            `/user/search?${new URLSearchParams({ query: who })}`,
          );
          const u =
            users.find((x) => x.emailAddress?.toLowerCase() === who.toLowerCase()) ??
            (users.length === 1 ? users[0] : undefined);
          if (!u) throw new Error(`No single Jira user matches ${who}`);
          await this.api("PUT", `/issue/${k}/assignee`, { accountId: u.accountId });
          return json({ assigned: k, to: u.displayName ?? who });
        }
        const users = await this.api<{ name: string; displayName?: string; emailAddress?: string }[]>(
          "GET",
          `/user/search?${new URLSearchParams({ username: who })}`,
        );
        const u =
          users.find(
            (x) => x.name.toLowerCase() === who.toLowerCase() || x.emailAddress?.toLowerCase() === who.toLowerCase(),
          ) ?? (users.length === 1 ? users[0] : undefined);
        if (!u) throw new Error(`No single Jira user matches ${who}`);
        await this.api("PUT", `/issue/${k}/assignee`, { name: u.name });
        return json({ assigned: k, to: u.displayName ?? u.name });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const jiraConnector: BuiltinFactory = (d) => new Jira(d);

export const JIRA_KINDS: Record<string, BuiltinKind> = {
  jira: {
    kind: "jira",
    label: "Jira (Cloud or Data Center)",
    family: "tasks",
    auth: "token",
    saas: true,
    tools: JIRA_TOOLS,
    defaultWriteTools: [],
    factory: jiraConnector,
    fields: [
      {
        key: "site",
        label: "Jira address",
        type: "url",
        required: true,
        placeholder: "https://yourfirm.atlassian.net",
        help: "Jira Cloud's address, or your Jira Data Center / Server address",
      },
      {
        key: "email",
        label: "Email of the Atlassian account (Jira Cloud only)",
        type: "email",
        placeholder: "ops@yourfirm.example",
        help: "Leave empty for Jira Data Center / Server (a personal access token)",
      },
      {
        key: "token",
        label: "API token (Cloud) or personal access token (Data Center)",
        secret: true,
        required: true,
      },
    ],
    checkConfig: async (c, rule) => {
      const u = await checkAppUrl(c.site, rule, "The Jira address");
      return {
        site: `${u.origin}${u.pathname.replace(/\/+$/, "")}`,
        ...(c.email ? { email: c.email } : {}),
      };
    },
    writeSwitch: true,
    probe: { tool: "list_projects", args: { limit: 1 } },
    setup: {
      where:
        "Jira Cloud: id.atlassian.com → Security → Create and manage API tokens. Jira Data Center: your profile → Personal Access Tokens",
      steps: [
        "Sign in to Jira as the account the bots will act as (a service account is best; it only sees what it is allowed to see).",
        "Cloud: Create API token, name it Inferazo, copy it once. Data Center: Create token, name it Inferazo, set an expiry, copy it.",
        "Here: type the Jira address, the account's email (Cloud only) and paste the token.",
      ],
      permissions:
        "The token has the account's own Jira permissions: give that account Browse Projects on the projects bots may read, and Create / Edit / Transition / Assign / Add Comments only where bots may change things",
      who: "Any Jira user for their own token; a Jira admin to set up a service account",
      doc: "jira.md",
    },
  },
};
