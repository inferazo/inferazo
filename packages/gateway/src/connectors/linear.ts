import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { needString } from "./fields";
import { httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, json, requireString } from "./tools";

/**
 * Linear through its GraphQL API (https://api.linear.app/graphql), with a personal API key the admin made. Every value
 * goes in as a GraphQL variable, never into the query text. Linear answers errors as {errors: [{message}]}, often
 * with HTTP 200, so both are checked.
 */
const str = (description: string) => ({ type: "string", description });
const limit = { type: "integer", minimum: 1, maximum: 50, description: "How many (default 20)" };
const priority = { type: "integer", minimum: 0, maximum: 4, description: "0 none, 1 urgent, 2 high, 3 medium, 4 low" };
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const id = str("Issue identifier (e.g. ENG-12) or id");

export const LINEAR_TOOLS: ToolDef[] = [
  {
    name: "search_issues",
    access: "read",
    description: "Find issues by words in the title or description (empty: the newest). Newest change first.",
    inputSchema: obj({ query: str("Words to look for"), team: str("Only this team key, e.g. ENG"), limit }),
  },
  {
    name: "get_issue",
    access: "read",
    description: "Read one issue with its description and comments.",
    inputSchema: obj({ id }, ["id"]),
  },
  {
    name: "list_teams",
    access: "read",
    description: "List the teams (key and name) and each team's workflow states.",
    inputSchema: obj({}),
  },
  {
    name: "create_issue",
    access: "write",
    description: "Create an issue in a team.",
    inputSchema: obj(
      {
        team: str("Team key, e.g. ENG"),
        title: str("Title"),
        description: str("Description (Markdown)"),
        priority,
        state: str("Workflow state name, e.g. Todo"),
        assignee: str("Assignee's email"),
      },
      ["team", "title"],
    ),
  },
  {
    name: "update_issue",
    access: "write",
    description: "Change an issue's title, description, priority, state (by name) or assignee (by email, or none).",
    inputSchema: obj(
      {
        id,
        title: str("New title"),
        description: str("New description (Markdown; replaces the old one)"),
        priority,
        state: str("Workflow state name, e.g. In Progress"),
        assignee: str('Assignee email, or "none"'),
      },
      ["id"],
    ),
  },
  {
    name: "add_comment",
    access: "write",
    description: "Add a comment to an issue.",
    inputSchema: obj({ id, body: str("The comment (Markdown)") }, ["id", "body"]),
  },
  {
    name: "archive_issue",
    access: "write",
    description: "Archive an issue (it can be restored in Linear).",
    inputSchema: obj({ id }, ["id"]),
  },
];

const ISSUE_FIELDS = "id identifier title url priority updatedAt state { name } assignee { name email } team { key }";

interface LinIssue {
  id: string;
  identifier: string;
  title: string;
  url?: string;
  priority?: number;
  updatedAt?: string;
  description?: string | null;
  state?: { name?: string } | null;
  assignee?: { name?: string; email?: string } | null;
  team?: { key?: string; id?: string; states?: { nodes?: { id: string; name: string }[] } } | null;
  comments?: { nodes?: { body?: string; createdAt?: string; user?: { name?: string } | null }[] };
}

const view = (i: LinIssue) => ({
  id: i.identifier,
  title: i.title,
  state: i.state?.name ?? "",
  priority: i.priority ?? 0,
  assignee: i.assignee?.name ?? "",
  team: i.team?.key ?? "",
  updated: i.updatedAt ?? "",
  link: i.url ?? "",
});

function idOf(args: Record<string, unknown>): string {
  const v = requireString(args, "id").trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(v)) throw new Error("An issue id looks like ENG-12");
  return v;
}

function priorityOf(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 4) throw new Error("priority is 0 (none) to 4 (low)");
  return n;
}

const TEAM = /^[A-Za-z0-9]{1,10}$/;

class Linear implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}

  private async gql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const base = (this.d.env.LINEAR_API_BASE ?? "https://api.linear.app").replace(/\/+$/, "");
    const r = await httpCall<{ data?: T; errors?: { message?: string }[] }>(
      "POST",
      `${base}/graphql`,
      { query, variables },
      {
        fetchFn: this.d.fetchFn,
        // Personal API keys go in as they are, without "Bearer".
        authorization: needString(this.d.secrets, "token", "The Linear API key"),
      },
    );
    if (r.errors?.length)
      throw new Error(
        `Linear: ${r.errors
          .map((e) => e.message)
          .join("; ")
          .slice(0, 300)}`,
      );
    return r.data as T;
  }

  private async issue(idv: string): Promise<LinIssue> {
    const r = await this.gql<{ issue: LinIssue | null }>(
      `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} team { id key states { nodes { id name } } } } }`,
      { id: idv },
    );
    if (!r.issue) throw new Error(`No Linear issue ${idv}`);
    return r.issue;
  }

  private async userId(email: string): Promise<string> {
    const r = await this.gql<{ users: { nodes: { id: string }[] } }>(
      "query($email: String!) { users(filter: { email: { eq: $email } }) { nodes { id } } }",
      { email },
    );
    const u = r.users.nodes[0];
    if (!u) throw new Error(`No Linear user with the email ${email}`);
    return u.id;
  }

  private stateId(states: { id: string; name: string }[], name: string): string {
    const s = states.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (!s) throw new Error(`No state "${name}". Possible: ${states.map((x) => x.name).join(", ")}`);
    return s.id;
  }

  async listTools() {
    return LINEAR_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_issues": {
        const q = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
        const team = typeof args.team === "string" ? args.team.trim() : "";
        if (team && !TEAM.test(team)) throw new Error("A team key looks like ENG");
        const filter: Record<string, unknown> = {};
        if (q) filter.or = [{ title: { containsIgnoreCase: q } }, { description: { containsIgnoreCase: q } }];
        if (team) filter.team = { key: { eq: team.toUpperCase() } };
        const r = await this.gql<{ issues: { nodes: LinIssue[] } }>(
          `query($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
          { filter, first: clampLimit(args.limit, 20) },
        );
        return json(r.issues.nodes.map(view));
      }
      case "get_issue": {
        const r = await this.gql<{ issue: LinIssue | null }>(
          `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} description comments(first: 20) { nodes { body createdAt user { name } } } } }`,
          { id: idOf(args) },
        );
        if (!r.issue) throw new Error(`No Linear issue ${args.id}`);
        return json({
          ...view(r.issue),
          description: clip(r.issue.description ?? ""),
          comments: (r.issue.comments?.nodes ?? []).map((c) => ({
            by: c.user?.name ?? "",
            at: c.createdAt ?? "",
            text: clip(c.body ?? "", 3000),
          })),
        });
      }
      case "list_teams": {
        const r = await this.gql<{
          teams: { nodes: { key: string; name: string; states?: { nodes?: { name: string }[] } }[] };
        }>("query { teams(first: 100) { nodes { key name states { nodes { name } } } } }");
        return json(
          r.teams.nodes.map((t) => ({ key: t.key, name: t.name, states: (t.states?.nodes ?? []).map((s) => s.name) })),
        );
      }
      case "create_issue": {
        const team = requireString(args, "team").trim();
        if (!TEAM.test(team)) throw new Error("A team key looks like ENG");
        const title = requireString(args, "title").trim().slice(0, 500);
        const pr = priorityOf(args.priority);
        const t = await this.gql<{
          teams: { nodes: { id: string; states?: { nodes?: { id: string; name: string }[] } }[] };
        }>(
          "query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id states { nodes { id name } } } } }",
          { key: team.toUpperCase() },
        );
        const tm = t.teams.nodes[0];
        if (!tm) throw new Error(`No Linear team ${team}`);
        const input: Record<string, unknown> = { teamId: tm.id, title };
        if (typeof args.description === "string" && args.description)
          input.description = args.description.slice(0, 50_000);
        if (pr !== undefined) input.priority = pr;
        if (typeof args.state === "string" && args.state.trim())
          input.stateId = this.stateId(tm.states?.nodes ?? [], args.state);
        if (typeof args.assignee === "string" && args.assignee.trim())
          input.assigneeId = await this.userId(args.assignee.trim());
        const r = await this.gql<{ issueCreate: { success: boolean; issue?: LinIssue } }>(
          `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
          { input },
        );
        if (!r.issueCreate.success || !r.issueCreate.issue) throw new Error("Linear did not create the issue");
        return json({ created: view(r.issueCreate.issue) });
      }
      case "update_issue": {
        const idv = idOf(args);
        const input: Record<string, unknown> = {};
        if (typeof args.title === "string" && args.title.trim()) input.title = args.title.trim().slice(0, 500);
        if (typeof args.description === "string") input.description = args.description.slice(0, 50_000);
        const pr = priorityOf(args.priority);
        if (pr !== undefined) input.priority = pr;
        const wantState = typeof args.state === "string" && args.state.trim() ? args.state : "";
        const who = typeof args.assignee === "string" ? args.assignee.trim() : "";
        if (!Object.keys(input).length && !wantState && !who) throw new Error("Give at least one thing to change");
        const cur = await this.issue(idv);
        if (wantState) input.stateId = this.stateId(cur.team?.states?.nodes ?? [], wantState);
        if (who) input.assigneeId = who.toLowerCase() === "none" ? null : await this.userId(who);
        const r = await this.gql<{ issueUpdate: { success: boolean; issue?: LinIssue } }>(
          `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
          { id: cur.id, input },
        );
        if (!r.issueUpdate.success || !r.issueUpdate.issue) throw new Error("Linear did not change the issue");
        return json({ updated: view(r.issueUpdate.issue) });
      }
      case "add_comment": {
        const idv = idOf(args);
        const body = requireString(args, "body").slice(0, 50_000);
        const cur = await this.issue(idv);
        const r = await this.gql<{ commentCreate: { success: boolean; comment?: { id: string } } }>(
          "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }",
          { input: { issueId: cur.id, body } },
        );
        if (!r.commentCreate.success) throw new Error("Linear did not add the comment");
        return json({ comment: r.commentCreate.comment?.id ?? "", on: cur.identifier });
      }
      case "archive_issue": {
        const cur = await this.issue(idOf(args));
        const r = await this.gql<{ issueArchive: { success: boolean } }>(
          "mutation($id: String!) { issueArchive(id: $id) { success } }",
          { id: cur.id },
        );
        if (!r.issueArchive.success) throw new Error("Linear did not archive the issue");
        return json({ archived: cur.identifier, note: "Restorable in Linear." });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const linearConnector: BuiltinFactory = (d) => new Linear(d);

export const LINEAR_KINDS: Record<string, BuiltinKind> = {
  linear: {
    kind: "linear",
    label: "Linear",
    family: "tasks",
    auth: "token",
    saas: true,
    tools: LINEAR_TOOLS,
    defaultWriteTools: [],
    factory: linearConnector,
    fields: [
      {
        key: "token",
        label: "Personal API key",
        secret: true,
        required: true,
        placeholder: "lin_api_…",
        help: "Linear → Settings → Security & access → Personal API keys",
      },
    ],
    writeSwitch: true,
    probe: { tool: "list_teams", args: {} },
    setup: {
      where: "Linear → Settings → Security & access → Personal API keys",
      steps: [
        "Sign in to Linear as the account the bots will act as (a separate member account is best: its changes show under its name).",
        "New API key, name it Inferazo, choose Read only if bots should only read (or the teams it may reach), Create, copy the key once.",
        "Here: paste the key.",
      ],
      permissions:
        "Read for reading only; Write (create issues and comments) only if bots may change things; limit the key to the teams bots need",
      who: "Any Linear member for their own key (a workspace admin can turn personal keys off)",
      doc: "linear.md",
    },
  },
};
