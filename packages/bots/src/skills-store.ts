/**
 * Skills in the database: which a bot may use, a bot's Knowledge tab, and saving new ones. Every function takes a
 * tenant transaction (withTenant), so RLS keeps workspaces apart; queries also filter on tenant_id.
 */
import { botSkillSwitches, botSkills, type SkillOrigin, type SkillScope, skills, type Tx } from "@inferazo/db";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { BotSkill, SkillDraft } from "./skills";
import { parseSkillMd, SkillError } from "./skills";
import { BUILTIN_SKILLS } from "./skills-builtin";

export type SkillRow = typeof skills.$inferSelect;

/** On for a bot unless switched off: everything but a person's own skills, which their owner switches on. */
export const defaultOn = (source: BotSkill["source"]) => source !== "personal";

const toBotSkill = (r: SkillRow): BotSkill => ({
  key: r.id,
  name: r.name,
  description: r.description,
  body: r.body,
  files: r.files,
  source: r.scope,
});

/** Rows a bot could use: active, and workspace-wide or its own or someone's personal one. */
async function candidateRows(tx: Tx, tenantId: string, botId: string): Promise<SkillRow[]> {
  return tx
    .select()
    .from(skills)
    .where(
      and(
        eq(skills.tenantId, tenantId),
        eq(skills.status, "active"),
        or(
          inArray(skills.scope, ["workspace", "pack", "library", "personal"]),
          and(eq(skills.scope, "bot"), eq(skills.botId, botId)),
        ),
      ),
    )
    .orderBy(desc(skills.updatedAt));
}

export const TAUGHT_PREFIX = "taught:";
type TaughtRow = typeof botSkills.$inferSelect;

/**
 * Taught tasks and site playbooks (bot_skills: Teach a task, packs, admins) a bot could use: its own and the
 * workspace's (bot_id null). Same tenant only: RLS plus the tenant_id filter.
 */
async function taughtRows(tx: Tx, tenantId: string, botId: string): Promise<TaughtRow[]> {
  return tx
    .select()
    .from(botSkills)
    .where(and(eq(botSkills.tenantId, tenantId), or(eq(botSkills.botId, botId), isNull(botSkills.botId))))
    .orderBy(desc(botSkills.updatedAt));
}

/** A taught row as a skill the bot can list and read. Null when its SKILL.md no longer parses. */
function toTaught(r: TaughtRow): BotSkill | null {
  let instructions: string;
  try {
    instructions = parseSkillMd(r.skillMd).instructions;
  } catch {
    return null;
  }
  const what = r.kind === "playbook" ? "Site playbook" : "Taught task";
  const where = r.domains.length ? ` for ${r.domains.slice(0, 3).join(", ")}` : "";
  const head = [
    `${what}${where}: steps a person showed or wrote for using a website on your computer.`,
    r.startUrl ? `Start at ${r.startUrl}.` : "",
    r.allowed === "read_only" ? "It only reads; do not send, submit or change anything with it." : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    key: `${TAUGHT_PREFIX}${r.id}`,
    name: r.name,
    description: (r.description || r.title).slice(0, 1024),
    body: `${head}\n\n${instructions}`,
    files: [],
    source: "taught",
  };
}

/** A playbook whose weekly check fails is kept out of a bot's skills until it is fixed (the bot asks instead). */
const taughtUsable = (r: TaughtRow) => r.status !== "broken";

async function switches(tx: Tx, tenantId: string, botId: string): Promise<Map<string, boolean>> {
  const rows = await tx
    .select({ k: botSkillSwitches.skillKey, on: botSkillSwitches.enabled })
    .from(botSkillSwitches)
    .where(and(eq(botSkillSwitches.tenantId, tenantId), eq(botSkillSwitches.botId, botId)));
  return new Map(rows.map((r) => [r.k, r.on]));
}

/**
 * The skills a bot uses in a run: switched on (or on by default), one per name (the bot's own first, then taught
 * tasks and site playbooks, then the workspace's, then built-in), at most SKILL_LIMITS.perBot.
 */
export async function skillsForBot(tx: Tx, tenantId: string, botId: string): Promise<BotSkill[]> {
  const sw = await switches(tx, tenantId, botId);
  const on = (s: BotSkill) => sw.get(s.key) ?? defaultOn(s.source);
  const rank: Record<BotSkill["source"], number> = {
    bot: 0,
    taught: 1,
    personal: 2,
    workspace: 3,
    library: 4,
    pack: 5,
    builtin: 6,
  };
  const taught = (await taughtRows(tx, tenantId, botId))
    .filter(taughtUsable)
    .map(toTaught)
    .filter((s): s is BotSkill => !!s);
  const all = [...(await candidateRows(tx, tenantId, botId)).map(toBotSkill), ...taught, ...BUILTIN_SKILLS]
    .filter(on)
    .sort((a, b) => rank[a.source] - rank[b.source]);
  const seen = new Set<string>();
  return all.filter((s) => {
    if (seen.has(s.name)) return false;
    seen.add(s.name);
    return true;
  });
}

export interface KnowledgeItem {
  key: string;
  name: string;
  description: string;
  source: BotSkill["source"];
  enabled: boolean;
  /** Has scripts (they run only in the sandbox). */
  scripts: number;
  warnings: string[];
  category?: string;
}

/**
 * A bot's Knowledge tab: built-in, workspace, the viewer's own, this bot's own, from packs and the library, each with
 * its switch. A person's own skills are shown only to them.
 */
export async function knowledgeFor(
  tx: Tx,
  tenantId: string,
  botId: string,
  viewerUserId: string,
): Promise<KnowledgeItem[]> {
  const sw = await switches(tx, tenantId, botId);
  const rows = (await candidateRows(tx, tenantId, botId)).filter(
    (r) => r.scope !== "personal" || r.ownerUserId === viewerUserId,
  );
  const item = (s: BotSkill, scan: { scripts: string[]; warnings: string[] }, category?: string): KnowledgeItem => ({
    key: s.key,
    name: s.name,
    description: s.description,
    source: s.source,
    enabled: sw.get(s.key) ?? defaultOn(s.source),
    scripts: scan.scripts.length,
    warnings: scan.warnings,
    category,
  });
  const taught = (await taughtRows(tx, tenantId, botId)).flatMap((r) => {
    const s = toTaught(r);
    if (!s) return [];
    const broken = !taughtUsable(r);
    return [
      {
        ...item(s, {
          scripts: [],
          warnings: broken ? ["Its weekly check is failing, so the bot does not use it until it is fixed."] : [],
        }),
        enabled: broken ? false : (sw.get(s.key) ?? true),
        category: r.kind === "playbook" ? "Site playbook" : "Taught task",
      },
    ];
  });
  return [
    ...rows.map((r) => item(toBotSkill(r), r.scan)),
    ...taught,
    ...BUILTIN_SKILLS.map((b) =>
      item(
        b,
        { scripts: b.files.filter((f) => /\.(mjs|js|cjs)$/.test(f.path)).map((f) => f.path), warnings: [] },
        b.category,
      ),
    ),
  ];
}

/** Switch one skill on or off for a bot. The key must name a built-in or a skill this bot could use. */
export async function setBotSkill(
  tx: Tx,
  tenantId: string,
  botId: string,
  key: string,
  enabled: boolean,
  by: string,
): Promise<void> {
  if (key.startsWith("builtin:")) {
    if (!BUILTIN_SKILLS.some((b) => b.key === key)) throw new SkillError("No such built-in skill");
  } else if (key.startsWith(TAUGHT_PREFIX)) {
    const [row] = await tx
      .select({ botId: botSkills.botId })
      .from(botSkills)
      .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.id, key.slice(TAUGHT_PREFIX.length))));
    if (!row || (row.botId && row.botId !== botId)) throw new SkillError("No such skill for this bot");
  } else {
    const [row] = await tx
      .select({ scope: skills.scope, botId: skills.botId })
      .from(skills)
      .where(and(eq(skills.tenantId, tenantId), eq(skills.id, key)));
    if (!row || (row.scope === "bot" && row.botId !== botId)) throw new SkillError("No such skill for this bot");
  }
  await tx
    .insert(botSkillSwitches)
    .values({ tenantId, botId, skillKey: key, enabled, updatedBy: by })
    .onConflictDoUpdate({
      target: [botSkillSwitches.tenantId, botSkillSwitches.botId, botSkillSwitches.skillKey],
      set: { enabled, updatedBy: by, updatedAt: new Date() },
    });
}

export interface NewSkill {
  scope: SkillScope;
  ownerUserId?: string | null;
  botId?: string | null;
  packId?: string | null;
  origin: SkillOrigin;
  status?: "active" | "draft";
  createdBy: string;
}

/** Same name in the same place (the workspace, one person's, one bot's): refused, so names stay unambiguous. */
async function nameTaken(tx: Tx, tenantId: string, name: string, s: NewSkill, exceptId?: string): Promise<boolean> {
  const place =
    s.scope === "personal"
      ? and(eq(skills.scope, "personal"), eq(skills.ownerUserId, s.ownerUserId ?? ""))
      : s.scope === "bot"
        ? and(eq(skills.scope, "bot"), eq(skills.botId, s.botId ?? ""))
        : inArray(skills.scope, ["workspace", "pack", "library"]);
  const rows = await tx
    .select({ id: skills.id })
    .from(skills)
    .where(and(eq(skills.tenantId, tenantId), eq(skills.name, name), eq(skills.status, "active"), place));
  return rows.some((r) => r.id !== exceptId);
}

export async function insertSkill(tx: Tx, tenantId: string, d: SkillDraft, s: NewSkill): Promise<SkillRow> {
  if ((s.status ?? "active") === "active" && (await nameTaken(tx, tenantId, d.name, s)))
    throw new SkillError(`A skill named ${d.name} already exists here; rename it or edit the existing one`);
  const [row] = await tx
    .insert(skills)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      scope: s.scope,
      ownerUserId: s.scope === "personal" ? (s.ownerUserId ?? null) : null,
      botId: s.scope === "bot" ? (s.botId ?? null) : null,
      packId: s.packId ?? null,
      name: d.name,
      description: d.description,
      body: d.body,
      files: d.files,
      status: s.status ?? "active",
      origin: s.origin,
      scan: d.scan,
      createdBy: s.createdBy,
    })
    .returning();
  return row!;
}

export async function updateSkill(
  tx: Tx,
  tenantId: string,
  row: SkillRow,
  d: SkillDraft,
  keepFiles = true,
): Promise<SkillRow> {
  if (
    await nameTaken(
      tx,
      tenantId,
      d.name,
      {
        scope: row.scope,
        ownerUserId: row.ownerUserId,
        botId: row.botId,
        origin: row.origin,
        createdBy: row.createdBy,
      },
      row.id,
    )
  )
    throw new SkillError(`A skill named ${d.name} already exists here`);
  const [out] = await tx
    .update(skills)
    .set({
      name: d.name,
      description: d.description,
      body: d.body,
      files: keepFiles && !d.files.length ? row.files : d.files,
      scan: keepFiles && !d.files.length ? { ...d.scan, scripts: row.scan.scripts } : d.scan,
      status: "active",
      updatedAt: new Date(),
    })
    .where(and(eq(skills.tenantId, tenantId), eq(skills.id, row.id)))
    .returning();
  return out!;
}

export async function getSkill(tx: Tx, tenantId: string, id: string): Promise<SkillRow | undefined> {
  const [r] = await tx
    .select()
    .from(skills)
    .where(and(eq(skills.tenantId, tenantId), eq(skills.id, id)));
  return r;
}

/** Remove a skill and every bot's switch for it. */
export async function deleteSkill(tx: Tx, tenantId: string, id: string): Promise<void> {
  await tx
    .delete(botSkillSwitches)
    .where(and(eq(botSkillSwitches.tenantId, tenantId), eq(botSkillSwitches.skillKey, id)));
  await tx.delete(skills).where(and(eq(skills.tenantId, tenantId), eq(skills.id, id)));
}

/** Skills a person may see on the Skills page: everything but other people's own and drafts of others. */
export async function listSkillRows(
  tx: Tx,
  tenantId: string,
  viewer: { userId: string; isAdmin: boolean },
): Promise<SkillRow[]> {
  const rows = await tx
    .select()
    .from(skills)
    .where(and(eq(skills.tenantId, tenantId), or(isNull(skills.ownerUserId), eq(skills.ownerUserId, viewer.userId))))
    .orderBy(desc(skills.updatedAt));
  return rows.filter((r) =>
    r.scope === "personal"
      ? r.ownerUserId === viewer.userId
      : r.scope !== "bot" || viewer.isAdmin || r.status === "active",
  );
}
