/**
 * The Library page (/library, admins) in the web app: the list (Inferazo's signed catalog, the workspace's shared
 * items, community items), previews, installs (a copy into the workspace, routines paused) and uninstalls, sharing a
 * bot as a template, and bot files. The catalog and the file format: packages/bots/src/library.ts. (Not to be
 * confused with /ask/library, the workspace's media library, in library.ts.)
 */
import {
  BOT_FILE_FORMAT,
  type BotFile,
  type BotTemplate,
  BUILTIN_SKILLS,
  buildSkill,
  cleanTemplate,
  getBot,
  INFERAZO_LIBRARY,
  insertSkill,
  LIBRARY_SIGNATURE,
  type LibraryItem,
  normaliseBot,
  parseCron,
  parseSkillMd,
  SkillError,
  skillsForBot,
  type TemplateRoutine,
  type TemplateSkill,
  verifyLibrary,
} from "@inferazo/bots/web";
import {
  botSkillSwitches,
  bots,
  connectors,
  type LibraryAdded,
  libraryInstalls,
  type libraryItems,
  logActivity,
  routines,
  skills,
  type Tx,
  tenantSettings,
} from "@inferazo/db";
import { and, eq, inArray } from "drizzle-orm";
import type { TenantContext } from "./context";
import { HttpError } from "./http";

export type ItemRow = typeof libraryItems.$inferSelect;
export type Template = Pick<LibraryItem, "kind" | "name" | "description" | "bot" | "skill" | "routine">;

let verdict: ReturnType<typeof verifyLibrary> | null = null;
/** The catalog's signature check, once per process (the catalog is code: it cannot change while running). */
export function libraryVerdict() {
  verdict ??= verifyLibrary(LIBRARY_SIGNATURE);
  return verdict;
}

/** Kinds of app a template may need, in words, and which connector kinds count as one. */
export const NEED_LABELS: Record<string, { label: string; kinds: string[] }> = {
  mail: { label: "Email", kinds: ["imap", "gmail", "outlook_mail", "microsoft", "google"] },
  calendar: { label: "Calendar", kinds: ["google_calendar", "outlook_calendar", "caldav", "microsoft", "google"] },
  files: { label: "Files", kinds: ["google_drive", "onedrive", "local_files", "webdav", "microsoft", "google"] },
  chat: { label: "Team chat", kinds: ["slack", "teams"] },
  crm: { label: "CRM", kinds: ["twenty", "hubspot"] },
  accounting: { label: "Accounting", kinds: ["quickbooks", "xero"] },
};

export interface Preview {
  kind: string;
  name: string;
  description: string;
  verified: boolean;
  source: "inferazo" | "workspace" | "community" | "file";
  bot?: {
    name: string;
    instructions: string;
    approvalEffects: string[];
    builtinSkills: string[];
    skills: { name: string; description: string }[];
    routines: { name: string; when: string }[];
    needs: { id: string; label: string; connected: string[] }[];
  };
  skill?: { name: string; description: string; body: string; nameTaken: boolean };
  routine?: { name: string; when: string; instructions: string };
}

/** "0 8 * * 1-5" in plain words, or the cron itself when it is not one of the usual shapes. */
export function cronWords(cron: string): string {
  const days: Record<string, string> = {
    "*": "every day",
    "1-5": "every weekday",
    "1": "every Monday",
    "2": "every Tuesday",
    "3": "every Wednesday",
    "4": "every Thursday",
    "5": "every Friday",
    "6": "every Saturday",
    "0": "every Sunday",
  };
  const m = /^(\d{1,2}) (\d{1,2}) (\S+) \* (\S+)$/.exec(cron.trim());
  if (!m) return `on schedule ${cron}`;
  const at = `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}`;
  if (m[3] !== "*") return `on day ${m[3]} of each month at ${at}`;
  return `${days[m[4]!] ?? `on days ${m[4]}`} at ${at}`;
}

async function connectedNeeds(tx: Tx, tenantId: string, needs: string[]) {
  const rows = await tx
    .select({ kind: connectors.kind, name: connectors.name, status: connectors.status })
    .from(connectors)
    .where(eq(connectors.tenantId, tenantId));
  return needs.map((id) => {
    const n = NEED_LABELS[id] ?? { label: id, kinds: [id] };
    return {
      id,
      label: n.label,
      connected: rows.filter((r) => r.status === "ready" && n.kinds.includes(r.kind)).map((r) => r.name),
    };
  });
}

async function workspaceSkillNames(tx: Tx, tenantId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ name: skills.name })
    .from(skills)
    .where(and(eq(skills.tenantId, tenantId), inArray(skills.scope, ["workspace", "pack", "library"])));
  return new Set(rows.map((r) => r.name));
}

export async function preview(
  tx: Tx,
  tenantId: string,
  item: Template,
  source: Preview["source"],
  verified: boolean,
): Promise<Preview> {
  const out: Preview = { kind: item.kind, name: item.name, description: item.description, verified, source };
  if (item.bot) {
    const b = item.bot;
    out.bot = {
      name: b.name,
      instructions: b.instructions,
      approvalEffects: [...new Set(["send", "submit", "buy", "delete", ...(b.approvalEffects ?? [])])],
      builtinSkills: (b.builtinSkills ?? []).filter((n) => BUILTIN_SKILLS.some((s) => s.name === n)),
      skills: (b.skills ?? []).map((s) => ({ name: s.name, description: s.description })),
      routines: (b.routines ?? []).map((r) => ({
        name: r.name,
        when: `${cronWords(r.cron)}, paused until you switch it on`,
      })),
      needs: await connectedNeeds(tx, tenantId, b.needs ?? []),
    };
  }
  if (item.skill) {
    const taken = await workspaceSkillNames(tx, tenantId);
    out.skill = { ...item.skill, nameTaken: taken.has(item.skill.name) };
  }
  if (item.routine)
    out.routine = { ...item.routine, when: `${cronWords(item.routine.cron)}, paused until you switch it on` };
  return out;
}

/** A free bot name: "Front Desk", else "Front Desk 2", ... (bot names allow letters, digits, spaces, . _ -). */
async function freeBotName(tx: Tx, tenantId: string, name: string): Promise<string> {
  const taken = new Set(
    (await tx.select({ name: bots.name }).from(bots).where(eq(bots.tenantId, tenantId))).map((r) => r.name),
  );
  const base =
    name
      .replace(/[^A-Za-z0-9 ._-]/g, "")
      .trim()
      .slice(0, 36) || "Bot";
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
  throw new HttpError(409, "Too many bots with that name");
}

async function workspaceZone(tx: Tx, tenantId: string): Promise<string> {
  const [s] = await tx
    .select({ tz: tenantSettings.timezone })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return s?.tz || "UTC";
}

async function addRoutine(tx: Tx, ctx: TenantContext, botId: string, r: TemplateRoutine, tz: string): Promise<string> {
  try {
    parseCron(r.cron);
  } catch {
    throw new HttpError(422, `The routine "${r.name}" has a schedule this server can't read (${r.cron})`);
  }
  if (!r.instructions.trim()) throw new HttpError(422, `The routine "${r.name}" has no instructions`);
  const id = crypto.randomUUID();
  await tx.insert(routines).values({
    id,
    tenantId: ctx.tenantId,
    botId,
    name: r.name.slice(0, 120),
    trigger: "schedule",
    cron: r.cron,
    timezone: tz,
    instructions: r.instructions,
    // Installed paused: nothing runs until a person looks at it and switches it on.
    enabled: false,
    nextRunAt: null,
    createdBy: ctx.userId,
  });
  return id;
}

const draftOf = (s: TemplateSkill) =>
  buildSkill([
    { path: "SKILL.md", bytes: new TextEncoder().encode(s.body) },
    ...(s.files ?? []).map((f) => ({ path: f.path, bytes: new Uint8Array(Buffer.from(f.b64, "base64")) })),
  ]);

/** Copy a bot template into the workspace: the bot (documents read-only, no apps), its own skills, routines paused. */
export async function installBot(
  tx: Tx,
  ctx: TenantContext,
  tpl: BotTemplate,
  itemKey: string,
): Promise<{ botId: string; name: string; added: LibraryAdded }> {
  const name = await freeBotName(tx, ctx.tenantId, tpl.name);
  let b: ReturnType<typeof normaliseBot>;
  try {
    b = normaliseBot({
      name,
      instructions: tpl.instructions,
      // Only the workspace's documents (read) and routines, like any new bot; apps are allowed per bot on Apps.
      scopes: { workspace: "read", routines: "read_write" },
      approvalEffects: tpl.approvalEffects ?? [],
      sendCapPerDay: tpl.sendCapPerDay ?? 20,
      maxMinutes: tpl.maxMinutes ?? 10,
      maxToolCalls: tpl.maxToolCalls ?? 40,
    } as any);
  } catch (e) {
    throw new HttpError(422, `This bot can't be installed: ${(e as Error).message}`);
  }
  const botId = crypto.randomUUID();
  await tx.insert(bots).values({
    id: botId,
    tenantId: ctx.tenantId,
    createdBy: ctx.userId,
    ...b,
    avatar: tpl.avatar ?? null,
  } as any);
  const added: LibraryAdded = { bots: [botId], skills: [], routines: [] };
  try {
    for (const s of tpl.skills ?? []) {
      const row = await insertSkill(tx, ctx.tenantId, draftOf(s), {
        scope: "bot",
        botId,
        origin: { kind: "library", itemId: itemKey },
        createdBy: ctx.userId,
      });
      added.skills.push(row.id);
    }
  } catch (e) {
    if (e instanceof SkillError) throw new HttpError(422, `A skill in this bot is not valid: ${e.message}`);
    throw e;
  }
  const tz = await workspaceZone(tx, ctx.tenantId);
  for (const r of tpl.routines ?? []) added.routines.push(await addRoutine(tx, ctx, botId, r, tz));
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action: "bot.create",
    targetType: "bot",
    targetId: botId,
    detail: { name, from: itemKey },
  });
  return { botId, name, added };
}

/** A library skill: a workspace-wide skill (scope library), removed again with its install. */
export async function installSkill(
  tx: Tx,
  ctx: TenantContext,
  s: TemplateSkill,
  itemKey: string,
): Promise<LibraryAdded> {
  try {
    const row = await insertSkill(tx, ctx.tenantId, draftOf(s), {
      scope: "library",
      packId: itemKey,
      origin: { kind: "library", itemId: itemKey },
      createdBy: ctx.userId,
    });
    return { bots: [], skills: [row.id], routines: [] };
  } catch (e) {
    if (e instanceof SkillError) throw new HttpError(422, e.message, "skill_invalid");
    throw e;
  }
}

export async function recordInstall(
  tx: Tx,
  ctx: TenantContext,
  i: { itemKey: string; kind: string; name: string; added: LibraryAdded },
) {
  const id = crypto.randomUUID();
  await tx.insert(libraryInstalls).values({ id, tenantId: ctx.tenantId, ...i, installedBy: ctx.userId });
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action: "library.install",
    targetType: "library_install",
    targetId: id,
    detail: {
      name: i.name,
      item: i.itemKey,
      bots: i.added.bots.length,
      skills: i.added.skills.length,
      routines: i.added.routines.length,
    },
  });
  return id;
}

/** Remove what an install added (bots go with their own skills and routines). */
export async function uninstall(tx: Tx, ctx: TenantContext, installId: string): Promise<{ botIds: string[] }> {
  const [ins] = await tx
    .select()
    .from(libraryInstalls)
    .where(and(eq(libraryInstalls.tenantId, ctx.tenantId), eq(libraryInstalls.id, installId)));
  if (!ins) throw new HttpError(404, "Not found");
  const a = ins.added;
  if (a.routines.length)
    await tx.delete(routines).where(and(eq(routines.tenantId, ctx.tenantId), inArray(routines.id, a.routines)));
  if (a.skills.length) {
    await tx
      .delete(botSkillSwitches)
      .where(and(eq(botSkillSwitches.tenantId, ctx.tenantId), inArray(botSkillSwitches.skillKey, a.skills)));
    await tx.delete(skills).where(and(eq(skills.tenantId, ctx.tenantId), inArray(skills.id, a.skills)));
  }
  if (a.bots.length) await tx.delete(bots).where(and(eq(bots.tenantId, ctx.tenantId), inArray(bots.id, a.bots)));
  await tx
    .delete(libraryInstalls)
    .where(and(eq(libraryInstalls.tenantId, ctx.tenantId), eq(libraryInstalls.id, installId)));
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action: "library.uninstall",
    targetType: "library_install",
    targetId: installId,
    detail: { name: ins.name, item: ins.itemKey },
  });
  return { botIds: a.bots };
}

/** A bot as a template (for "Share as template" and export): its job, its own skills, its scheduled routines. */
export async function botAsTemplate(tx: Tx, tenantId: string, botId: string): Promise<BotTemplate> {
  const bot = await getBot(tx, tenantId, botId);
  if (!bot) throw new HttpError(404, "Not found");
  const own = (await skillsForBot(tx, tenantId, botId)).filter((s) => s.source === "bot");
  const rs = await tx
    .select()
    .from(routines)
    .where(and(eq(routines.tenantId, tenantId), eq(routines.botId, botId)));
  return cleanTemplate({
    name: bot.name,
    instructions: bot.instructions,
    approvalEffects: bot.approvalEffects,
    sendCapPerDay: bot.sendCapPerDay,
    maxMinutes: bot.maxMinutes,
    maxToolCalls: bot.maxToolCalls,
    avatar: bot.avatar,
    skills: own.map((s) => ({ name: s.name, description: s.description, body: s.body, files: s.files })),
    // Only scheduled routines travel: other triggers point at this workspace's own mailboxes and addresses.
    routines: rs
      .filter((r) => r.trigger === "schedule" && r.cron)
      .map((r) => ({ name: r.name, cron: r.cron!, instructions: r.instructions })),
  });
}

export function botFile(tpl: BotTemplate): BotFile {
  return { format: BOT_FILE_FORMAT, exportedAt: new Date().toISOString(), bot: tpl };
}

/** A shared or imported item's template, checked again whenever it is read (it came from outside the code). */
export function itemTemplate(row: ItemRow): Template {
  const base = { kind: row.kind as LibraryItem["kind"], name: row.name, description: row.description };
  if (row.kind === "bot") return { ...base, bot: cleanTemplate(row.payload) };
  if (row.kind === "skill") {
    const body = String((row.payload as { body?: unknown }).body ?? "");
    const p = parseSkillMd(body);
    return { ...base, skill: { name: p.name, description: p.description, body } };
  }
  const r = row.payload as Partial<TemplateRoutine>;
  return {
    ...base,
    routine: {
      name: String(r.name ?? row.name),
      cron: String(r.cron ?? ""),
      instructions: String(r.instructions ?? ""),
    },
  };
}

export const inferazoItem = (id: string) => INFERAZO_LIBRARY.find((i) => i.id === id);
