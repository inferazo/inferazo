/**
 * What belongs to one person in a workspace: preferences, the Get started checklist, Needs attention and search.
 * Everything here is scoped twice: by tenant (withTenant + RLS) and by what this person may see (their own rows, the
 * rooms they can open, the bots shared with them).
 */
import { TASK_STATUS_LABEL, type TaskStatus } from "@inferazo/bots/tasks";
import { accessAllows, accessSubject, canSeeRoom } from "@inferazo/bots/web";
import { loadConfig, snippetFor } from "@inferazo/core";
import {
  botApprovals,
  botRuns,
  bots,
  chats,
  contacts,
  docs,
  documents,
  gatewayApprovals,
  indexPending,
  invitation,
  matchesAllWords,
  member,
  modelSources,
  pages,
  roomMessages,
  rooms,
  routines,
  type Tx,
  tasks,
  textMatches,
  textMatchesAny,
  type UserPrefs,
  userPrefs,
  withTenant,
} from "@inferazo/db";
import { and, desc, eq, gt, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { cleanPrefs, PrefsError, REACTIONS, setReaction, toggleUnread } from "../prefs";
import { isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { myPendingForms } from "./forms";
import { HttpError } from "./http";
import { db } from "./services";

export async function readPrefs(tx: Tx, tenantId: string, userId: string): Promise<UserPrefs> {
  const [r] = await tx
    .select({ prefs: userPrefs.prefs })
    .from(userPrefs)
    .where(and(eq(userPrefs.tenantId, tenantId), eq(userPrefs.userId, userId)));
  return r?.prefs ?? {};
}

async function writePrefs(tx: Tx, ctx: TenantContext, change: (p: UserPrefs) => UserPrefs): Promise<UserPrefs> {
  const next = change(await readPrefs(tx, ctx.tenantId, ctx.userId));
  await tx
    .insert(userPrefs)
    .values({ tenantId: ctx.tenantId, userId: ctx.userId, prefs: next })
    .onConflictDoUpdate({
      target: [userPrefs.tenantId, userPrefs.userId],
      set: { prefs: next, updatedAt: new Date() },
    });
  return next;
}

export const myPrefs = (ctx: TenantContext) =>
  withTenant(db(), ctx.tenantId, (tx) => readPrefs(tx, ctx.tenantId, ctx.userId));

/** Save my preferences (theme, density, default bot, notification choices, the checklist's dismissal). */
export async function savePrefs(ctx: TenantContext, body: Record<string, unknown>): Promise<UserPrefs> {
  let changes: Partial<UserPrefs>;
  try {
    changes = cleanPrefs(body ?? {});
  } catch (e) {
    if (e instanceof PrefsError) throw new HttpError(400, e.message, "invalid");
    throw e;
  }
  return withTenant(db(), ctx.tenantId, async (tx) => {
    if (changes.defaultBotId) {
      const [b] = await tx
        .select({ access: bots.access })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, changes.defaultBotId)));
      const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
      if (!b || !accessAllows(b.access, who)) throw new HttpError(400, "Default bot: pick one of your bots", "invalid");
    }
    return writePrefs(tx, ctx, (p) => ({
      ...p,
      ...changes,
      notify: changes.notify ? { ...p.notify, ...changes.notify } : p.notify,
    }));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Get started

export interface GetStartedStep {
  key: "model" | "document" | "bot" | "invite" | "routine";
  title: string;
  hint: string;
  href: string;
  done: boolean;
  /** Only an admin can do this step; a member sees it as the workspace's progress. */
  adminOnly: boolean;
}

const count = async (_tx: Tx, q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;

/** The checklist for a new workspace. Each step is read from what exists, so nothing has to be ticked by hand. */
export async function getStarted(ctx: TenantContext) {
  const cfg = loadConfig();
  const saas = cfg.mode === "saas";
  // LOCAL_MODEL_URL + LOCAL_MODEL_NAME (the desktop app's This computer sets them) already answer: nothing to connect.
  const serverModel = Boolean(cfg.localModel.baseUrl && cfg.localModel.model);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const n = sql<number>`count(*)::int`;
    const sources = await count(tx, tx.select({ n }).from(modelSources).where(eq(modelSources.tenantId, ctx.tenantId)));
    const docs = await count(tx, tx.select({ n }).from(documents).where(eq(documents.tenantId, ctx.tenantId)));
    const botN = await count(tx, tx.select({ n }).from(bots).where(eq(bots.tenantId, ctx.tenantId)));
    const people = await count(tx, tx.select({ n }).from(member).where(eq(member.organizationId, ctx.tenantId)));
    const invites = await count(
      tx,
      tx.select({ n }).from(invitation).where(eq(invitation.organizationId, ctx.tenantId)),
    );
    const routineN = await count(tx, tx.select({ n }).from(routines).where(eq(routines.tenantId, ctx.tenantId)));
    const prefs = await readPrefs(tx, ctx.tenantId, ctx.userId);
    const steps: GetStartedStep[] = [
      {
        key: "model",
        title: "Connect a model source",
        hint: saas
          ? "app.inferazo.com comes with models. Add your own source when you want another one."
          : "Point Inferazo at the model server in your office, or add a cloud source.",
        href: "/settings/models",
        done: saas || serverModel || sources > 0,
        adminOnly: true,
      },
      {
        key: "document",
        title: "Add a document",
        hint: "Upload a file so Ask and your bots can answer from it, with citations.",
        href: "/documents",
        done: docs > 0,
        adminOnly: false,
      },
      {
        key: "bot",
        title: "Make a bot",
        hint: "Give it a job in a few sentences and choose what it may reach.",
        href: "/ask/bots/manage",
        done: botN > 0,
        adminOnly: true,
      },
      {
        key: "invite",
        title: "Invite someone",
        hint: "Bring a colleague in; they sign in with a link sent to their email.",
        href: "/users",
        done: people > 1 || invites > 0,
        adminOnly: true,
      },
      {
        key: "routine",
        title: "Try a routine",
        hint: "Have a bot do something on a schedule, such as a morning summary.",
        href: "/ask/bots/routines",
        done: routineN > 0,
        adminOnly: false,
      },
    ];
    const done = steps.filter((s) => s.done).length;
    return {
      steps,
      done,
      total: steps.length,
      dismissed: !!prefs.getStartedDismissedAt,
      /** Shown until it is dismissed or everything is done. */
      show: !prefs.getStartedDismissedAt && done < steps.length,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Rooms this person can see (search, mentions, marked unread)

async function visibleRooms(tx: Tx, ctx: TenantContext) {
  const admin = isAdmin(ctx);
  const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
  const all = await tx.select().from(rooms).where(eq(rooms.tenantId, ctx.tenantId));
  const roster = await tx
    .select({ id: bots.id, name: bots.name, access: bots.access, conversations: bots.conversations })
    .from(bots)
    .where(eq(bots.tenantId, ctx.tenantId));
  const usable = roster.filter((b) => accessAllows(b.access, who));
  const seen = all.filter((r) => {
    if (r.kind !== "dm") return canSeeRoom(r, ctx.userId, admin);
    const bot = usable.find((b) => b.id === r.dmBotId);
    if (!bot) return false;
    // A shared conversation: everyone who may use the bot. Someone else's own conversation: never in search.
    if (!r.dmUserId) return bot.conversations === "shared";
    return r.dmUserId === ctx.userId;
  });
  return { rooms: seen, bots: usable };
}

/** Where a message opens: its room, or the bot's page for a conversation with a bot. */
const messageHref = (r: { kind: string; slug: string; dmBotId: string | null }, messageId: string) =>
  r.kind === "dm" && r.dmBotId
    ? `/ask/bots/dm/${encodeURIComponent(r.dmBotId)}?m=${encodeURIComponent(messageId)}`
    : `/ask/bots/room/${encodeURIComponent(r.slug)}?m=${encodeURIComponent(messageId)}`;

/** Mark one of the messages I can see as unread (or read again). */
export async function markUnread(ctx: TenantContext, messageId: unknown, on: unknown) {
  const id = String(messageId ?? "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, "Pick a message");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    if (on !== false) {
      const [m] = await tx
        .select({ roomId: roomMessages.roomId })
        .from(roomMessages)
        .where(and(eq(roomMessages.tenantId, ctx.tenantId), eq(roomMessages.id, id)));
      const { rooms: mine } = await visibleRooms(tx, ctx);
      if (!m || !mine.some((r) => r.id === m.roomId)) throw new HttpError(404, "Not found");
    }
    const p = await writePrefs(tx, ctx, (cur) => ({ ...cur, unread: toggleUnread(cur.unread, id, on !== false) }));
    return { unread: p.unread ?? [] };
  });
}

/** React to one of the messages I can see (a private mark, as in Grok Bot's hover picker), or clear it with null. */
export async function reactTo(ctx: TenantContext, messageId: unknown, emoji: unknown) {
  const id = String(messageId ?? "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, "Pick a message");
  if (emoji !== null && !(REACTIONS as readonly unknown[]).includes(emoji))
    throw new HttpError(400, `Pick one of ${REACTIONS.join(" ")}`);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    if (emoji !== null) {
      const [m] = await tx
        .select({ roomId: roomMessages.roomId })
        .from(roomMessages)
        .where(and(eq(roomMessages.tenantId, ctx.tenantId), eq(roomMessages.id, id)));
      const { rooms: mine } = await visibleRooms(tx, ctx);
      if (!m || !mine.some((r) => r.id === m.roomId)) throw new HttpError(404, "Not found");
    }
    const p = await writePrefs(tx, ctx, (cur) => ({
      ...cur,
      reactions: setReaction(cur.reactions, id, emoji as string | null),
    }));
    return { reactions: p.reactions ?? {} };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Needs attention

export interface AttentionItem {
  kind: "approval" | "form" | "failed_run" | "mention" | "unread";
  id: string;
  title: string;
  detail: string;
  bot: string | null;
  href: string;
  at: string;
}

const _esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const WEEK = 7 * 24 * 3600 * 1000;

/**
 * One inbox across all bots: actions waiting for my approval, secure forms I can fill, runs of mine that failed,
 * messages that @mention me and messages I marked unread. Approvals and forms stay until dealt with; failed runs and
 * mentions cover the last 7 days and go when I press "Mark all as seen".
 */
export async function attention(ctx: TenantContext): Promise<{ items: AttentionItem[]; count: number }> {
  const admin = isAdmin(ctx);
  const forms = await myPendingForms(ctx);
  const items = await withTenant(db(), ctx.tenantId, async (tx) => {
    const out: AttentionItem[] = [];
    const prefs = await readPrefs(tx, ctx.tenantId, ctx.userId);
    const cleared = prefs.attentionClearedAt ? new Date(prefs.attentionClearedAt) : new Date(0);
    const since = new Date(Math.max(cleared.getTime(), Date.now() - WEEK));
    const { rooms: mine, bots: roster } = await visibleRooms(tx, ctx);
    const botName = (id: string | null) => roster.find((b) => b.id === id)?.name ?? null;

    const aps = await tx
      .select({
        id: botApprovals.id,
        botId: botApprovals.botId,
        tool: botApprovals.tool,
        summary: botApprovals.summary,
        createdAt: botApprovals.createdAt,
      })
      .from(botApprovals)
      .innerJoin(botRuns, and(eq(botRuns.tenantId, botApprovals.tenantId), eq(botRuns.id, botApprovals.runId)))
      .where(
        and(
          eq(botApprovals.tenantId, ctx.tenantId),
          eq(botApprovals.status, "pending"),
          ...(admin ? [] : [eq(botRuns.createdBy, ctx.userId)]),
        ),
      )
      .orderBy(desc(botApprovals.createdAt))
      .limit(100);
    for (const a of aps)
      out.push({
        kind: "approval",
        id: a.id,
        title: `${botName(a.botId) ?? "A bot"} is waiting for approval`,
        detail: a.summary || a.tool,
        bot: botName(a.botId),
        href: "/approvals",
        at: a.createdAt.toISOString(),
      });
    if (admin) {
      const gw = await tx
        .select({ id: gatewayApprovals.id, createdAt: gatewayApprovals.createdAt })
        .from(gatewayApprovals)
        .where(and(eq(gatewayApprovals.tenantId, ctx.tenantId), eq(gatewayApprovals.status, "pending")))
        .limit(100);
      for (const g of gw)
        out.push({
          kind: "approval",
          id: g.id,
          title: "A connector action is waiting for approval",
          detail: "Open Approvals to see what it would do.",
          bot: null,
          href: "/approvals",
          at: g.createdAt.toISOString(),
        });
    }
    for (const f of forms)
      out.push({
        kind: "form",
        id: f.id,
        title: `${f.who} needs something from you`,
        detail: f.title,
        bot: f.who,
        href: "/approvals",
        at: f.createdAt,
      });

    const failed = await tx
      .select({
        id: botRuns.id,
        botId: botRuns.botId,
        error: botRuns.error,
        at: sql<Date>`coalesce(${botRuns.finishedAt}, ${botRuns.createdAt})`,
      })
      .from(botRuns)
      .where(
        and(
          eq(botRuns.tenantId, ctx.tenantId),
          eq(botRuns.status, "failed"),
          gt(sql`coalesce(${botRuns.finishedAt}, ${botRuns.createdAt})`, since),
          // Mine; an admin also gets the ones nobody started (routines, triggers).
          admin
            ? sql`(${botRuns.createdBy} = ${ctx.userId} OR ${botRuns.createdBy} IS NULL)`
            : eq(botRuns.createdBy, ctx.userId),
        ),
      )
      .orderBy(desc(botRuns.createdAt))
      .limit(50);
    for (const r of failed)
      out.push({
        kind: "failed_run",
        id: r.id,
        title: `${botName(r.botId) ?? "A bot"} couldn't finish`,
        detail: (r.error ?? "The run failed.").slice(0, 200),
        bot: botName(r.botId),
        href: `/ask/bots/manage?bot=${encodeURIComponent(r.botId)}`,
        at: new Date(r.at).toISOString(),
      });

    const roomIds = mine.map((r) => r.id);
    const handles = [ctx.name, ctx.email.split("@")[0] ?? ""].filter((h): h is string => !!h && h.length >= 2);
    const msgCols = {
      id: roomMessages.id,
      roomId: roomMessages.roomId,
      authorName: roomMessages.authorName,
      body: roomMessages.body,
      createdAt: roomMessages.createdAt,
    };
    const roomOf = (id: string) => mine.find((r) => r.id === id)!;
    if (roomIds.length && handles.length) {
      // Message text is sealed: match the handles' words in the blind index, then check "@handle" in the opened text.
      await indexPending(tx, ctx.tenantId);
      const found = await tx
        .select(msgCols)
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.tenantId, ctx.tenantId),
            inArray(roomMessages.roomId, roomIds),
            gt(roomMessages.createdAt, since),
            isNull(roomMessages.state),
            sql`coalesce(${roomMessages.authorId}, '') <> ${ctx.userId}`,
            textMatchesAny(roomMessages.bodyIdx, handles),
          ),
        )
        .orderBy(desc(roomMessages.seq))
        .limit(200);
      const hits = found
        .filter((m) => handles.some((h) => m.body.toLowerCase().includes(`@${h.toLowerCase()}`)))
        .slice(0, 50);
      for (const m of hits)
        out.push({
          kind: "mention",
          id: m.id,
          title: `${m.authorName} mentioned you in ${roomOf(m.roomId).title}`,
          detail: m.body.slice(0, 200),
          bot: null,
          href: messageHref(roomOf(m.roomId), m.id),
          at: m.createdAt.toISOString(),
        });
    }
    const marked = prefs.unread ?? [];
    if (roomIds.length && marked.length) {
      const rows = await tx
        .select(msgCols)
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.tenantId, ctx.tenantId),
            inArray(roomMessages.id, marked),
            inArray(roomMessages.roomId, roomIds),
          ),
        );
      for (const m of rows)
        if (!out.some((o) => o.id === m.id))
          out.push({
            kind: "unread",
            id: m.id,
            title: `Marked unread: ${m.authorName} in ${roomOf(m.roomId).title}`,
            detail: m.body.slice(0, 200),
            bot: null,
            href: messageHref(roomOf(m.roomId), m.id),
            at: m.createdAt.toISOString(),
          });
    }
    return out;
  });
  items.sort((a, b) => b.at.localeCompare(a.at));
  return { items, count: items.length };
}

/** "Mark all as seen": failed runs and mentions up to now leave the inbox, and so do marked-unread messages. */
export async function clearAttention(ctx: TenantContext) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    writePrefs(tx, ctx, (p) => ({ ...p, attentionClearedAt: new Date().toISOString(), unread: [] })),
  );
  return attention(ctx);
}

// ---------------------------------------------------------------------------------------------------------------
// Search

export type SearchItemType = "task" | "contact" | "document" | "doc" | "page" | "chat";

export interface SearchItem {
  type: SearchItemType;
  id: string;
  title: string;
  detail: string;
  href: string;
}

export interface SearchResult {
  bots: { id: string; name: string; snippet: string; href: string }[];
  messages: { id: string; room: string; author: string; snippet: string; href: string; at: string }[];
  /** Named things: task cards, contacts, uploaded documents, docs, pages and my chats (by name or title). */
  items: SearchItem[];
}

/** Every word appears (case-insensitive, anywhere) in the given text. Words are letters and digits only. */
function allWords(text: SQL, words: string[]): SQL {
  return and(...words.map((w) => sql`${text} ilike ${`%${w}%`}`)) as SQL;
}
const ITEM_LIMIT = 10;
/** How many of a person's latest chats a search opens to match their (sealed) titles. */
const CHAT_TITLE_SCAN = 2_000;

/**
 * Names and titles of the other things this person can open. Each query runs in the same transaction as the rest, so
 * RLS limits it to the tenant and the current space scope; the per-person rules match the lists they come from:
 * tasks, contacts and uploaded documents are the space's; docs need canRead (workspace, mine, or an admin); pages are
 * mine, the workspace's, or (admins) bots'; chats are only my own.
 */
async function searchItems(tx: Tx, ctx: TenantContext, words: string[]): Promise<SearchItem[]> {
  const admin = isAdmin(ctx);
  const t = await tx
    .select({ id: tasks.id, title: tasks.title, status: tasks.status, owner: tasks.ownerLabel })
    .from(tasks)
    .where(and(eq(tasks.tenantId, ctx.tenantId), allWords(sql`${tasks.title} || ' ' || ${tasks.notes}`, words)))
    .orderBy(desc(tasks.updatedAt))
    .limit(ITEM_LIMIT);
  const c = await tx
    .select({ id: contacts.id, name: contacts.name, email: contacts.email, company: contacts.company })
    .from(contacts)
    .where(
      and(
        eq(contacts.tenantId, ctx.tenantId),
        allWords(
          sql`${contacts.name} || ' ' || coalesce(${contacts.email}, '') || ' ' || coalesce(${contacts.company}, '') || ' ' || coalesce(${contacts.phone}, '')`,
          words,
        ),
      ),
    )
    .orderBy(contacts.name)
    .limit(ITEM_LIMIT);
  const f = await tx
    .select({ id: documents.id, name: documents.filename, status: documents.status })
    .from(documents)
    .where(and(eq(documents.tenantId, ctx.tenantId), allWords(sql`${documents.filename}`, words)))
    .orderBy(desc(documents.createdAt))
    .limit(ITEM_LIMIT);
  const d = await tx
    .select({ id: docs.id, title: docs.title, visibility: docs.visibility })
    .from(docs)
    .where(
      and(
        eq(docs.tenantId, ctx.tenantId),
        admin ? sql`true` : or(eq(docs.visibility, "workspace"), eq(docs.createdBy, ctx.userId)),
        allWords(sql`${docs.title}`, words),
      ),
    )
    .orderBy(desc(docs.updatedAt))
    .limit(ITEM_LIMIT);
  const p = await tx
    .select({ id: pages.id, title: pages.title, kind: pages.kind })
    .from(pages)
    .where(
      and(
        eq(pages.tenantId, ctx.tenantId),
        or(
          eq(pages.createdBy, ctx.userId),
          eq(pages.workspace, true),
          admin ? sql`${pages.botId} is not null` : sql`false`,
        ),
        allWords(sql`${pages.title}`, words),
      ),
    )
    .orderBy(desc(pages.updatedAt))
    .limit(ITEM_LIMIT);
  // Chat titles are sealed (they repeat the question): the person's latest chats are opened and matched here.
  const ch = (
    await tx
      .select({ id: chats.id, title: chats.title })
      .from(chats)
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.userId, ctx.userId)))
      .orderBy(desc(chats.updatedAt))
      .limit(CHAT_TITLE_SCAN)
  )
    .filter((x) => {
      const t = x.title.toLowerCase();
      return words.every((w) => t.includes(w.toLowerCase()));
    })
    .slice(0, ITEM_LIMIT);
  return [
    ...t.map((x) => ({
      type: "task" as const,
      id: x.id,
      title: x.title,
      detail: [TASK_STATUS_LABEL[x.status as TaskStatus] ?? x.status, x.owner].filter(Boolean).join(" · "),
      href: `/tasks?card=${encodeURIComponent(x.id)}`,
    })),
    ...c.map((x) => ({
      type: "contact" as const,
      id: x.id,
      title: x.name,
      detail: [x.email, x.company].filter(Boolean).join(" · "),
      href: `/contacts?id=${encodeURIComponent(x.id)}`,
    })),
    ...f.map((x) => ({
      type: "document" as const,
      id: x.id,
      title: x.name,
      detail: x.status === "ready" ? "Uploaded document" : `Uploaded document (${x.status})`,
      href: "/documents",
    })),
    ...d.map((x) => ({
      type: "doc" as const,
      id: x.id,
      title: x.title,
      detail: x.visibility === "workspace" ? "Doc · shared with the workspace" : "Doc · private",
      href: `/ask/library/docs/${encodeURIComponent(x.id)}`,
    })),
    ...p.map((x) => ({
      type: "page" as const,
      id: x.id,
      title: x.title,
      detail: "Page",
      href: `/pages/${encodeURIComponent(x.id)}`,
    })),
    ...ch.map((x) => ({
      type: "chat" as const,
      id: x.id,
      title: x.title,
      detail: "Your chat",
      href: `/ask?chat=${encodeURIComponent(x.id)}`,
    })),
  ];
}

/**
 * Search across the bots I can use and the messages in the rooms and conversations I can open (Postgres full-text,
 * "simple" configuration; the words are matched as prefixes so "invoi" finds "invoices"), and the names and titles of
 * task cards, contacts, uploaded documents, docs, pages and my chats (every word, anywhere in the name).
 */
export async function search(ctx: TenantContext, raw: unknown): Promise<SearchResult> {
  const q = String(raw ?? "")
    .trim()
    .slice(0, 200);
  const words = q.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
  if (!words.length) return { bots: [], messages: [], items: [] };
  const tsq = words.map((w) => `${w}:*`).join(" & ");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    await indexPending(tx, ctx.tenantId);
    const { rooms: mine, bots: roster } = await visibleRooms(tx, ctx);
    const ids = roster.map((b) => b.id);
    const botHits = ids.length
      ? await tx
          .select({ id: bots.id, name: bots.name, instructions: bots.instructions, profile: bots.profile })
          .from(bots)
          .where(
            and(
              eq(bots.tenantId, ctx.tenantId),
              inArray(bots.id, ids),
              sql`to_tsvector('simple', ${bots.name} || ' ' || ${bots.profile} || ' ' || ${bots.instructions}) @@ to_tsquery('simple', ${tsq})`,
            ),
          )
          .orderBy(bots.name)
          .limit(20)
      : [];
    const roomIds = mine.map((r) => r.id);
    // Message text is sealed: the blind index finds candidates, the opened text is checked word by word (dropping
    // the rare false match) and the snippet is cut here (the database can't run ts_headline on ciphertext).
    const msgHits = roomIds.length
      ? (
          await tx
            .select({
              id: roomMessages.id,
              roomId: roomMessages.roomId,
              authorName: roomMessages.authorName,
              createdAt: roomMessages.createdAt,
              body: roomMessages.body,
            })
            .from(roomMessages)
            .where(
              and(
                eq(roomMessages.tenantId, ctx.tenantId),
                inArray(roomMessages.roomId, roomIds),
                isNull(roomMessages.state),
                ne(roomMessages.body, ""),
                textMatches(roomMessages.bodyIdx, q),
              ),
            )
            .orderBy(desc(roomMessages.seq))
            .limit(80)
        )
          .filter((m) => matchesAllWords(m.body, q))
          .slice(0, 50)
          .map((m) => ({ ...m, snippet: snippetFor(m.body, q) }))
      : [];
    const items = await searchItems(tx, ctx, words);
    return {
      items,
      bots: botHits.map((b) => ({
        id: b.id,
        name: b.name,
        snippet: (b.profile || b.instructions).slice(0, 160),
        href: `/ask/bots/dm/${encodeURIComponent(b.id)}`,
      })),
      messages: msgHits.map((m) => {
        const r = mine.find((x) => x.id === m.roomId)!;
        return {
          id: m.id,
          room: r.kind === "dm" ? `Conversation with ${r.title}` : `#${r.slug}`,
          author: m.authorName,
          snippet: m.snippet,
          href: messageHref(r, m.id),
          at: m.createdAt.toISOString(),
        };
      }),
    };
  });
}
