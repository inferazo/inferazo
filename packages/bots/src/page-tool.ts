/**
 * pages.save: a bot builds a page (packages/db/src/pages.ts, kind "app") when someone asks it for a dashboard,
 * calculator, checklist or similar. One self-contained HTML document, shown only in the sandboxed frame (no
 * network, no access to the workspace; apps/web/lib/server/pages.ts FRAME_CSP). Optional `data` is a JSON snapshot
 * the page reads as window.PAGE_DATA; the page never reads workspace data live. Saving again under the same title
 * makes a new version of that bot's page. The page belongs to the person who started the run (else the bot's
 * creator) and to the bot: admins see it under the bot's Pages.
 */
import {
  addPageVersion,
  bots,
  createPage,
  type Db,
  dataQuestions,
  dataSources,
  type LiveDoc,
  liveRefs,
  logActivity,
  PAGE_DATA_MAX_CHARS,
  PAGE_MAX_CHARS,
  pages,
  parseLiveDoc,
  routines,
  withOwnerRuns,
  withTenant,
} from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import type { ToolDef } from "./types";

export const PAGE_TOOL_NAME = "pages.save";

export const PAGE_TOOL: ToolDef = {
  name: PAGE_TOOL_NAME,
  connector: "pages",
  effect: "write",
  description:
    "Save a web page you built for the person (a dashboard, calculator, checklist, formatted report or landing page " +
    "draft). Give one complete HTML document with all CSS and JavaScript inline: it runs with no network at all (no " +
    "fetch, CDNs, external fonts or images, form posts or links away). Data it shows goes in `data` (JSON) and the " +
    "page reads it from window.PAGE_DATA. Saving again with the same title makes a new version.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short page title" },
      html: { type: "string", description: "The whole HTML document" },
      data: { description: "Optional JSON the page reads as window.PAGE_DATA" },
    },
    required: ["title", "html"],
    additionalProperties: false,
  },
};

export async function savePageForBot(
  db: Db,
  run: { id: string; tenantId: string; createdBy: string | null },
  bot: { id: string; createdBy: string },
  args: Record<string, unknown>,
): Promise<{ ok: boolean; content: string }> {
  const title = String(args.title ?? "")
    .trim()
    .slice(0, 120);
  const html = String(args.html ?? "").trim();
  if (!title) return { ok: false, content: "Give the page a title." };
  if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html))
    return { ok: false, content: "Give one complete HTML document (<html> ... </html>)." };
  if (html.length > PAGE_MAX_CHARS) return { ok: false, content: "The page is too large (400 KB)." };
  const data = args.data === undefined ? null : args.data;
  if (data !== null && JSON.stringify(data).length > PAGE_DATA_MAX_CHARS)
    return { ok: false, content: "The data is too large (200 KB)." };
  const owner = run.createdBy ?? bot.createdBy;
  return withTenant(db, run.tenantId, async (tx) => {
    const [existing] = await tx
      .select({ id: pages.id })
      .from(pages)
      .where(
        and(eq(pages.tenantId, run.tenantId), eq(pages.botId, bot.id), eq(pages.kind, "app"), eq(pages.title, title)),
      );
    let id: string;
    let version = 1;
    if (existing) {
      id = existing.id;
      version = await addPageVersion(tx, run.tenantId, id, {
        content: html,
        data,
        note: `Run ${run.id}`,
        createdBy: owner,
      });
    } else {
      id = await createPage(tx, {
        tenantId: run.tenantId,
        kind: "app",
        title,
        content: html,
        data,
        createdBy: owner,
        botId: bot.id,
        sourceType: "bot_run",
        sourceId: run.id,
        note: `Run ${run.id}`,
      });
    }
    await logActivity(tx, {
      tenantId: run.tenantId,
      action: version === 1 ? "page.build" : "page.edit",
      targetType: "page",
      targetId: id,
      detail: { kind: "app", from: "bot", botId: bot.id, version },
    });
    return { ok: true, content: `Saved "${title}" (version ${version}). It is at /pages/${id}.` };
  });
}

// ---- Live pages (gap list item 10) ----------------------------------------------------------------------------------

export const LIVE_PAGE_TOOL_NAME = "pages.save_live";
export const LIVE_OPTIONS_TOOL_NAME = "pages.live_options";

/**
 * pages.save_live: a page of live blocks (packages/db/src/live-blocks.ts) for "a page tracking open invoices with a
 * refresh button". Declarative JSON only, no HTML or JavaScript. Every block runs later with the permissions of the
 * person who opens the page; nothing here runs. The page belongs to the person who started the run.
 */
export const LIVE_PAGE_TOOL: ToolDef = {
  name: LIVE_PAGE_TOOL_NAME,
  connector: "pages",
  effect: "write",
  description:
    "Save a live page: blocks that show current data and act when pressed, for a person who wants a page that stays " +
    "up to date (a tracker, a dashboard, an internal form). Call pages.live_options first to see what you can bind " +
    "to. Blocks (JSON, no HTML or scripts): " +
    '{"id":"intro","type":"text","text":"markdown"}; ' +
    '{"id":"open","type":"table","title":"Open invoices","source":{"kind":"question","questionId":"<saved question id>"} ' +
    'or {"kind":"sql","sourceId":"<data source id>","sql":"select ..."} or {"kind":"connector","tool":"<connector__tool>","args":{}},' +
    '"refreshMinutes":15}; {"id":"trend","type":"chart","chart":"bar|line","source":{...}}; ' +
    '{"id":"chase","type":"button","label":"Refresh","action":{"kind":"routine","routineId":"<id>"} or ' +
    '{"kind":"ask_bot","botId":"<id>","prompt":"what to ask"}}; ' +
    '{"id":"add","type":"form","fields":[{"name":"client","label":"Client","type":"text|number|date|email|textarea|select",' +
    '"required":true,"options":["for select"]}],"target":{"kind":"data_table","sourceId":"<an uploaded table source>",' +
    '"table":"<table>"} or {"kind":"routine","routineId":"<id>"}}. A page opens and refreshes its tables itself, so ' +
    "a refresh button is not needed for tables. Saving again with the same title makes a new version.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short page title" },
      blocks: { type: "array", description: "The blocks, in order", items: { type: "object" } },
    },
    required: ["title", "blocks"],
    additionalProperties: false,
  },
};

export const LIVE_OPTIONS_TOOL: ToolDef = {
  name: LIVE_OPTIONS_TOOL_NAME,
  connector: "pages",
  effect: "read",
  description:
    "What a live page can be bound to, for the person you are working for: Data sources (with tables and columns; " +
    "writable ones can take form rows), saved Data questions, routines and bots. Connector tools are the read tools " +
    "you already have.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

/** Sources the person may ask (theirs or shared), saved questions on them, routines and bots in this space. */
export async function liveOptionsForBot(db: Db, run: { tenantId: string; createdBy: string | null }, owner: string) {
  return withTenant(db, run.tenantId, async (tx) => {
    const srcs = (await tx.select().from(dataSources).where(eq(dataSources.tenantId, run.tenantId))).filter(
      (s) => s.createdBy === owner || s.workspace,
    );
    const ids = new Set(srcs.map((s) => s.id));
    const qs = (
      await tx
        .select({ id: dataQuestions.id, title: dataQuestions.title, sourceId: dataQuestions.sourceId })
        .from(dataQuestions)
        .where(eq(dataQuestions.tenantId, run.tenantId))
    ).filter((q) => ids.has(q.sourceId));
    const rts = await tx
      .select({ id: routines.id, name: routines.name })
      .from(routines)
      .where(eq(routines.tenantId, run.tenantId));
    const bs = await tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, run.tenantId), eq(bots.enabled, true)));
    return {
      sources: srcs.map((s) => ({
        id: s.id,
        name: s.name,
        writable: s.kind === "upload",
        tables: s.tables.slice(0, 30).map((t) => `${t.name}(${t.columns.map((c) => c.name).join(", ")})`),
      })),
      questions: qs,
      routines: rts,
      bots: bs,
    };
  });
}

export async function saveLivePageForBot(
  db: Db,
  run: { id: string; tenantId: string; createdBy: string | null },
  bot: { id: string; createdBy: string },
  args: Record<string, unknown>,
  readTools: Set<string>,
): Promise<{ ok: boolean; content: string }> {
  const title = String(args.title ?? "")
    .trim()
    .slice(0, 120);
  if (!title) return { ok: false, content: "Give the page a title." };
  let doc: LiveDoc;
  try {
    doc = parseLiveDoc({ blocks: args.blocks });
  } catch (e) {
    return { ok: false, content: `The blocks need fixing: ${(e as Error).message}.` };
  }
  // Owner switches are the page owner's to turn on, never the bot's.
  doc = withOwnerRuns(doc, []);
  const owner = run.createdBy ?? bot.createdBy;
  const opts = await liveOptionsForBot(db, run, owner);
  const refs = liveRefs(doc);
  const missing = [
    ...[...refs.sources].filter((id) => !opts.sources.some((s) => s.id === id)).map((id) => `data source ${id}`),
    ...[...refs.questions].filter((id) => !opts.questions.some((q) => q.id === id)).map((id) => `saved question ${id}`),
    ...[...refs.routines].filter((id) => !opts.routines.some((r) => r.id === id)).map((id) => `routine ${id}`),
    ...[...refs.bots].filter((id) => !opts.bots.some((b) => b.id === id)).map((id) => `bot ${id}`),
    ...[...refs.tools].filter((t) => !readTools.has(t)).map((t) => `read tool ${t}`),
  ];
  if (missing.length)
    return { ok: false, content: `These are not available: ${missing.join(", ")}. Call pages.live_options.` };
  for (const b of doc.blocks) {
    // A first check here; the full read-only guard (packages/data sql-guard) runs on every refresh, and uploaded
    // tables are opened read-only, so a query that slips past this still can't change anything.
    if ((b.type === "table" || b.type === "chart") && b.source.kind === "sql") {
      const q = b.source.sql.trim().replace(/;\s*$/, "");
      if (!/^(select|with)\b/i.test(q) || q.includes(";"))
        return { ok: false, content: `The query in block ${b.id} must be one SELECT that only reads.` };
    }
  }
  for (const b of doc.blocks)
    if (b.type === "form" && b.target.kind === "data_table") {
      const target = b.target;
      if (!opts.sources.find((s) => s.id === target.sourceId)?.writable)
        return { ok: false, content: "A form can only add rows to a writable Data source (an uploaded table)." };
    }
  const content = JSON.stringify(doc);
  return withTenant(db, run.tenantId, async (tx) => {
    const [existing] = await tx
      .select({ id: pages.id })
      .from(pages)
      .where(
        and(eq(pages.tenantId, run.tenantId), eq(pages.botId, bot.id), eq(pages.kind, "live"), eq(pages.title, title)),
      );
    let id: string;
    let version = 1;
    if (existing) {
      id = existing.id;
      version = await addPageVersion(tx, run.tenantId, id, { content, note: `Run ${run.id}`, createdBy: owner });
    } else {
      id = await createPage(tx, {
        tenantId: run.tenantId,
        kind: "live",
        title,
        content,
        createdBy: owner,
        botId: bot.id,
        sourceType: "bot_run",
        sourceId: run.id,
        note: `Run ${run.id}`,
      });
    }
    await logActivity(tx, {
      tenantId: run.tenantId,
      action: "page.live_save",
      targetType: "page",
      targetId: id,
      detail: { from: "bot", botId: bot.id, version, blocks: doc.blocks.length },
    });
    return {
      ok: true,
      content: `Saved the live page "${title}" (version ${version}) at /pages/${id}. Its tables refresh when opened.`,
    };
  });
}
