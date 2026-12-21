/**
 * Saved questions and routine reports (Ask → Data), shared by the web app and the worker.
 *
 * A saved question keeps its SQL. Running it again never calls a model: the SQL is checked again (sql-guard.ts) and
 * run read-only (run.ts), and the result becomes the newest version of the question's report page. A routine report
 * is a saved question with a schedule: the worker claims the due ones (claim_due_data_questions()) and runs them.
 * No database transaction of ours is held open while the person's database is queried.
 */
import { nextCronTime } from "@inferazo/bots/cron";
import { dataSourceKey, type LocalStorage, log } from "@inferazo/core";
import {
  addPageVersion,
  createPage,
  type DataSourceConfig,
  type Db,
  dataQuestions,
  dataSources,
  logActivity,
  pages,
  withSpaceScope,
  withTenant,
} from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { openDataSecret } from "./crypto";
import { resultMarkdown } from "./report";
import { runReadOnly, type Target } from "./run";
import type { QueryResult } from "./types";

export interface DataDeps {
  db: Db;
  storage: LocalStorage;
  mode: "saas" | "onprem";
}

type SourceRow = typeof dataSources.$inferSelect;
type QuestionRow = typeof dataQuestions.$inferSelect;

/** How to reach a source: the decrypted connection for a database, the file's path for an upload. */
export async function targetFor(deps: DataDeps, s: SourceRow): Promise<Target> {
  if (s.kind === "postgres" || s.kind === "mysql") {
    const c = s.config as DataSourceConfig;
    const password = s.secretEnc ? openDataSecret(s.tenantId, s.id, s.secretEnc).password : "";
    return {
      kind: s.kind,
      mode: deps.mode,
      conn: {
        host: c.host ?? "",
        port: c.port ?? (s.kind === "postgres" ? 5432 : 3306),
        database: c.database ?? "",
        user: c.user ?? "",
        password,
        // The trial reaches databases over the public internet: never without TLS, whatever the row says.
        ssl: deps.mode === "saas" && (c.ssl ?? "off") === "off" ? "require" : (c.ssl ?? "off"),
      },
    };
  }
  return { kind: "sqlite", file: await deps.storage.localPath(s.tenantId, dataSourceKey(s.tenantId, s.id)) };
}

export function nextReportTime(q: Pick<QuestionRow, "cron" | "timezone">, from = new Date()): Date | null {
  if (!q.cron) return null;
  try {
    return nextCronTime(q.cron, from, q.timezone);
  } catch {
    return null;
  }
}

/** Publish a result as the question's page: a new page the first time, a new version after that. */
export async function publishResult(
  deps: DataDeps,
  q: QuestionRow,
  source: Pick<SourceRow, "name"> & Partial<Pick<SourceRow, "spaceId">>,
  result: QueryResult & { sql: string },
  note: string,
): Promise<string> {
  // The page lands in the source's space (Spaces), also when the worker runs a scheduled question.
  if (source.spaceId) {
    const spaceId = source.spaceId;
    return withSpaceScope(spaceId, () => publishResult(deps, q, { name: source.name }, result, note));
  }
  const content = resultMarkdown({
    question: q.question,
    sourceName: source.name,
    sql: result.sql,
    result,
    ranAt: new Date(),
  });
  return withTenant(deps.db, q.tenantId, async (tx) => {
    let pageId = q.pageId;
    if (pageId) {
      const [p] = await tx
        .select({ id: pages.id })
        .from(pages)
        .where(and(eq(pages.tenantId, q.tenantId), eq(pages.id, pageId)));
      if (!p) pageId = null;
    }
    if (pageId) {
      await addPageVersion(tx, q.tenantId, pageId, { content, note, createdBy: q.createdBy });
    } else {
      pageId = await createPage(tx, {
        tenantId: q.tenantId,
        kind: "report",
        title: q.title,
        content,
        createdBy: q.createdBy,
        sourceType: "data_question",
        sourceId: q.id,
        note,
      });
    }
    await tx
      .update(dataQuestions)
      .set({ pageId, lastRunAt: new Date(), lastRows: result.rows.length, lastError: null })
      .where(and(eq(dataQuestions.tenantId, q.tenantId), eq(dataQuestions.id, q.id)));
    return pageId;
  });
}

/** Run one saved question now and publish it. Throws what the run threw (the caller decides how to say it). */
export async function runSavedQuestion(
  deps: DataDeps,
  tenantId: string,
  questionId: string,
  note = "Run again",
): Promise<{ pageId: string; result: QueryResult & { sql: string } }> {
  const found = await withTenant(deps.db, tenantId, async (tx) => {
    const [q] = await tx
      .select()
      .from(dataQuestions)
      .where(and(eq(dataQuestions.tenantId, tenantId), eq(dataQuestions.id, questionId)));
    if (!q) return null;
    const [s] = await tx
      .select()
      .from(dataSources)
      .where(and(eq(dataSources.tenantId, tenantId), eq(dataSources.id, q.sourceId)));
    return s ? { q, s } : null;
  });
  if (!found) throw new Error("That saved question no longer exists");
  const result = await runReadOnly(await targetFor(deps, found.s), found.q.sql);
  const pageId = await publishResult(deps, found.q, found.s, result, note);
  return { pageId, result };
}

/** The worker's part: run every routine report that is due. Returns how many ran (well or not). */
export async function runDueDataReports(deps: DataDeps, limit = 5): Promise<number> {
  const due = await deps.db.execute<{ id: string; tenant_id: string }>(
    sql`select * from claim_due_data_questions(${limit})`,
  );
  for (const d of due.rows) {
    let error: string | null = null;
    let rows = 0;
    try {
      rows = (await runSavedQuestion(deps, d.tenant_id, d.id, "Scheduled run")).result.rows.length;
    } catch (e) {
      error = (e as Error).message.slice(0, 500);
      log.warn("data report failed", { tenant_id: d.tenant_id, question_id: d.id, error });
    }
    await withTenant(deps.db, d.tenant_id, async (tx) => {
      const [q] = await tx
        .select()
        .from(dataQuestions)
        .where(and(eq(dataQuestions.tenantId, d.tenant_id), eq(dataQuestions.id, d.id)));
      if (!q) return;
      await tx
        .update(dataQuestions)
        .set({ nextRunAt: nextReportTime(q), ...(error ? { lastError: error, lastRunAt: new Date() } : {}) })
        .where(and(eq(dataQuestions.tenantId, d.tenant_id), eq(dataQuestions.id, d.id)));
      await logActivity(tx, {
        tenantId: d.tenant_id,
        actorId: null,
        action: error ? "data.report_failed" : "data.report_run",
        targetType: "data_question",
        targetId: d.id,
        detail: error ? { title: q.title, reason: error } : { title: q.title, rows },
      });
    });
  }
  return due.rows.length;
}
