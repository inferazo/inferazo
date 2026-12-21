/**
 * Ask → Data in the web app: connect a database read-only or upload a file, ask a question in plain language, see the
 * SQL, a table and a chart, and save a question as a page or a routine report. The engine is @inferazo/data.
 *
 * - Who: a database connection is added by an admin (it carries a password); anyone may upload a file. A source is
 *   asked by the person who added it, and by everyone in the workspace once it is shared there. Changing or removing
 *   it: the person who added it, or an admin.
 * - The model (the workspace's Ask model, with its backup models) sees table and column names and the question. Results
 *   are not sent to it: they go from the database to the page.
 * - Every query, the model's or one a person edited, goes through runReadOnly(): parsed, SELECT only, read-only
 *   transaction, 15 seconds, 1,000 rows.
 * - Inferazo Cloud: uploads and databases on the public internet only, always over TLS (packages/data/src/hosts.ts).
 * - The password is sealed per workspace and never leaves the server.
 */
import { isValidTimeZone, parseCron } from "@inferazo/bots/cron";
import { describeSchedule, type ScheduleSpec, specToCron } from "@inferazo/bots/schedule";
import { dataSourceKey, loadConfig } from "@inferazo/core";
import {
  csvToTables,
  DATA_SYSTEM_START,
  type DataDeps,
  DataError,
  dataSystemPrompt,
  dataUserPrompt,
  dialectOf,
  extractSql,
  HostRefused,
  loadSchema,
  nextReportTime,
  pickChart,
  pinHost,
  publishResult,
  type QueryResult,
  runReadOnly,
  runSavedQuestion,
  SqlRefused,
  safeName,
  sealDataSecret,
  sniffUpload,
  sqliteAppend,
  sqliteBuild,
  sqliteSchema,
  type Target,
  targetFor,
  UPLOAD_LIMITS,
  xlsxToTables,
} from "@inferazo/data";
import { type DataSourceConfig, dataQuestions, dataSources, logActivity, pages, withTenant } from "@inferazo/db";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { dataPrivacy } from "../privacy";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { callChain, resolveModel, resolveModelChain } from "./models";
import { db, files } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

export { DATA_SYSTEM_START };

const MAX_SOURCES = 50;
const MAX_QUESTIONS = 200;

type SourceRow = typeof dataSources.$inferSelect;
type QuestionRow = typeof dataQuestions.$inferSelect;
const isAdmin = (ctx: TenantContext) => ctx.role === "owner" || ctx.role === "admin";

function deps(): DataDeps {
  return { db: db(), storage: files(), mode: loadConfig().mode };
}

/** Engine errors as answers a person can act on. */
function asHttp(e: unknown): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof SqlRefused) throw new HttpError(400, e.message, "sql_refused");
  if (e instanceof HostRefused) throw new HttpError(400, e.message, "host_refused");
  if (e instanceof DataError) {
    if (e.kind === "connect") throw new HttpError(502, e.message, "data_connect");
    if (e.kind === "timeout") throw new HttpError(408, e.message, "data_timeout");
    if (e.kind === "file") throw new HttpError(400, e.message, "data_file");
    throw new HttpError(400, `The database could not run the query: ${e.message}`, "data_query");
  }
  throw e;
}

async function audit(ctx: TenantContext, action: string, targetId: string, detail: Record<string, unknown> = {}) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: action.startsWith("data.question") ? "data_question" : "data_source",
      targetId,
      detail,
    }),
  );
}

const canAsk = (ctx: TenantContext, s: SourceRow) => s.createdBy === ctx.userId || s.workspace;
const canChange = (ctx: TenantContext, s: SourceRow) => s.createdBy === ctx.userId || isAdmin(ctx);

/** What a browser may know about a source: never the sealed password. */
export function publicSource(ctx: TenantContext, s: SourceRow) {
  const { secretEnc: _s, tenantId: _t, ...rest } = s;
  return { ...rest, mine: s.createdBy === ctx.userId, canChange: canChange(ctx, s) };
}

/** The privacy sentence for this workspace's Data tab (whether Ask's model is a cloud one decides the wording). */
export async function dataPrivacyFor(ctx: TenantContext): Promise<string> {
  const mode = loadConfig().mode;
  const cloud = await withTenant(db(), ctx.tenantId, async (tx) =>
    resolveModel(tx, ctx.tenantId, await getSettings(tx, ctx.tenantId), "ask"),
  ).then(
    (r) => r.metered,
    () => false,
  );
  return dataPrivacy(mode, { cloud });
}

export async function listSources(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(dataSources)
      .where(
        and(
          eq(dataSources.tenantId, ctx.tenantId),
          or(eq(dataSources.createdBy, ctx.userId), eq(dataSources.workspace, true)),
        ),
      )
      .orderBy(desc(dataSources.createdAt)),
  );
  return rows.map((s) => publicSource(ctx, s));
}

async function source(ctx: TenantContext, id: string): Promise<SourceRow> {
  const [s] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(dataSources)
      .where(and(eq(dataSources.tenantId, ctx.tenantId), eq(dataSources.id, id))),
  );
  if (!s || !canAsk(ctx, s)) throw new HttpError(404, "Not found");
  return s;
}

async function changeable(ctx: TenantContext, id: string): Promise<SourceRow> {
  const [s] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(dataSources)
      .where(and(eq(dataSources.tenantId, ctx.tenantId), eq(dataSources.id, id))),
  );
  if (!s || !(canAsk(ctx, s) || isAdmin(ctx))) throw new HttpError(404, "Not found");
  if (!canChange(ctx, s)) throw new HttpError(403, "Only the person who added this, or an admin, can change it");
  return s;
}

async function assertRoom(ctx: TenantContext) {
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  const [n] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select({ n: sql<number>`count(*)::int` }).from(dataSources).where(eq(dataSources.tenantId, ctx.tenantId)),
  );
  if ((n?.n ?? 0) >= MAX_SOURCES) throw new HttpError(409, `A workspace can hold ${MAX_SOURCES} data sources`);
}

function cleanName(v: unknown, fallback: string): string {
  const s = (typeof v === "string" ? v : "").trim().slice(0, 80);
  return s || fallback.slice(0, 80);
}

export interface ConnectionInput {
  kind?: string;
  name?: string;
  host?: string;
  port?: number | string;
  database?: string;
  user?: string;
  password?: string;
  ssl?: string;
  workspace?: boolean;
}

/** Connect a Postgres or MySQL/MariaDB database. The connection is tried (and its tables read) before it is saved. */
export async function addConnection(ctx: TenantContext, b: ConnectionInput) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can connect a database", "forbidden");
  if (b.kind !== "postgres" && b.kind !== "mysql") throw new HttpError(400, "Pick PostgreSQL or MySQL / MariaDB");
  const mode = loadConfig().mode;
  const host = (b.host ?? "").trim();
  const database = (b.database ?? "").trim();
  const user = (b.user ?? "").trim();
  const password = typeof b.password === "string" ? b.password : "";
  const port = Number(b.port ?? (b.kind === "postgres" ? 5432 : 3306));
  if (!host || host.length > 253) throw new HttpError(400, "Give the server's address");
  if (!database || database.length > 128) throw new HttpError(400, "Give the database's name");
  if (!user || user.length > 128) throw new HttpError(400, "Give the user name to sign in to the database with");
  if (password.length > 1024) throw new HttpError(400, "That password is too long");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "The port must be 1 to 65535");
  let ssl: "off" | "require" | "verify" = b.ssl === "verify" ? "verify" : b.ssl === "require" ? "require" : "off";
  // Over the public internet a database password never travels unencrypted.
  if (mode === "saas" && ssl === "off") ssl = "require";
  await assertRoom(ctx);
  const id = crypto.randomUUID();
  const target: Target = { kind: b.kind, mode, conn: { host, port, database, user, password, ssl } };
  let tables: Awaited<ReturnType<typeof loadSchema>>;
  try {
    await pinHost(host, mode);
    tables = await loadSchema(target);
  } catch (e) {
    asHttp(e);
  }
  const config: DataSourceConfig = { host, port, database, user, ssl };
  const row = {
    id,
    tenantId: ctx.tenantId,
    name: cleanName(b.name, database),
    kind: b.kind,
    config,
    secretEnc: sealDataSecret(ctx.tenantId, id, { password }),
    tables,
    tablesAt: new Date(),
    createdBy: ctx.userId,
    workspace: b.workspace === true,
  };
  const [saved] = await withTenant(db(), ctx.tenantId, (tx) => tx.insert(dataSources).values(row).returning());
  await audit(ctx, "data.source_add", id, { name: row.name, kind: b.kind, host, tables: tables.length });
  return publicSource(ctx, saved!);
}

/** Upload a CSV, an XLSX workbook or a SQLite database file. */
export async function addUpload(ctx: TenantContext, file: File, name?: string | null, workspace = false) {
  if (file.size === 0) throw new HttpError(400, "The file is empty");
  if (file.size > UPLOAD_LIMITS.bytes)
    throw new HttpError(413, `Files up to ${Math.round(UPLOAD_LIMITS.bytes / 1024 / 1024)} MB can be uploaded here`);
  await assertRoom(ctx);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const filename = (file.name || "data").slice(0, 200);
  const id = crypto.randomUUID();
  const key = dataSourceKey(ctx.tenantId, id);
  let tables: Awaited<ReturnType<typeof sqliteSchema>>;
  let kind: "sqlite" | "upload";
  try {
    const type = sniffUpload(bytes, filename);
    const path = await files().localPath(ctx.tenantId, key);
    if (type === "sqlite") {
      kind = "sqlite";
      await files().put(ctx.tenantId, key, bytes);
    } else {
      kind = "upload";
      await sqliteBuild(path, type === "csv" ? csvToTables(bytes, filename) : xlsxToTables(bytes));
    }
    tables = await sqliteSchema(path);
    if (tables.length === 0) throw new DataError("The file has no tables", "file");
  } catch (e) {
    await files()
      .delete(ctx.tenantId, key)
      .catch(() => {});
    asHttp(e);
  }
  const row = {
    id,
    tenantId: ctx.tenantId,
    name: cleanName(name, filename.replace(/\.[A-Za-z0-9]+$/, "")),
    kind,
    config: { filename, bytes: file.size } as DataSourceConfig,
    secretEnc: null,
    tables,
    tablesAt: new Date(),
    createdBy: ctx.userId,
    workspace,
  };
  const [saved] = await withTenant(db(), ctx.tenantId, (tx) => tx.insert(dataSources).values(row).returning());
  await audit(ctx, "data.source_add", id, { name: row.name, kind, filename, size: file.size, tables: tables.length });
  return publicSource(ctx, saved!);
}

export async function changeSource(ctx: TenantContext, id: string, b: { name?: string; workspace?: boolean }) {
  const s = await changeable(ctx, id);
  const set: Partial<SourceRow> = {};
  if (typeof b.name === "string") set.name = cleanName(b.name, s.name);
  if (typeof b.workspace === "boolean") set.workspace = b.workspace;
  if (Object.keys(set).length === 0) return publicSource(ctx, s);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(dataSources)
      .set(set)
      .where(and(eq(dataSources.tenantId, ctx.tenantId), eq(dataSources.id, id))),
  );
  await audit(ctx, "data.source_change", id, {
    name: set.name ?? s.name,
    ...("workspace" in set ? { shared: set.workspace } : {}),
  });
  return publicSource(ctx, { ...s, ...set });
}

export async function removeSource(ctx: TenantContext, id: string) {
  const s = await changeable(ctx, id);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.delete(dataSources).where(and(eq(dataSources.tenantId, ctx.tenantId), eq(dataSources.id, id))),
  );
  if (s.kind === "sqlite" || s.kind === "upload")
    await files()
      .delete(ctx.tenantId, dataSourceKey(ctx.tenantId, id))
      .catch(() => {});
  await audit(ctx, "data.source_remove", id, { name: s.name, kind: s.kind });
}

/** Read the tables again (after the database changed). */
export async function refreshTables(ctx: TenantContext, id: string) {
  const s = await source(ctx, id);
  let tables: SourceRow["tables"];
  try {
    tables = await loadSchema(await targetFor(deps(), s));
  } catch (e) {
    asHttp(e);
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(dataSources)
      .set({ tables, tablesAt: new Date() })
      .where(and(eq(dataSources.tenantId, ctx.tenantId), eq(dataSources.id, id))),
  );
  return publicSource(ctx, { ...s, tables, tablesAt: new Date() });
}

export interface DataAnswer extends QueryResult {
  sql: string;
  chart: ReturnType<typeof pickChart>;
  /** The model that wrote the query (null when a person ran their own SQL). */
  model: string | null;
}

const answer = (r: QueryResult & { sql: string }, model: string | null): DataAnswer => ({
  ...r,
  chart: pickChart(r.columns, r.rows),
  model,
});

/**
 * Ask a question. The model writes a query from the table names; it is checked and run; if it is refused or the
 * database rejects it, the model gets the reason and one more try. A question the tables cannot answer comes back as
 * {cannot}.
 */
export async function askSource(
  ctx: TenantContext,
  id: string,
  question: string,
  pick?: string | null,
): Promise<DataAnswer | { cannot: string; sql?: string; model: string | null }> {
  const q = (question ?? "").trim();
  if (!q) throw new HttpError(400, "Ask a question");
  if (q.length > 2000) throw new HttpError(413, "Up to 2,000 characters");
  const s = await source(ctx, id);
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  const chain = await withTenant(db(), ctx.tenantId, (tx) =>
    resolveModelChain(tx, ctx.tenantId, settings, "ask", pick),
  );
  const target = await targetFor(deps(), s).catch(asHttp);
  const dialect = dialectOf(target.kind);
  let retry: { sql: string; error: string } | undefined;
  let model: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await callChain(
      ctx.tenantId,
      chain,
      {
        messages: [
          { role: "system", content: dataSystemPrompt(dialect) },
          { role: "user", content: dataUserPrompt(s.tables, q, retry) },
        ],
        maxTokens: 900,
        temperature: 0,
      },
      { userId: ctx.userId },
    );
    model = out.target.model;
    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "data_source",
        targetId: id,
        detail: { purpose: "data question" },
        model: out.target.model,
        promptTokens: out.result.usage.promptTokens,
        completionTokens: out.result.usage.completionTokens,
        costUsd: out.result.usage.costUsd ?? 0,
      }),
    );
    const parsed = extractSql(out.result.text);
    if ("cannot" in parsed) {
      await audit(ctx, "data.ask", id, { name: s.name, answered: false });
      return { cannot: parsed.cannot, model };
    }
    try {
      const r = await runReadOnly(target, parsed.sql);
      await audit(ctx, "data.ask", id, { name: s.name, answered: true, rows: r.rows.length });
      return answer(r, model);
    } catch (e) {
      const again = e instanceof SqlRefused || (e instanceof DataError && e.kind === "query");
      if (again)
        await audit(ctx, "data.query_refused", id, { name: s.name, reason: (e as Error).message.slice(0, 200) });
      if (!again) asHttp(e);
      if (attempt === 1)
        return {
          cannot:
            e instanceof SqlRefused
              ? `The query the model wrote was not run: ${e.message}.`
              : `The database could not run the query the model wrote: ${(e as Error).message}`,
          sql: parsed.sql,
          model,
        };
      retry = { sql: parsed.sql, error: (e as Error).message };
    }
  }
  throw new HttpError(500, "Internal error");
}

/** Run SQL a person typed or edited: the same guard and limits as the model's. */
export async function runSql(ctx: TenantContext, id: string, text: string): Promise<DataAnswer> {
  const s = await source(ctx, id);
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  try {
    const r = await runReadOnly(await targetFor(deps(), s), String(text ?? ""));
    await audit(ctx, "data.query", id, { name: s.name, rows: r.rows.length });
    return answer(r, null);
  } catch (e) {
    if (e instanceof SqlRefused)
      await audit(ctx, "data.query_refused", id, { name: s.name, reason: e.message.slice(0, 200) });
    asHttp(e);
  }
}

// ---- Saved questions and routine reports -------------------------------------------------------------------------

function publicQuestion(ctx: TenantContext, q: QuestionRow, sourceName: string | null) {
  const { tenantId: _t, ...rest } = q;
  return {
    ...rest,
    sourceName,
    mine: q.createdBy === ctx.userId,
    when: q.cron ? describeSchedule(q.cron, q.timezone) : null,
  };
}

/** Saved questions on sources I can ask (mine, and the workspace's shared ones). */
export async function listQuestions(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ q: dataQuestions, s: dataSources })
      .from(dataQuestions)
      .innerJoin(
        dataSources,
        and(eq(dataSources.tenantId, dataQuestions.tenantId), eq(dataSources.id, dataQuestions.sourceId)),
      )
      .where(eq(dataQuestions.tenantId, ctx.tenantId))
      .orderBy(desc(dataQuestions.createdAt)),
  );
  return rows
    .filter((r) => r.q.createdBy === ctx.userId || (isAdmin(ctx) && r.s.workspace))
    .map((r) => publicQuestion(ctx, r.q, r.s.name));
}

export interface SaveInput {
  sourceId?: string;
  question?: string;
  sql?: string;
  title?: string;
  /** A routine report: when to run it again; leave out for a page that only updates when asked. */
  schedule?: ScheduleSpec | null;
  timezone?: string | null;
}

/** Save a question: run it once more, publish the result as a page, and keep the schedule if one was given. */
export async function saveQuestion(ctx: TenantContext, b: SaveInput) {
  const question = (b.question ?? "").trim().slice(0, 2000);
  const text = (b.sql ?? "").trim();
  if (!b.sourceId || !text) throw new HttpError(400, "Run a question first, then save it");
  const s = await source(ctx, b.sourceId);
  const title = cleanName(b.title, question || "Data report").slice(0, 120);
  let cron: string | null = null;
  const timezone = (b.timezone ?? "UTC").trim() || "UTC";
  if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone ${timezone}`);
  if (b.schedule) {
    if (b.schedule.kind === "once" || b.schedule.kind === "every")
      throw new HttpError(400, "A routine report runs daily, on weekdays, weekly or monthly");
    try {
      cron = specToCron(b.schedule);
      parseCron(cron);
    } catch (e) {
      throw new HttpError(400, `Schedule: ${(e as Error).message}`);
    }
  }
  const [n] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select({ n: sql<number>`count(*)::int` }).from(dataQuestions).where(eq(dataQuestions.tenantId, ctx.tenantId)),
  );
  if ((n?.n ?? 0) >= MAX_QUESTIONS) throw new HttpError(409, `A workspace can hold ${MAX_QUESTIONS} saved questions`);
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  let result: QueryResult & { sql: string };
  try {
    result = await runReadOnly(await targetFor(deps(), s), text);
  } catch (e) {
    asHttp(e);
  }
  const row: QuestionRow = {
    id: crypto.randomUUID(),
    tenantId: ctx.tenantId,
    sourceId: s.id,
    createdBy: ctx.userId,
    title,
    question: question || title,
    sql: result.sql,
    pageId: null,
    cron,
    timezone,
    nextRunAt: nextReportTime({ cron, timezone }),
    lastRunAt: null,
    lastRows: null,
    lastError: null,
    createdAt: new Date(),
  };
  await withTenant(db(), ctx.tenantId, (tx) => tx.insert(dataQuestions).values(row));
  const pageId = await publishResult(deps(), row, s, result, "Saved from Data");
  await audit(ctx, "data.question_save", row.id, {
    title,
    name: s.name,
    ...(cron ? { schedule: describeSchedule(cron, timezone) } : {}),
  });
  return { id: row.id, pageId, when: cron ? describeSchedule(cron, timezone) : null };
}

async function myQuestion(ctx: TenantContext, id: string): Promise<QuestionRow> {
  const [q] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(dataQuestions)
      .where(and(eq(dataQuestions.tenantId, ctx.tenantId), eq(dataQuestions.id, id))),
  );
  if (!q || !(q.createdBy === ctx.userId || isAdmin(ctx))) throw new HttpError(404, "Not found");
  return q;
}

/** Run a saved question now: its page gets a new version. */
export async function rerunQuestion(ctx: TenantContext, id: string) {
  const q = await myQuestion(ctx, id);
  // The source may have been unshared since the question was saved.
  await source(ctx, q.sourceId);
  try {
    const r = await runSavedQuestion(deps(), ctx.tenantId, id);
    await audit(ctx, "data.question_run", id, { title: q.title, rows: r.result.rows.length });
    return { pageId: r.pageId, ...answer(r.result, null) };
  } catch (e) {
    asHttp(e);
  }
}

/** Remove a saved question (and stop its schedule). Its page stays unless `withPage`. */
export async function removeQuestion(ctx: TenantContext, id: string, withPage = false) {
  const q = await myQuestion(ctx, id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(dataQuestions).where(and(eq(dataQuestions.tenantId, ctx.tenantId), eq(dataQuestions.id, id)));
    if (withPage && q.pageId)
      await tx.delete(pages).where(and(eq(pages.tenantId, ctx.tenantId), eq(pages.id, q.pageId)));
  });
  await audit(ctx, "data.question_remove", id, { title: q.title });
}

// ---- Live pages (lib/server/live-pages.ts) ------------------------------------------------------------------------

/** A source this person may ask (theirs, or shared in the workspace), in their space; 404 otherwise. */
export const readableSource = source;

export interface LiveRows {
  columns: string[];
  rows: QueryResult["rows"];
  truncated: boolean;
  chart: ReturnType<typeof pickChart>;
}

/**
 * A live table or chart's rows, as this person: a saved question (its SQL checked again) or a source and a query. The
 * source must be one they may ask themselves; the query is read-only, 15 seconds, at most `maxRows` rows.
 */
export async function liveRows(
  ctx: TenantContext,
  b: { kind: "question"; questionId: string } | { kind: "sql"; sourceId: string; sql: string },
  maxRows: number,
): Promise<LiveRows> {
  let sourceId: string;
  let text: string;
  if (b.kind === "question") {
    const [q] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(dataQuestions)
        .where(and(eq(dataQuestions.tenantId, ctx.tenantId), eq(dataQuestions.id, b.questionId))),
    );
    if (!q) throw new HttpError(404, "That saved question was removed");
    sourceId = q.sourceId;
    text = q.sql;
  } else {
    sourceId = b.sourceId;
    text = b.sql;
  }
  const s = await source(ctx, sourceId).catch(() => {
    throw new HttpError(403, "You can't see this data", "data_forbidden");
  });
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  try {
    const r = await runReadOnly(await targetFor(deps(), s), text, { rows: maxRows });
    return { columns: r.columns, rows: r.rows, truncated: r.truncated, chart: pickChart(r.columns, r.rows) };
  } catch (e) {
    asHttp(e);
  }
}

/**
 * A live form adds one row: only to a table of a file Inferazo built from an upload (kind "upload"; never a connected
 * database, which stays read-only), that this person may ask. Field names map to columns by name, ignoring case and
 * spaces; "sent_at" and "sent_by" are filled when the table has them.
 */
export async function appendFormRow(
  ctx: TenantContext,
  sourceId: string,
  table: string,
  values: Record<string, string | number | null>,
  sentBy: string,
): Promise<void> {
  const s = await source(ctx, sourceId).catch(() => {
    throw new HttpError(403, "You can't add to this data", "data_forbidden");
  });
  if (s.kind !== "upload")
    throw new HttpError(400, "A form can only add rows to a table made in Inferazo, not to a connected database");
  const t = s.tables.find((x) => x.name === table);
  if (!t) throw new HttpError(400, `The table ${table} is not in ${s.name}`);
  const norm = (x: string) => x.toLowerCase().replace(/[\s_]+/g, "");
  const row: Record<string, string | number | null> = {};
  for (const [k, v] of Object.entries(values)) {
    const col = t.columns.find((c) => norm(c.name) === norm(k));
    if (col) row[col.name] = v;
  }
  const sentAt = t.columns.find((c) => norm(c.name) === "sentat");
  if (sentAt) row[sentAt.name] = new Date().toISOString();
  const who = t.columns.find((c) => norm(c.name) === "sentby");
  if (who) row[who.name] = sentBy;
  if (Object.keys(row).length === 0) throw new HttpError(400, `None of the form's fields is a column of ${table}`);
  try {
    await sqliteAppend(await files().localPath(ctx.tenantId, dataSourceKey(ctx.tenantId, s.id)), table, row);
  } catch (e) {
    asHttp(e);
  }
}

/**
 * A new, empty table for a live form ("collect supplier details"): an upload-kind source with the form's fields as
 * columns plus sent_at and sent_by, owned by this person and shared in the workspace when `workspace`.
 */
export async function createFormTable(
  ctx: TenantContext,
  name: string,
  fields: { name: string; type: string }[],
  workspace: boolean,
) {
  await assertRoom(ctx);
  const id = crypto.randomUUID();
  const key = dataSourceKey(ctx.tenantId, id);
  const table = safeName(name, "form");
  const used = new Set<string>();
  const columns = [
    ...fields.map((f) => ({ name: f.name, type: f.type })),
    { name: "sent_at", type: "text" },
    { name: "sent_by", type: "text" },
  ]
    .map((f) => ({ name: safeName(f.name, "field"), type: (f.type === "number" ? "REAL" : "TEXT") as "REAL" | "TEXT" }))
    .filter((c) => !used.has(c.name.toLowerCase()) && used.add(c.name.toLowerCase()));
  let tables: Awaited<ReturnType<typeof sqliteSchema>>;
  try {
    const path = await files().localPath(ctx.tenantId, key);
    await sqliteBuild(path, [{ name: table, columns, rows: [] }]);
    tables = await sqliteSchema(path);
  } catch (e) {
    await files()
      .delete(ctx.tenantId, key)
      .catch(() => {});
    asHttp(e);
  }
  const row = {
    id,
    tenantId: ctx.tenantId,
    name: cleanName(name, "Form"),
    kind: "upload",
    config: { filename: `${table}.sqlite`, bytes: 0 } as DataSourceConfig,
    secretEnc: null,
    tables,
    tablesAt: new Date(),
    createdBy: ctx.userId,
    workspace,
  };
  await withTenant(db(), ctx.tenantId, (tx) => tx.insert(dataSources).values(row));
  await audit(ctx, "data.source_add", id, { name: row.name, kind: "upload", form: true, tables: 1 });
  return { sourceId: id, table };
}

/** What a page builder (a person or a bot) may bind to: sources and saved questions this person may use. */
export async function liveDataCatalog(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(dataSources).where(eq(dataSources.tenantId, ctx.tenantId)),
  );
  const mine = rows.filter((s) => canAsk(ctx, s));
  const qs = await listQuestions(ctx).catch(() => []);
  return {
    sources: mine.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      writable: s.kind === "upload",
      tables: s.tables.slice(0, 40).map((t) => ({ name: t.name, columns: t.columns.slice(0, 40).map((c) => c.name) })),
    })),
    questions: qs
      .filter((q) => mine.some((s) => s.id === q.sourceId))
      .map((q) => ({ id: q.id, title: q.title, sourceId: q.sourceId })),
  };
}
