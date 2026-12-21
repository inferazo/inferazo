/**
 * Memory across chats in Ask (rules and storage: packages/db/src/memory.ts).
 *
 * - Recall: before an answer, the question is embedded on our own embedder and compared with the person's own
 *   memories only (tenant_id + user filter, RLS underneath); the relevant ones (at most 5) go into the system prompt
 *   as background, and their ids are kept on the answer for the "Used 2 memories" chip.
 * - Learn: after an answer, only when the person turned on "Remember things from my chats" (off by default), the
 *   workspace allows memory and memory is not paused, one small model call proposes up to 3 short items from the
 *   person's message. Secrets are filtered out; near-duplicates are skipped. Metered like every model call.
 * - The activity log records that memories were saved, used, edited or deleted, never their text.
 */
import {
  asksAboutPerson,
  getMemoryPrefs,
  logActivity,
  MEMORY_EXTRACT_SYSTEM,
  type MemoryOwner,
  memoryQueries,
  memoryVectors,
  parseProposedMemories,
  rankMemories,
  saveMemories,
  type tenantSettings,
  withTenant,
} from "@inferazo/db";
import type { ChatMessage, ChatResult } from "@inferazo/models";
import type { TenantContext } from "./context";
import { db, embedder } from "./services";

type Settings = typeof tenantSettings.$inferSelect;

/** The smallest message worth reading for memories ("thanks" and "ok" are not). */
export const LEARN_MIN_CHARS = 20;
/** Only the start of a long message (pasted code, a long email) is read for memories. */
export const LEARN_MAX_CHARS = 2000;
export const LEARN_MAX_TOKENS = 200;

export const userOwner = (ctx: TenantContext): MemoryOwner => ({ type: "user", id: ctx.userId });

export async function embedOne(text: string): Promise<number[] | null> {
  try {
    const [v] = await embedder().embed([text]);
    return v ?? null;
  } catch {
    return null;
  }
}

/** Relevant memories for this question, or none (memory off, paused, empty, or the embedder is down). */
export async function recallForQuestion(ctx: TenantContext, settings: Settings, question: string) {
  if (!settings.allowMemory) return [];
  const owner = userOwner(ctx);
  const { rows, prefs } = await withTenant(db(), ctx.tenantId, async (tx) => ({
    prefs: await getMemoryPrefs(tx, ctx.tenantId, owner),
    rows: await memoryVectors(tx, ctx.tenantId, owner),
  }));
  if (prefs.paused || rows.length === 0) return [];
  // The question and its parts in one embedder call; a memory counts when it matches any of them.
  const texts = memoryQueries(question);
  const vs = await embedder()
    .embed(texts)
    .catch(() => [] as number[][]);
  if (vs.length === 0) return [];
  return rankMemories(vs, rows, undefined, asksAboutPerson(question) ? -1 : undefined);
}

/** Should the person's message be read for new memories? */
export async function learningOn(ctx: TenantContext, settings: Settings): Promise<boolean> {
  if (!settings.allowMemory) return false;
  const prefs = await withTenant(db(), ctx.tenantId, (tx) => getMemoryPrefs(tx, ctx.tenantId, userOwner(ctx)));
  return prefs.remember && !prefs.paused;
}

/**
 * Propose and save memories from one message. `chat` is the same metered model call Ask uses. Never throws: a
 * failure here must not fail the answer that was already given.
 */
export async function learnFromMessage(
  ctx: TenantContext,
  chatId: string,
  question: string,
  chat: (messages: ChatMessage[], opts: { maxTokens: number; temperature: number }) => Promise<ChatResult>,
  onModelCall: (r: ChatResult) => Promise<void>,
): Promise<string[]> {
  try {
    const text = question.trim().slice(0, LEARN_MAX_CHARS);
    if (text.length < LEARN_MIN_CHARS) return [];
    const r = await chat(
      [
        { role: "system", content: MEMORY_EXTRACT_SYSTEM },
        { role: "user", content: `The person's message:\n"""\n${text}\n"""` },
      ],
      { maxTokens: LEARN_MAX_TOKENS, temperature: 0 },
    );
    await onModelCall(r);
    const items = parseProposedMemories(r.text);
    if (items.length === 0) return [];
    const withVectors = await Promise.all(items.map(async (t) => ({ text: t, embedding: await embedOne(t) })));
    return await withTenant(db(), ctx.tenantId, async (tx) => {
      const ids = await saveMemories(tx, ctx.tenantId, userOwner(ctx), withVectors, { type: "chat", id: chatId });
      if (ids.length > 0) {
        await logActivity(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          actorEmail: ctx.email,
          action: "memory.add",
          targetType: "chat",
          targetId: chatId,
          detail: { whose: "user", count: ids.length, memory_source: "chat" },
        });
      }
      return ids;
    });
  } catch (e) {
    ctx.log.warn("memory learn failed", { error: (e as Error).message });
    return [];
  }
}

/** Adds the memory block to the prompt's system message (or puts one first). */
export function withMemoryBlock(messages: ChatMessage[], block: string): ChatMessage[] {
  if (!block) return messages;
  const i = messages.findIndex((m) => m.role === "system");
  if (i < 0) return [{ role: "system", content: block.trim() }, ...messages];
  return messages.map((m, j) => (j === i ? { ...m, content: `${String(m.content)}${block}` } : m));
}
