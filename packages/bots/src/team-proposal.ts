/**
 * "Goal -> team": a person writes a goal ("Close the books every month and chase late payers"); the app proposes a
 * small team, a lead (a coordinator bot) and 2-5 bots, each with a role and the apps it may reach, taken from the
 * space's existing bots, the Library's bot templates or written new. An admin edits and accepts it; nothing is
 * created before that (apps/web/lib/server/teams.ts).
 *
 * The proposal is written by the workspace's Ask model (JSON) and checked here; when the model is unavailable or
 * answers badly, suggestTeam() builds one from the goal's words and the templates, so the feature works offline.
 */
import { INFERAZO_LIBRARY } from "./library";

export const TEAM_MIN_MEMBERS = 2;
export const TEAM_MAX_MEMBERS = 5;

export type Access = "read" | "read_write";

export interface ProposedBot {
  name: string;
  role: string;
  instructions: string;
  /** App handle -> access (bots.scopes). */
  tools: Record<string, Access>;
  /** Use this existing bot of the space (its instructions and tools are kept; only its team fields change). */
  existingBotId?: string | null;
  /** The Library template it was taken from, for the preview. */
  template?: string | null;
}

export interface TeamProposal {
  goal: string;
  department: string;
  lead: ProposedBot;
  members: ProposedBot[];
  /** model: written by the Ask model; suggested: built from the goal's words (no model). */
  source: "model" | "suggested";
}

export interface ProposalContext {
  existing: { id: string; name: string; profile: string; instructions: string; scopes: Record<string, Access> }[];
  /** App handles the space's bots may be given (connected apps and the built-in ones). */
  apps: string[];
}

export interface TemplateBot {
  name: string;
  description: string;
  instructions: string;
  needs: string[];
}

/** The Library's bot templates, as the proposal reads them. */
export function templateBots(): TemplateBot[] {
  return INFERAZO_LIBRARY.filter((i) => i.kind === "bot" && i.bot).map((i) => ({
    name: i.bot!.name,
    description: i.description,
    instructions: i.bot!.instructions,
    needs: i.bot!.needs ?? [],
  }));
}

export const PROPOSAL_SYSTEM =
  "You design a small team of AI bots for an office. Reply with JSON only, no prose, in this shape: " +
  '{"department": "Finance", "lead": {"name": "...", "role": "...", "instructions": "...", "tools": ["workspace"]}, ' +
  '"members": [{"name": "...", "role": "...", "instructions": "...", "tools": ["mail"], "existing": false}]}. ' +
  `The lead splits work and hands it to the members; give ${TEAM_MIN_MEMBERS} to ${TEAM_MAX_MEMBERS} members. ` +
  "Use an existing bot (its exact name, existing: true) when one fits. Names: 1-40 letters, digits or spaces. " +
  "instructions: the bot's job in 2-4 plain sentences. tools: only handles from the list given.";

export function proposalPrompt(goal: string, c: ProposalContext): string {
  const existing = c.existing.map((b) => `- ${b.name}: ${b.profile || b.instructions.slice(0, 160)}`).join("\n");
  const templates = templateBots()
    .map((t) => `- ${t.name}: ${t.description}`)
    .join("\n");
  return [
    `Goal: ${goal}`,
    `Existing bots in this space:\n${existing || "(none)"}`,
    `Templates you may copy:\n${templates}`,
    `App handles: ${c.apps.join(", ") || "workspace"}`,
  ].join("\n\n");
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const clean = (s: unknown, max: number) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const cleanName = (s: unknown) =>
  clean(s, 40)
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .trim();

function tools(v: unknown, apps: string[]): Record<string, Access> {
  const out: Record<string, Access> = {};
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? Object.keys(v) : [];
  for (const t of list) {
    const k = String(t).toLowerCase();
    if (apps.includes(k)) out[k] = k === "workspace" ? "read" : "read_write";
  }
  if (!Object.keys(out).length && apps.includes("workspace")) out.workspace = "read";
  return out;
}

function bot(v: any, c: ProposalContext): ProposedBot | null {
  if (!v || typeof v !== "object") return null;
  const name = cleanName(v.name);
  if (!NAME.test(name)) return null;
  const hit = c.existing.find((b) => b.name.toLowerCase() === name.toLowerCase());
  if (hit)
    return {
      name: hit.name,
      role: clean(v.role, 60) || "Member",
      instructions: hit.instructions,
      tools: hit.scopes,
      existingBotId: hit.id,
    };
  const instructions = clean(v.instructions, 2000);
  if (!instructions) return null;
  const tpl = templateBots().find((t) => t.name.toLowerCase() === name.toLowerCase());
  return {
    name,
    role: clean(v.role, 60) || "Member",
    instructions,
    tools: tools(v.tools, c.apps),
    template: tpl?.name,
  };
}

/** The model's JSON answer, checked: names valid and unique, 2-5 members, tools only from the apps given. */
export function parseProposal(goal: string, text: string, c: ProposalContext): TeamProposal {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error("no JSON in the answer");
  const j = JSON.parse(m[0]);
  const lead = bot(j.lead, c);
  if (!lead) throw new Error("no valid lead");
  const seen = new Set([lead.name.toLowerCase()]);
  const members: ProposedBot[] = [];
  for (const x of Array.isArray(j.members) ? j.members : []) {
    const b = bot(x, c);
    if (!b || seen.has(b.name.toLowerCase())) continue;
    seen.add(b.name.toLowerCase());
    members.push(b);
    if (members.length === TEAM_MAX_MEMBERS) break;
  }
  if (members.length < TEAM_MIN_MEMBERS) throw new Error("too few members");
  const department = cleanName(j.department) || departmentFor(goal);
  return { goal, department, lead, members, source: "model" };
}

const WORDS: [RegExp, string][] = [
  [/invoice|payment|account|book|tax|expense|payroll|budget|financ/i, "Finance"],
  [/customer|support|complain|ticket|enquir|patient/i, "Customer care"],
  [/sale|lead|prospect|deal|client|quote/i, "Sales"],
  [/hire|recruit|candidate|staff|leave|onboard|hr\b/i, "People"],
  [/contract|legal|complian|policy|clause/i, "Legal"],
  [/post|social|newsletter|blog|campaign|marketing/i, "Marketing"],
  [/research|report|market|competitor|news/i, "Research"],
];

export function departmentFor(goal: string): string {
  return WORDS.find(([re]) => re.test(goal))?.[1] ?? "Operations";
}

/** Without a model: a lead for the goal's department, matching existing bots and templates, a researcher and a writer. */
export function suggestTeam(goal: string, c: ProposalContext): TeamProposal {
  const department = departmentFor(goal);
  const words = new Set(goal.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []);
  const score = (s: string) => (s.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []).filter((w) => words.has(w)).length;
  const taken = new Set<string>();
  const members: ProposedBot[] = [];
  const add = (b: ProposedBot) => {
    if (members.length >= TEAM_MAX_MEMBERS || taken.has(b.name.toLowerCase())) return;
    taken.add(b.name.toLowerCase());
    members.push(b);
  };
  const lead: ProposedBot = {
    name: `${department} Lead`.slice(0, 40),
    role: "Lead",
    instructions:
      `You lead the ${department} team. Goal: ${goal.slice(0, 400)} Split each request into pieces, hand each to the ` +
      "right member, then combine their answers into one clear reply. Do small things yourself.",
    tools: tools(["workspace"], c.apps),
  };
  taken.add(lead.name.toLowerCase());
  for (const b of [...c.existing]
    .map((b) => ({ b, s: score(`${b.name} ${b.profile} ${b.instructions}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 2))
    add({ name: b.b.name, role: "Member", instructions: b.b.instructions, tools: b.b.scopes, existingBotId: b.b.id });
  for (const t of templateBots()
    .map((t) => ({ t, s: score(`${t.name} ${t.description}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 2))
    add({
      name: t.t.name,
      role: t.t.name,
      instructions: t.t.instructions,
      tools: tools(["workspace", ...t.t.needs], c.apps),
      template: t.t.name,
    });
  add({
    name: `${department} Researcher`.slice(0, 40),
    role: "Researcher",
    instructions: `You find the facts the ${department} team needs in the workspace's documents and say where each came from.`,
    tools: tools(["workspace"], c.apps),
  });
  add({
    name: `${department} Writer`.slice(0, 40),
    role: "Writer",
    instructions: `You turn the ${department} team's findings into clear drafts: replies, summaries and checklists.`,
    tools: tools(["workspace"], c.apps),
  });
  return { goal, department, lead, members, source: "suggested" };
}

/** The team map: departments with their lead and bots, then the bots in no department. */
export interface MapBot {
  id: string;
  name: string;
  department: string | null;
  teamRole: string;
  leadBotId: string | null;
  coordinator: boolean;
  enabled: boolean;
}

export function teamMap<T extends MapBot>(
  all: T[],
): { departments: { name: string; lead: T | null; bots: T[] }[]; others: T[] } {
  const byDept = new Map<string, T[]>();
  for (const b of all) {
    if (!b.department) continue;
    const k = b.department;
    byDept.set(k, [...(byDept.get(k) ?? []), b]);
  }
  const departments = [...byDept.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, bots]) => {
      const ids = new Set(bots.map((b) => b.id));
      const tops = bots
        .filter((b) => !b.leadBotId || !ids.has(b.leadBotId))
        .sort((a, b) => Number(b.coordinator) - Number(a.coordinator) || a.name.localeCompare(b.name));
      const lead = tops[0] ?? null;
      return {
        name,
        lead,
        bots: bots.filter((b) => b !== lead).sort((a, b) => a.name.localeCompare(b.name)),
      };
    });
  return { departments, others: all.filter((b) => !b.department).sort((a, b) => a.name.localeCompare(b.name)) };
}
