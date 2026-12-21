/**
 * Import from another assistant (gap list item 8): read ChatGPT's, Claude's or Grok's own data export, plus text the
 * person pastes (custom instructions, a custom GPT's instructions, a Grok Bot's instructions, saved memories), into
 * one bundle the person previews and picks from before anything is saved (apps/web/lib/server/assistant-import.ts).
 *
 * Formats read (all checked against each product's help pages, 18 Dec 2026; see docs/guides/import.md):
 * - ChatGPT: Settings → Data controls → Export data gives a zip with conversations.json: a list of conversations,
 *   each a `mapping` tree of messages (author.role, content.parts) walked from `current_node` back to the root.
 *   Custom instructions, custom GPTs and saved memories are not in that zip: the person pastes them.
 * - Claude: Settings → Privacy → Export data gives a zip with conversations.json (`chat_messages` with sender
 *   human/assistant), projects.json (name, description, `prompt_template` = the project instructions, `docs` = the
 *   project's files with their text) and, when memory is on, memories.json (`conversations_memory`,
 *   `project_memories` by project uuid).
 * - Grok: accounts.x.ai → Download account data gives a zip of JSON whose layout xAI does not document; we read any
 *   JSON in it that holds conversations with `responses` (message, sender, create_time), and the ChatGPT and Claude
 *   shapes too. Grok Bot has no export at all: its instructions and memory are pasted.
 *
 * Everything here is parsing only: no network, no model. Imported text is data from outside: injectionSignals()
 * marks instructions aimed at AI assistants so the preview can show them, and imported chats are read-only history.
 * Limits: the upload 100 MB, the JSON read from it 150 MB, 2,000 conversations listed, 1,000 messages and 20,000
 * characters a message kept, 100 project files of up to 1 MB of text, 200 memory items.
 */
import { cleanMemoryText, looksSecret } from "@inferazo/db";
import { strFromU8, unzipSync } from "fflate";
import { injectionSignals } from "./bot-inbox";

export type ImportSource = "chatgpt" | "claude" | "grok" | "grok_bot";
export const IMPORT_SOURCES: ImportSource[] = ["chatgpt", "claude", "grok", "grok_bot"];
export const SOURCE_LABEL: Record<ImportSource, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  grok: "Grok",
  grok_bot: "Grok Bot",
};

export const IMPORT_LIMITS = {
  uploadBytes: 100 * 1024 * 1024,
  jsonBytes: 150 * 1024 * 1024,
  conversations: 2000,
  messagesPerChat: 1000,
  messageChars: 20_000,
  files: 100,
  fileChars: 1_000_000,
  memories: 200,
  pastedChars: 60_000,
  instructionsChars: 20_000,
};

export class ImportError extends Error {}

export interface ImportedMessage {
  role: "user" | "assistant";
  text: string;
  at: string | null;
}
export interface ImportedChat {
  key: string;
  title: string;
  createdAt: string | null;
  messages: ImportedMessage[];
}
export interface ImportedFile {
  key: string;
  name: string;
  text: string;
  /** The project (bot candidate) it belongs to. */
  botKey: string | null;
}
export interface ImportedMemory {
  key: string;
  text: string;
  /** null = about the person (the whole account); else a project's memory. */
  botKey: string | null;
  warnings: string[];
}
export interface BotCandidate {
  key: string;
  name: string;
  instructions: string;
  /** pasted | project */
  from: "pasted" | "project";
  warnings: string[];
}
export interface ImportBundle {
  source: ImportSource;
  /** What the file turned out to be (a Claude export given as "Grok" is still read). */
  detected: "chatgpt" | "claude" | "grok" | null;
  bots: BotCandidate[];
  memories: ImportedMemory[];
  chats: ImportedChat[];
  files: ImportedFile[];
  /** Plain-words notes for the preview ("Custom instructions are not in ChatGPT's export: paste them"). */
  notes: string[];
  truncated: boolean;
}

export interface ImportInput {
  source: ImportSource;
  file?: { name: string; bytes: Uint8Array } | null;
  /** Custom instructions / a GPT's or Grok Bot's instructions, pasted. */
  instructions?: string | null;
  /** The bot's name for pasted instructions (a GPT's name). */
  name?: string | null;
  /** Saved memories, pasted (one per line, or a paragraph). */
  memories?: string | null;
}

// ---- helpers -------------------------------------------------------------------------------------------------------

/** Warnings for imported text; "talks to an AI assistant" is expected in instructions and only shown elsewhere. */
export function importWarnings(text: string, isInstructions = false): string[] {
  const w = injectionSignals(text.slice(0, 50_000)).filter((x) => !isInstructions || x !== "talks to an AI assistant");
  if (looksSecret(text)) w.push("looks like it holds a password, key or card number");
  return [...new Set(w)];
}

function isoOf(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("$date" in o) return isoOf(o.$date);
    if ("$numberLong" in o) return isoOf(Number(o.$numberLong));
    return null;
  }
  let d: Date;
  if (typeof v === "number") d = new Date(v < 1e11 ? v * 1000 : v);
  else if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) return isoOf(Number(v));
  else d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const titleOf = (raw: unknown, msgs: ImportedMessage[]) => {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (t) return clip(t.replace(/\s+/g, " "), 200);
  const first = msgs.find((m) => m.role === "user")?.text ?? "Imported chat";
  return clip(first.replace(/\s+/g, " ").trim(), 80) || "Imported chat";
};

/** Pasted memories: one item per line or bullet; a paragraph is split into sentences. Secrets are dropped. */
export function splitMemories(text: string): { items: string[]; secrets: number } {
  const lines = text
    .replace(/\r/g, "")
    .split(/\n+/)
    .flatMap((l) => {
      // A heading on its own ("**Work**", "## Work", "Work:") groups the lines under it; it is not a memory.
      if (/^\s*(?:#+\s*[^\n]*|(?:\*\*|__)[^*_]+(?:\*\*|__):?|[^.!?]{1,40}:)\s*$/.test(l)) return [];
      const t = l
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .trim();
      if (t.length <= 300) return [t];
      return t.split(/(?<=[.!?])\s+/);
    })
    .map((t) => t.replace(/^#+\s*/, "").trim())
    .filter((t) => t.length >= 4 && !/^(memories|saved memories|#)/i.test(t) && !/:$/.test(t));
  const items: string[] = [];
  let secrets = 0;
  for (const l of lines) {
    if (looksSecret(l)) {
      secrets++;
      continue;
    }
    const c = cleanMemoryText(l.length > 300 ? clip(l, 296) : l);
    if (c && !items.some((x) => x.toLowerCase() === c.toLowerCase())) items.push(c);
    if (items.length >= IMPORT_LIMITS.memories) break;
  }
  return { items, secrets };
}

// ---- reading the upload -------------------------------------------------------------------------------------------

/** The JSON files of an upload (a zip of an export, or one .json file), by their path. */
export function exportJsonFiles(file: { name: string; bytes: Uint8Array }): Map<string, unknown> {
  const { bytes, name } = file;
  if (bytes.length === 0) throw new ImportError("The file is empty");
  if (bytes.length > IMPORT_LIMITS.uploadBytes) throw new ImportError("Exports up to 100 MB can be imported");
  const out = new Map<string, unknown>();
  const parse = (path: string, text: string) => {
    try {
      out.set(path, JSON.parse(text.replace(/^﻿/, "")));
    } catch {
      throw new ImportError(`${path} is not valid JSON`);
    }
  };
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let total = 0;
    let files: Record<string, Uint8Array>;
    try {
      files = unzipSync(bytes, {
        filter: (f) => {
          if (!/\.json$/i.test(f.name) || /(^|\/)(__MACOSX|\.)/.test(f.name)) return false;
          total += f.originalSize;
          if (total > IMPORT_LIMITS.jsonBytes) throw new ImportError("The export unpacks to more than 150 MB of JSON");
          return true;
        },
      });
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError("The zip could not be read");
    }
    for (const [p, data] of Object.entries(files)) parse(p, strFromU8(data));
    if (out.size === 0) throw new ImportError("There is no JSON file in this zip. Upload the export as it came.");
    return out;
  }
  if (/\.json$/i.test(name) || bytes[0] === 0x7b || bytes[0] === 0x5b || bytes[0] === 0xef) {
    parse(name || "export.json", strFromU8(bytes));
    return out;
  }
  throw new ImportError("Upload the export's .zip (or a .json file from it)");
}

const base = (p: string) => p.split("/").pop()?.toLowerCase() ?? "";

// ChatGPT --------------------------------------------------------------------------------------------------------

function chatgptParts(content: unknown): string {
  const c = (content ?? {}) as { parts?: unknown[]; text?: unknown; content_type?: string };
  if (Array.isArray(c.parts)) {
    return c.parts
      .map((p) => (typeof p === "string" ? p : p && typeof p === "object" ? "[attachment]" : ""))
      .filter(Boolean)
      .join("\n");
  }
  return typeof c.text === "string" ? c.text : "";
}

function isChatgptConversations(v: unknown): v is Record<string, unknown>[] {
  return Array.isArray(v) && v.some((c) => c && typeof c === "object" && "mapping" in (c as object));
}

function chatgptChats(list: Record<string, unknown>[]): ImportedChat[] {
  const out: ImportedChat[] = [];
  for (const [i, c] of list.entries()) {
    const mapping = (c.mapping ?? {}) as Record<
      string,
      { parent?: string | null; message?: Record<string, unknown> | null; children?: string[] }
    >;
    // The visible branch: from current_node back to the root (edits and regenerations make other branches).
    let node = typeof c.current_node === "string" ? c.current_node : null;
    if (!node || !mapping[node]) {
      const leaves = Object.entries(mapping).filter(([, n]) => !n.children?.length);
      node = leaves.at(-1)?.[0] ?? null;
    }
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    while (node && mapping[node] && !seen.has(node) && seen.size < 20_000) {
      seen.add(node);
      const m = mapping[node]?.message;
      if (m) chain.push(m);
      node = mapping[node]?.parent ?? null;
    }
    chain.reverse();
    const messages: ImportedMessage[] = [];
    for (const m of chain) {
      const role = (m.author as { role?: string } | undefined)?.role;
      if (role !== "user" && role !== "assistant") continue;
      const meta = (m.metadata ?? {}) as { is_visually_hidden_from_conversation?: boolean };
      if (meta.is_visually_hidden_from_conversation) continue;
      const text = chatgptParts(m.content).trim();
      if (!text) continue;
      messages.push({ role, text: clip(text, IMPORT_LIMITS.messageChars), at: isoOf(m.create_time) });
      if (messages.length >= IMPORT_LIMITS.messagesPerChat) break;
    }
    if (messages.length === 0) continue;
    out.push({
      key: `c:${String(c.conversation_id ?? c.id ?? i)}`,
      title: titleOf(c.title, messages),
      createdAt: isoOf(c.create_time) ?? messages[0]?.at ?? null,
      messages,
    });
  }
  return out;
}

// Claude ---------------------------------------------------------------------------------------------------------

function isClaudeConversations(v: unknown): v is Record<string, unknown>[] {
  return Array.isArray(v) && v.some((c) => c && typeof c === "object" && "chat_messages" in (c as object));
}

function claudeText(m: Record<string, unknown>): string {
  if (Array.isArray(m.content)) {
    const t = (m.content as { type?: string; text?: unknown }[])
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("\n");
    if (t.trim()) return t;
  }
  return typeof m.text === "string" ? m.text : "";
}

function claudeChats(list: Record<string, unknown>[]): ImportedChat[] {
  const out: ImportedChat[] = [];
  for (const [i, c] of list.entries()) {
    const msgs = Array.isArray(c.chat_messages) ? (c.chat_messages as Record<string, unknown>[]) : [];
    const messages: ImportedMessage[] = [];
    for (const m of msgs) {
      const role = m.sender === "human" ? "user" : m.sender === "assistant" ? "assistant" : null;
      if (!role) continue;
      const text = claudeText(m).trim();
      if (!text) continue;
      messages.push({ role, text: clip(text, IMPORT_LIMITS.messageChars), at: isoOf(m.created_at) });
      if (messages.length >= IMPORT_LIMITS.messagesPerChat) break;
    }
    if (messages.length === 0) continue;
    out.push({
      key: `c:${String(c.uuid ?? i)}`,
      title: titleOf(c.name, messages),
      createdAt: isoOf(c.created_at) ?? messages[0]?.at ?? null,
      messages,
    });
  }
  return out;
}

function isClaudeProjects(v: unknown): v is Record<string, unknown>[] {
  return (
    Array.isArray(v) &&
    v.some((p) => p && typeof p === "object" && ("prompt_template" in (p as object) || "docs" in (p as object)))
  );
}

// Grok -----------------------------------------------------------------------------------------------------------

/** Conversations in a Grok export: {conversations: [{conversation: {...}, responses: [{response: {...}}]}]}. */
function grokList(v: unknown): Record<string, unknown>[] | null {
  const list = Array.isArray(v) ? v : (v as { conversations?: unknown } | null)?.conversations;
  if (!Array.isArray(list)) return null;
  return list.some((c) => c && typeof c === "object" && "responses" in (c as object))
    ? (list as Record<string, unknown>[])
    : null;
}

function grokChats(list: Record<string, unknown>[]): ImportedChat[] {
  const out: ImportedChat[] = [];
  for (const [i, c] of list.entries()) {
    const meta = (c.conversation ?? c) as Record<string, unknown>;
    const responses = Array.isArray(c.responses) ? (c.responses as Record<string, unknown>[]) : [];
    const messages: ImportedMessage[] = [];
    for (const r0 of responses) {
      const r = (r0.response ?? r0) as Record<string, unknown>;
      const sender = String(r.sender ?? r.role ?? "").toLowerCase();
      const role = sender === "human" || sender === "user" ? "user" : sender ? "assistant" : null;
      const text = typeof r.message === "string" ? r.message : typeof r.text === "string" ? r.text : "";
      if (!role || !text.trim()) continue;
      messages.push({
        role,
        text: clip(text.trim(), IMPORT_LIMITS.messageChars),
        at: isoOf(r.create_time ?? r.createTime),
      });
      if (messages.length >= IMPORT_LIMITS.messagesPerChat) break;
    }
    messages.sort((a, b) => (a.at && b.at ? a.at.localeCompare(b.at) : 0));
    if (messages.length === 0) continue;
    out.push({
      key: `c:${String(meta.id ?? meta.conversation_id ?? i)}`,
      title: titleOf(meta.title, messages),
      createdAt: isoOf(meta.create_time ?? meta.createTime) ?? messages[0]?.at ?? null,
      messages,
    });
  }
  return out;
}

// ---- the bundle ---------------------------------------------------------------------------------------------------

/** Read an export and/or pasted text into a bundle to preview. Throws ImportError with a plain message. */
export function readImport(input: ImportInput): ImportBundle {
  const source = input.source;
  if (!IMPORT_SOURCES.includes(source)) throw new ImportError("Pick ChatGPT, Claude, Grok or Grok Bot");
  const label = SOURCE_LABEL[source];
  const bundle: ImportBundle = {
    source,
    detected: null,
    bots: [],
    memories: [],
    chats: [],
    files: [],
    notes: [],
    truncated: false,
  };
  const pastedInstructions = (input.instructions ?? "").trim();
  const pastedMemories = (input.memories ?? "").trim();
  if (pastedInstructions.length > IMPORT_LIMITS.instructionsChars)
    throw new ImportError("Instructions up to 20,000 characters can be imported");
  if (pastedMemories.length > IMPORT_LIMITS.pastedChars)
    throw new ImportError("Paste up to 60,000 characters of memories");

  let projectMemories: Record<string, string> = {};
  let accountMemory = "";

  if (input.file) {
    const files = exportJsonFiles(input.file);
    for (const [path, v] of files) {
      const name = base(path);
      if (isChatgptConversations(v)) {
        bundle.detected = "chatgpt";
        bundle.chats.push(...chatgptChats(v));
      } else if (isClaudeConversations(v)) {
        bundle.detected = "claude";
        bundle.chats.push(...claudeChats(v));
      } else if (isClaudeProjects(v)) {
        bundle.detected = "claude";
        for (const [i, p] of v.entries()) {
          const key = `p:${String(p.uuid ?? i)}`;
          const instructions = [p.prompt_template, p.description]
            .filter((x): x is string => typeof x === "string" && !!x.trim())
            .map((x) => x.trim())
            .join("\n\n")
            .slice(0, IMPORT_LIMITS.instructionsChars);
          const docs = Array.isArray(p.docs) ? (p.docs as Record<string, unknown>[]) : [];
          if (!instructions && docs.length === 0) continue;
          const pname = typeof p.name === "string" && p.name.trim() ? p.name.trim().slice(0, 40) : "Claude project";
          bundle.bots.push({
            key,
            name: pname,
            instructions,
            from: "project",
            warnings: importWarnings(instructions, true),
          });
          for (const [k, d] of docs.entries()) {
            if (bundle.files.length >= IMPORT_LIMITS.files) {
              bundle.truncated = true;
              break;
            }
            const text = typeof d.content === "string" ? d.content : "";
            if (!text.trim()) continue;
            bundle.files.push({
              key: `f:${String(p.uuid ?? i)}:${String(d.uuid ?? k)}`,
              name: (typeof d.filename === "string" && d.filename.trim()) || `${pname} file ${k + 1}.md`,
              text: text.slice(0, IMPORT_LIMITS.fileChars),
              botKey: key,
            });
          }
        }
      } else if (name === "memories.json" || (Array.isArray(v) && v.some((x) => x && "conversations_memory" in x))) {
        bundle.detected = bundle.detected ?? "claude";
        for (const m of (Array.isArray(v) ? v : [v]) as Record<string, unknown>[]) {
          if (typeof m?.conversations_memory === "string") accountMemory += `${m.conversations_memory}\n`;
          if (m?.project_memories && typeof m.project_memories === "object")
            projectMemories = { ...projectMemories, ...(m.project_memories as Record<string, string>) };
        }
      } else {
        const g = grokList(v);
        if (g) {
          bundle.detected = "grok";
          bundle.chats.push(...grokChats(g));
        }
      }
    }
    if (!bundle.detected)
      throw new ImportError(
        `No conversations, projects or memories were found in this file. Upload the zip ${label} sent you as it came.`,
      );
  }

  if (pastedInstructions) {
    bundle.bots.unshift({
      key: "pasted",
      name: (input.name ?? "").trim().slice(0, 40) || `${label} assistant`,
      instructions: pastedInstructions,
      from: "pasted",
      warnings: importWarnings(pastedInstructions, true),
    });
  }

  let secretsDropped = 0;
  const addMemories = (text: string, botKey: string | null, prefix: string) => {
    const { items, secrets } = splitMemories(text);
    secretsDropped += secrets;
    for (const [i, t] of items.entries()) {
      if (bundle.memories.length >= IMPORT_LIMITS.memories) {
        bundle.truncated = true;
        return;
      }
      if (bundle.memories.some((m) => m.text.toLowerCase() === t.toLowerCase())) continue;
      bundle.memories.push({ key: `${prefix}${i}`, text: t, botKey, warnings: importWarnings(t) });
    }
  };
  if (pastedMemories) addMemories(pastedMemories, null, "m:pasted:");
  if (accountMemory.trim()) addMemories(accountMemory, null, "m:account:");
  for (const [uuid, text] of Object.entries(projectMemories)) {
    if (typeof text === "string" && bundle.bots.some((b) => b.key === `p:${uuid}`))
      addMemories(text, `p:${uuid}`, `m:${uuid}:`);
  }

  // Newest first, at most IMPORT_LIMITS.conversations.
  bundle.chats.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  if (bundle.chats.length > IMPORT_LIMITS.conversations) {
    bundle.chats = bundle.chats.slice(0, IMPORT_LIMITS.conversations);
    bundle.truncated = true;
  }

  if ((source === "chatgpt" || bundle.detected === "chatgpt") && !pastedInstructions)
    bundle.notes.push(
      "ChatGPT's export has no custom instructions, custom GPTs or saved memories. Paste them to bring them over.",
    );
  if (secretsDropped > 0)
    bundle.notes.push(
      `${secretsDropped} ${secretsDropped === 1 ? "memory looked" : "memories looked"} like a password or key and ${secretsDropped === 1 ? "was" : "were"} left out.`,
    );
  if (source === "grok_bot" && !input.file)
    bundle.notes.push("Grok Bot has no export file: its instructions and memory are pasted.");
  if (!input.file && !pastedInstructions && !pastedMemories)
    throw new ImportError(`Upload ${label}'s export, or paste instructions or memories`);
  if (bundle.bots.length + bundle.memories.length + bundle.chats.length + bundle.files.length === 0)
    throw new ImportError("Nothing to import was found");
  return bundle;
}

/** The preview a browser gets: conversations without their messages (a count and the first question). */
export function previewOf(b: ImportBundle) {
  return {
    source: b.source,
    detected: b.detected,
    bots: b.bots,
    memories: b.memories,
    chats: b.chats.map((c) => ({
      key: c.key,
      title: c.title,
      createdAt: c.createdAt,
      messages: c.messages.length,
      first: clip(c.messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ") ?? "", 140),
    })),
    files: b.files.map((f) => ({
      key: f.key,
      name: f.name,
      chars: f.text.length,
      botKey: f.botKey,
      warnings: importWarnings(f.text),
    })),
    notes: b.notes,
    truncated: b.truncated,
  };
}
