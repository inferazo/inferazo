/**
 * Page storage shared by the web app (lib/server/pages.ts) and the worker (scheduled reports). Tables:
 * pages-schema.ts. Every query filters by tenant_id on top of RLS.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { tenantSettings } from "./app-schema";
import { member, user } from "./auth-schema";
import { botRuns, routines } from "./bots-schema";
import { type Db, type Tx, withTenant } from "./client";
import { pageLinks, pages, pageVersions } from "./pages-schema";

export type PageKind = "report" | "app" | "live";
/** Largest page body kept (a report's markdown or an app's HTML). */
export const PAGE_MAX_CHARS = 400_000;
/** Largest JSON snapshot an app page may carry. */
export const PAGE_DATA_MAX_CHARS = 200_000;
/** Inferazo Cloud: a shared link lasts at most this long. */
export const TRIAL_LINK_DAYS = 14;

export const hashLinkToken = (t: string) => createHash("sha256").update(t).digest("hex");

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(pw, salt, 32).toString("hex")}`;
}

export function passwordMatches(pw: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, "hex");
  const got = scryptSync(pw, Buffer.from(salt, "hex"), want.length);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** "Weekly overdue invoices" from a report's first heading or line. */
export function titleFrom(content: string, fallback = "Report"): string {
  const line = content
    .split("\n")
    .map((l) =>
      l
        .replace(/^#+\s*/, "")
        .replace(/[*_`[\]]/g, "")
        .trim(),
    )
    .find((l) => l.length > 0);
  return (line ?? fallback).slice(0, 120) || fallback;
}

export async function createPage(
  tx: Tx,
  p: {
    tenantId: string;
    kind: PageKind;
    title: string;
    content: string;
    data?: unknown;
    createdBy: string;
    botId?: string | null;
    sourceType: string;
    sourceId?: string | null;
    workspace?: boolean;
    note?: string | null;
  },
): Promise<string> {
  const id = crypto.randomUUID();
  await tx.insert(pages).values({
    id,
    tenantId: p.tenantId,
    kind: p.kind,
    title: p.title.slice(0, 200),
    createdBy: p.createdBy,
    botId: p.botId ?? null,
    sourceType: p.sourceType,
    sourceId: p.sourceId ?? null,
    workspace: p.workspace ?? false,
    currentVersion: 1,
  });
  await tx.insert(pageVersions).values({
    tenantId: p.tenantId,
    pageId: id,
    version: 1,
    content: p.content.slice(0, PAGE_MAX_CHARS),
    data: p.data ?? null,
    note: p.note ?? null,
    createdBy: p.createdBy,
  });
  return id;
}

/** A new newest version; returns its number. */
export async function addPageVersion(
  tx: Tx,
  tenantId: string,
  pageId: string,
  v: { content: string; data?: unknown; note?: string | null; createdBy: string; title?: string },
): Promise<number> {
  const [row] = await tx
    .update(pages)
    .set({
      currentVersion: sql`${pages.currentVersion} + 1`,
      updatedAt: new Date(),
      ...(v.title ? { title: v.title.slice(0, 200) } : {}),
    })
    .where(and(eq(pages.tenantId, tenantId), eq(pages.id, pageId)))
    .returning({ n: pages.currentVersion });
  if (!row) throw new Error("page vanished");
  await tx.insert(pageVersions).values({
    tenantId,
    pageId,
    version: row.n,
    content: v.content.slice(0, PAGE_MAX_CHARS),
    data: v.data ?? null,
    note: v.note ?? null,
    createdBy: v.createdBy,
  });
  return row.n;
}

export async function pageVersion(tx: Tx, tenantId: string, pageId: string, version?: number) {
  const [v] = await tx
    .select()
    .from(pageVersions)
    .where(
      and(
        eq(pageVersions.tenantId, tenantId),
        eq(pageVersions.pageId, pageId),
        ...(version ? [eq(pageVersions.version, version)] : []),
      ),
    )
    .orderBy(desc(pageVersions.version))
    .limit(1);
  return v ?? null;
}

/** A new link; returns the secret token (shown once; only its hash is kept). */
export async function createPageLink(
  tx: Tx,
  l: { tenantId: string; pageId: string; createdBy: string; expiresAt: Date | null; password?: string | null },
): Promise<{ id: string; token: string }> {
  const token = randomBytes(24).toString("base64url");
  const id = crypto.randomUUID();
  await tx.insert(pageLinks).values({
    id,
    tenantId: l.tenantId,
    pageId: l.pageId,
    tokenHash: hashLinkToken(token),
    passwordHash: l.password ? hashPassword(l.password) : null,
    expiresAt: l.expiresAt,
    createdBy: l.createdBy,
  });
  return { id, token };
}

// ---- Scheduled reports -------------------------------------------------------------------------------------------

/** Up to this many addresses per scheduled report. */
export const REPORT_MAX_RECIPIENTS = 20;

/** Does an outside address match the workspace's allow-list ("ana@client.example" or "@client.example")? */
export function onReportAllowList(email: string, allow: string[]): boolean {
  const e = email.toLowerCase();
  const domain = e.slice(e.lastIndexOf("@"));
  return allow.some((a) => {
    const x = a.toLowerCase();
    return x.startsWith("@") ? domain === x : e === x;
  });
}

/**
 * Split report recipients into workspace members and allowed outside addresses; anything else is refused. Members
 * are looked up in the workspace (member + user); outside ones must be on tenant_settings.report_email_allow.
 */
export async function checkReportRecipients(
  tx: Tx,
  tenantId: string,
  emails: string[],
): Promise<{ members: string[]; outside: string[]; refused: string[] }> {
  const want = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (want.length === 0) return { members: [], outside: [], refused: [] };
  const rows = await tx
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), inArray(sql`lower(${user.email})`, want)));
  const memberSet = new Set(rows.map((r) => r.email.toLowerCase()));
  const [s] = await tx
    .select({ allow: tenantSettings.reportEmailAllow })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  const allow = s?.allow ?? [];
  const out = { members: [] as string[], outside: [] as string[], refused: [] as string[] };
  for (const e of want) {
    if (memberSet.has(e)) out.members.push(e);
    else if (onReportAllowList(e, allow)) out.outside.push(e);
    else out.refused.push(e);
  }
  return out;
}

export interface ReportMail {
  to: string;
  subject: string;
  text: string;
  tenantId: string;
}

/**
 * A finished run of a routine with report_page on: its reply becomes the newest version of the routine's report page
 * (made on the first run, shared in the workspace, owned by the routine's creator, kept with the bot), then it is
 * emailed to the routine's recipients, checked again now (someone may have left or been taken off the allow-list).
 * Members get a link to the page; outside addresses get the report text only (no link into the workspace). Once per
 * run: a version that already names this run is not made again.
 */
export async function deliverRoutineReport(
  db: Db,
  tenantId: string,
  runId: string,
  o: { send?: (m: ReportMail) => Promise<void>; appUrl: string },
): Promise<{ pageId: string; version: number; sent: number } | null> {
  const job = await withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ run: botRuns, r: routines })
      .from(botRuns)
      .innerJoin(routines, and(eq(routines.tenantId, botRuns.tenantId), eq(routines.id, botRuns.routineId)))
      .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, runId)));
    if (!row?.r.reportPage || row.run.status !== "done" || !row.run.result) return null;
    const note = `Run ${runId}`;
    const [page] = await tx
      .select()
      .from(pages)
      .where(and(eq(pages.tenantId, tenantId), eq(pages.sourceType, "routine"), eq(pages.sourceId, row.r.id)));
    const content = row.run.result;
    let pageId: string;
    let version: number;
    if (page) {
      const [dup] = await tx
        .select({ v: pageVersions.version })
        .from(pageVersions)
        .where(and(eq(pageVersions.tenantId, tenantId), eq(pageVersions.pageId, page.id), eq(pageVersions.note, note)));
      if (dup) return null;
      pageId = page.id;
      version = await addPageVersion(tx, tenantId, page.id, { content, note, createdBy: row.r.createdBy });
    } else {
      pageId = await createPage(tx, {
        tenantId,
        kind: "report",
        title: row.r.name,
        content,
        createdBy: row.r.createdBy,
        botId: row.r.botId,
        sourceType: "routine",
        sourceId: row.r.id,
        workspace: true,
        note,
      });
      version = 1;
    }
    const to = await checkReportRecipients(tx, tenantId, row.r.reportEmailTo ?? []);
    return { routine: row.r, pageId, version, content, to };
  });
  if (!job) return null;
  const url = `${o.appUrl.replace(/\/$/, "")}/pages/${job.pageId}`;
  const subject = `${job.routine.name} (report)`;
  let sent = 0;
  if (o.send) {
    for (const addr of job.to.members) {
      await o.send({ to: addr, tenantId, subject, text: `${job.content}\n\n---\nOpen the page: ${url}\n` });
      sent++;
    }
    for (const addr of job.to.outside) {
      await o.send({
        to: addr,
        tenantId,
        subject,
        text: `${job.content}\n\n---\nA scheduled report from an Inferazo workspace.\n`,
      });
      sent++;
    }
  }
  await withTenant(db, tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      action: "page.report_sent",
      targetType: "page",
      targetId: job.pageId,
      detail: {
        name: job.routine.name,
        version: job.version,
        recipients: sent,
        refused: job.to.refused.length,
        runId,
      },
    }),
  );
  return { pageId: job.pageId, version: job.version, sent };
}
