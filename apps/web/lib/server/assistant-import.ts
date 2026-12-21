import {
  IMPORT_SOURCES,
  ImportError,
  type ImportInput,
  type ImportSource,
  importWarnings,
  previewOf,
  readImport,
  SOURCE_LABEL,
} from "@inferazo/bots/web";
import {
  bots,
  chats,
  cleanMemoryText,
  logActivity,
  messages,
  saveMemories,
  spacesOfUser,
  withSpaceScope,
  withTenant,
} from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { createBotRecord } from "./bot-create";
import type { TenantContext } from "./context";
import { ingestUpload } from "./documents";
import { HttpError } from "./http";
import { embedOne } from "./memory";
import { db } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Import from another assistant (gap list item 8; docs/guides/import.md). Two steps, both parsing the upload on this
 * server with packages/bots/src/assistant-import.ts (no model, no outside service):
 *
 *   previewImport: read the export and the pasted text, return what was found. Nothing is stored.
 *   commitImport:  the browser sends the same file and text again with what the person picked, the bot's name and
 *                  instructions as they confirmed them, and the space. Then, in that space: a new bot (its
 *                  instructions shown and confirmed first), its memory, read-only imported chats ("Imported from
 *                  ChatGPT on <date>") and the project files as documents.
 *
 * Making a bot follows New Bot's rule (admins); the workspace switch is tenant_settings.allow_assistant_import.
 * Imported text is untrusted: warnings come from injectionSignals(); imported chats never go to a model as history.
 */
export const MAX_IMPORT_CHATS = 500;
const isAdmin = (ctx: TenantContext) => ctx.role === "owner" || ctx.role === "admin";

async function assertAllowed(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only admins can make bots, so only admins can import one", "forbidden");
  const s = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  if (!s.allowAssistantImport)
    throw new HttpError(403, "Your admin has turned off importing from other assistants", "import_off");
  assertTrialActive(s);
  return s;
}

/** The parts of the multipart form both steps take. */
async function inputOf(form: FormData): Promise<ImportInput> {
  const source = String(form.get("source") ?? "") as ImportSource;
  if (!IMPORT_SOURCES.includes(source)) throw new HttpError(400, "Pick ChatGPT, Claude, Grok or Grok Bot");
  const f = form.get("file");
  let file: ImportInput["file"] = null;
  if (f instanceof File && f.size > 0) {
    if (f.size > 100 * 1024 * 1024) throw new HttpError(413, "Exports up to 100 MB can be imported");
    file = { name: f.name || "export", bytes: new Uint8Array(await f.arrayBuffer()) };
  }
  const text = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : null;
  };
  return { source, file, instructions: text("instructions"), memories: text("memories"), name: text("name") };
}

function read(input: ImportInput) {
  try {
    return readImport(input);
  } catch (e) {
    if (e instanceof ImportError) throw new HttpError(400, e.message, "import_unreadable");
    throw e;
  }
}

export async function previewImport(ctx: TenantContext, form: FormData) {
  await assertAllowed(ctx);
  const bundle = read(await inputOf(form));
  const spaces = await withTenant(db(), ctx.tenantId, (tx) => spacesOfUser(tx, ctx.tenantId, ctx.userId));
  return {
    ...previewOf(bundle),
    spaces: spaces.map((s) => ({ id: s.id, name: s.name })),
    currentSpaceId: ctx.spaceId ?? null,
  };
}

export interface ImportPick {
  /** The bot to make: a candidate's key (or null for none), with the name and instructions as the person left them. */
  bot?: { key: string | null; name?: string; instructions?: string; confirmed?: boolean } | null;
  memories?: string[];
  chats?: string[];
  files?: string[];
  spaceId?: string;
}

/** A free name: "Tax desk", else "Tax desk imported", "Tax desk imported 2"... (bot names allow no brackets). */
async function freeName(ctx: TenantContext, name: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const n = (i === 0 ? name : `${name.slice(0, 28)} imported${i > 1 ? ` ${i}` : ""}`).slice(0, 40);
    const [hit] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select({ id: bots.id })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.name, n))),
    );
    if (!hit) return n;
  }
  throw new HttpError(409, "A bot with that name already exists");
}

export async function commitImport(ctx: TenantContext, form: FormData) {
  const settings = await assertAllowed(ctx);
  const input = await inputOf(form);
  let pick: ImportPick;
  try {
    pick = JSON.parse(String(form.get("pick") ?? "{}")) as ImportPick;
  } catch {
    throw new HttpError(400, "Say what to import");
  }
  const bundle = read(input);
  const label = SOURCE_LABEL[input.source];

  // The space: one of the person's own.
  const mine = await withTenant(db(), ctx.tenantId, (tx) => spacesOfUser(tx, ctx.tenantId, ctx.userId));
  const space = mine.find((s) => s.id === (pick.spaceId || ctx.spaceId)) ?? null;
  if (!space) throw new HttpError(400, "Pick a space you are in");

  const chatKeys = new Set(Array.isArray(pick.chats) ? pick.chats.map(String) : []);
  const memKeys = new Set(Array.isArray(pick.memories) ? pick.memories.map(String) : []);
  const fileKeys = new Set(Array.isArray(pick.files) ? pick.files.map(String) : []);
  if (chatKeys.size > MAX_IMPORT_CHATS)
    throw new HttpError(400, `Import up to ${MAX_IMPORT_CHATS} conversations at a time`);
  const chosenChats = bundle.chats.filter((c) => chatKeys.has(c.key));
  const chosenMems = bundle.memories.filter((m) => memKeys.has(m.key));
  const chosenFiles = bundle.files.filter((f) => fileKeys.has(f.key));

  // The bot: its instructions as the person confirmed them (they may have edited them in the preview).
  let botInput: { name: string; instructions: string; candidate: string | null } | null = null;
  if (pick.bot) {
    const cand = pick.bot.key ? bundle.bots.find((b) => b.key === pick.bot?.key) : null;
    if (pick.bot.key && !cand) throw new HttpError(400, "That bot is not in this export");
    const name = (pick.bot.name ?? cand?.name ?? "").trim().slice(0, 40);
    const instructions = (pick.bot.instructions ?? cand?.instructions ?? "").trim();
    if (!name) throw new HttpError(400, "Give the bot a name");
    if (!instructions) throw new HttpError(400, "Give the bot its instructions");
    if (pick.bot.confirmed !== true)
      throw new HttpError(400, "Read the bot's instructions and tick that they are what you want", "confirm");
    botInput = { name, instructions, candidate: cand?.key ?? null };
  }
  if (chosenMems.length > 0 && !botInput)
    throw new HttpError(400, "Memories go into a bot's memory: make a bot too, or leave the memories out");
  if (chosenMems.length > 0 && !settings.allowMemory)
    throw new HttpError(403, "Your workspace admin has turned memory off", "memory_off");
  if (!botInput && chosenChats.length + chosenFiles.length === 0) throw new HttpError(400, "Pick something to import");

  const at = new Date();
  return withSpaceScope(space.id, async () => {
    let botId: string | null = null;
    let botName: string | null = null;
    if (botInput) {
      const name = await freeName(ctx, botInput.name);
      const row = await createBotRecord(
        ctx,
        { name, instructions: botInput.instructions },
        { importedFrom: input.source, warnings: importWarnings(botInput.instructions, true) },
      );
      if (!row) throw new HttpError(409, "A bot with that name already exists");
      botId = row.id;
      botName = row.name;
    }

    let memoriesSaved = 0;
    if (botId && chosenMems.length > 0) {
      const items = await Promise.all(
        chosenMems
          .map((m) => cleanMemoryText(m.text))
          .filter((t): t is string => !!t)
          .map(async (t) => ({ text: t, embedding: await embedOne(t) })),
      );
      const ids = await withTenant(db(), ctx.tenantId, (tx) =>
        saveMemories(tx, ctx.tenantId, { type: "bot", id: botId as string }, items, { type: "import" }),
      );
      memoriesSaved = ids.length;
    }

    // Chats: the person's own, read-only, each message keeping its original time when the export had one.
    const chatIds: string[] = [];
    await withTenant(db(), ctx.tenantId, async (tx) => {
      for (const c of chosenChats) {
        const id = crypto.randomUUID();
        const created = c.createdAt ? new Date(c.createdAt) : at;
        await tx.insert(chats).values({
          id,
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          title: c.title.slice(0, 200),
          mode: "general",
          importedFrom: input.source,
          importedAt: at,
          createdAt: created,
          updatedAt: created,
        });
        let last = created.getTime();
        const rows = c.messages.map((m) => {
          // Keep the order even where the export has no times (or equal ones).
          const t = Math.max(m.at ? new Date(m.at).getTime() : last + 1000, last + 1);
          last = t;
          return {
            id: crypto.randomUUID(),
            tenantId: ctx.tenantId,
            chatId: id,
            role: m.role,
            content: m.text,
            model: m.role === "assistant" ? label : null,
            createdAt: new Date(t),
          };
        });
        for (let i = 0; i < rows.length; i += 200) await tx.insert(messages).values(rows.slice(i, i + 200));
        chatIds.push(id);
      }
    });

    // Project files: documents in the space, parsed and indexed like an upload.
    const documentIds: string[] = [];
    for (const f of chosenFiles) {
      const name = /\.(txt|md|markdown|csv)$/i.test(f.name) ? f.name : `${f.name}.txt`;
      const doc = await ingestUpload(ctx, new File([f.text], name, { type: "text/plain" }));
      if (doc?.id) documentIds.push(doc.id);
    }

    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "import.assistant",
        targetType: botId ? "bot" : "space",
        targetId: botId ?? space.id,
        detail: {
          source: input.source,
          bot: botName,
          memories: memoriesSaved,
          chats: chatIds.length,
          files: documentIds.length,
          space: space.name,
        },
      }),
    );
    return {
      botId,
      botName,
      memories: memoriesSaved,
      chats: chatIds.length,
      chatIds,
      files: documentIds.length,
      spaceId: space.id,
    };
  });
}
