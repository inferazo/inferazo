/**
 * A bot's own memory (packages/db/src/memory.ts, owner_type "bot"). Separate from every person's memory: a bot never
 * reads a person's memories, and people's chats never read a bot's.
 *
 * - Recall: at the start of a run, the bot's memories relevant to its input are added to its system prompt as
 *   background (when the workspace allows memory and the bot's memory is not paused).
 * - Learn: only when an admin turned on "Remember things from its runs" for the bot, it gets one tool,
 *   memory.remember, to save a short note. Secrets are refused; near-duplicates are skipped. The note is metered as
 *   part of the run's own model calls (no extra model call).
 */
import {
  type Db,
  getMemoryPrefs,
  logActivity,
  looksSecret,
  type MemoryOwner,
  memoryPromptBlock,
  memoryVectors,
  rankMemories,
  saveMemories,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { eq } from "drizzle-orm";
import type { ToolDef } from "./types";

export const MEMORY_TOOL_NAME = "memory.remember";

export const MEMORY_TOOL: ToolDef = {
  name: MEMORY_TOOL_NAME,
  connector: "memory",
  effect: "write",
  description:
    "Save one short note for your future runs (a lasting fact or preference you learned, e.g. \"The Smith account's " +
    'contact is Jane Doe"). Never save passwords, codes, keys or account numbers. Admins can see and delete notes.',
  inputSchema: {
    type: "object",
    properties: { note: { type: "string", description: "One short sentence, at most 300 characters" } },
    required: ["note"],
    additionalProperties: false,
  },
};

export interface BotMemoryDeps {
  embed(texts: string[]): Promise<number[][]>;
}

export interface BotMemoryState {
  /** Background lines for the system prompt ("" when none). */
  block: string;
  /** The memory tool is offered. */
  canSave: boolean;
}

async function embedOne(d: BotMemoryDeps, text: string): Promise<number[] | null> {
  try {
    return (await d.embed([text]))[0] ?? null;
  } catch {
    return null;
  }
}

export async function botMemoryState(
  db: Db,
  d: BotMemoryDeps | undefined,
  tenantId: string,
  botId: string,
  input: string,
): Promise<BotMemoryState> {
  if (!d) return { block: "", canSave: false };
  const owner: MemoryOwner = { type: "bot", id: botId };
  const s = await withTenant(db, tenantId, async (tx) => {
    const [ws] = await tx
      .select({ allow: tenantSettings.allowMemory })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, tenantId));
    return {
      allow: ws?.allow ?? false,
      prefs: await getMemoryPrefs(tx, tenantId, owner),
      rows: await memoryVectors(tx, tenantId, owner),
    };
  });
  if (!s.allow || s.prefs.paused) return { block: "", canSave: false };
  let block = "";
  if (s.rows.length > 0 && input.trim()) {
    const qv = await embedOne(d, input.slice(0, 2000));
    if (qv) block = memoryPromptBlock(rankMemories(qv, s.rows), "bot");
  }
  return { block, canSave: s.prefs.remember };
}

/** memory.remember: returns the text the bot sees. */
export async function rememberForBot(
  db: Db,
  d: BotMemoryDeps,
  run: { tenantId: string; id: string },
  bot: { id: string; name: string },
  args: Record<string, unknown>,
): Promise<{ ok: boolean; content: string }> {
  const note = typeof args.note === "string" ? args.note : "";
  if (looksSecret(note))
    return { ok: false, content: "Not saved: notes can't hold passwords, codes, keys or numbers." };
  const embedding = await embedOne(d, note);
  const ids = await withTenant(db, run.tenantId, async (tx) => {
    const saved = await saveMemories(tx, run.tenantId, { type: "bot", id: bot.id }, [{ text: note, embedding }], {
      type: "bot_run",
      id: run.id,
    });
    if (saved.length > 0) {
      await logActivity(tx, {
        tenantId: run.tenantId,
        actorEmail: `bot:${bot.name}`,
        action: "memory.add",
        targetType: "bot",
        targetId: bot.id,
        detail: { whose: "bot", count: saved.length, memory_source: "bot_run" },
      });
    }
    return saved;
  });
  return ids.length > 0
    ? { ok: true, content: "Saved for your future runs." }
    : { ok: true, content: "Already remembered (or too short or long to save)." };
}
