import {
  activityLog,
  creations,
  creationVersions,
  docFiles,
  docs,
  libraryFiles,
  mediaItems,
  scribeNotes,
  user,
  voiceClips,
  withTenant,
} from "@inferazo/db";
import { catalogModel } from "@inferazo/media";
import { FORMAT_LABEL, isOfficeFormat } from "@inferazo/rag";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { modelLabel } from "../privacy";
import type { TenantContext } from "./context";
import { canManage, canRead } from "./docs";
import { listPages } from "./pages";
import { db } from "./services";

/**
 * The Library (/ask/library): everything made in the workspace, newest first, in one list — pictures and clips
 * (media_items), speech (voice_clips) and Scribe recordings/notes. Every read goes through withTenant (RLS) and also
 * filters by tenant_id. Pictures, clips and speech are the workspace's: every member sees them; admins may delete
 * any, a member their own (media.ts / voice.ts deleteItem / deleteClip enforce it). Scribe notes keep their own,
 * stricter rule: only the clinician who made one sees it, here as on the Scribe tab. Docs follow their own sharing
 * (lib/server/docs.ts: a private doc only for its author and admins); files made from a spec are the workspace's.
 * Carousels and videos from Ask → Create are listed as "creation" (their first slide or poster as the picture).
 */
export type LibraryType = "image" | "video" | "audio" | "scribe" | "doc" | "file" | "page" | "creation";
export const LIBRARY_TYPES: LibraryType[] = ["image", "video", "audio", "scribe", "doc", "file", "page", "creation"];

export interface LibraryItem {
  id: string;
  type: LibraryType;
  /** The prompt, the spoken text's title, or the note's title. */
  title: string;
  /** Full prompt or spoken text, for the viewer and search. */
  text: string;
  model: string | null;
  modelName: string | null;
  /** "16:9" for pictures and clips, the voice for speech, the note's status for Scribe. */
  detail: string | null;
  status: string;
  bytes: number | null;
  createdAt: string;
  createdBy: string;
  createdByEmail: string | null;
  costUsd: number | null;
  url: string | null;
  /** Where the full item lives (its own tab). */
  openHref: string;
  /** The API path that deletes it, when this person may. */
  deleteUrl: string | null;
}

export interface LibraryQuery {
  type?: string | null;
  person?: string | null;
  q?: string | null;
  limit?: number;
}

/** Pure: filter + search + newest first. The route runs it after loading; the page runs the same for instant filters. */
export function filterLibrary(items: LibraryItem[], f: LibraryQuery): LibraryItem[] {
  const q = (f.q ?? "").trim().toLowerCase();
  return items
    .filter((i) => !f.type || f.type === "all" || i.type === f.type)
    .filter((i) => !f.person || f.person === "all" || i.createdBy === f.person)
    .filter((i) => !q || i.title.toLowerCase().includes(q) || i.text.toLowerCase().includes(q))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, f.limit ?? 500);
}

const MAX_EACH = 300;
const CREATION_KIND: Record<string, string> = {
  carousel: "Carousel",
  video: "Video",
  clips: "Clips",
  captions: "Captioned video",
};

export async function listLibrary(ctx: TenantContext, f: LibraryQuery = {}) {
  const admin = ctx.role === "owner" || ctx.role === "admin";
  const want = (t: LibraryType) => !f.type || f.type === "all" || f.type === t;
  const rows = await withTenant(db(), ctx.tenantId, async (tx) => {
    const media =
      want("image") || want("video")
        ? await tx
            .select()
            .from(mediaItems)
            .where(eq(mediaItems.tenantId, ctx.tenantId))
            .orderBy(desc(mediaItems.createdAt))
            .limit(MAX_EACH)
        : [];
    const voice = want("audio")
      ? await tx
          .select()
          .from(voiceClips)
          .where(eq(voiceClips.tenantId, ctx.tenantId))
          .orderBy(desc(voiceClips.createdAt))
          .limit(MAX_EACH)
      : [];
    const notes = want("scribe")
      ? await tx
          .select()
          .from(scribeNotes)
          .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.createdBy, ctx.userId)))
          .orderBy(desc(scribeNotes.createdAt))
          .limit(MAX_EACH)
      : [];
    const docRows = want("doc")
      ? await tx
          .select()
          .from(docs)
          .where(eq(docs.tenantId, ctx.tenantId))
          .orderBy(desc(docs.updatedAt))
          .limit(MAX_EACH)
      : [];
    const docFileRows = want("file")
      ? await tx
          .select()
          .from(docFiles)
          .where(eq(docFiles.tenantId, ctx.tenantId))
          .orderBy(desc(docFiles.createdAt))
          .limit(MAX_EACH)
      : [];
    // Files: saved from an agent computer's downloads, or uploaded in parts (computer-files.ts).
    const fileRows = want("file")
      ? await tx
          .select()
          .from(libraryFiles)
          .where(eq(libraryFiles.tenantId, ctx.tenantId))
          .orderBy(desc(libraryFiles.createdAt))
          .limit(MAX_EACH)
      : [];
    const made = want("creation")
      ? await tx
          .select()
          .from(creations)
          .where(eq(creations.tenantId, ctx.tenantId))
          .orderBy(desc(creations.updatedAt))
          .limit(MAX_EACH)
      : [];
    const madeVersions = made.length
      ? await tx
          .select()
          .from(creationVersions)
          .where(
            and(
              eq(creationVersions.tenantId, ctx.tenantId),
              inArray(
                creationVersions.creationId,
                made.map((c) => c.id),
              ),
            ),
          )
      : [];
    const ids = [...media.map((m) => m.id), ...voice.map((v) => v.id)];
    const costs = ids.length
      ? await tx
          .select({ id: activityLog.targetId, cost: sql<number>`sum(${activityLog.costUsd})::float` })
          .from(activityLog)
          .where(and(eq(activityLog.tenantId, ctx.tenantId), inArray(activityLog.targetId, ids)))
          .groupBy(activityLog.targetId)
      : [];
    return {
      media,
      voice,
      notes,
      costs,
      fileRows,
      docRows: docRows.filter((d) => canRead(ctx, d)),
      docFileRows,
      made,
      madeVersions,
    };
  });
  // Only names of people who made something listed here; the user table has no tenant column, so it is read by id.
  // Pages: the person's own, shared ones, and (admins) bots' pages, by the same rule as the Pages list.
  const pageRows = want("page") ? await listPages(ctx) : [];
  const people = [
    ...new Set(
      [...rows.media, ...rows.voice, ...rows.notes, ...rows.fileRows, ...rows.made, ...pageRows]
        .map((r) => r.createdBy)
        .filter(Boolean),
    ),
  ];
  const emails = people.length
    ? await db().select({ id: user.id, email: user.email }).from(user).where(inArray(user.id, people))
    : [];
  const emailOf = new Map(emails.map((e) => [e.id, e.email]));
  const costOf = new Map(rows.costs.map((c) => [c.id, c.cost]));
  const canDelete = (by: string) => admin || by === ctx.userId;

  const items: LibraryItem[] = [
    ...rows.media.map((m) => ({
      id: m.id,
      type: (m.kind === "video" ? "video" : "image") as LibraryType,
      title: m.prompt.slice(0, 120),
      text: m.prompt,
      model: m.model,
      modelName: catalogModel(m.model)?.name ?? modelLabel(m.model),
      detail: m.size,
      status: m.status,
      bytes: null,
      createdAt: m.createdAt.toISOString(),
      createdBy: m.createdBy,
      createdByEmail: emailOf.get(m.createdBy) ?? null,
      costUsd: costOf.get(m.id) ?? null,
      url: m.status === "ready" ? `/api/media/${m.id}/file` : null,
      openHref: "/ask/images",
      deleteUrl: canDelete(m.createdBy) ? `/api/media/${m.id}` : null,
    })),
    ...rows.voice.map((v) => ({
      id: v.id,
      type: "audio" as LibraryType,
      title: v.title,
      text: v.text,
      model: v.model,
      modelName: catalogModel(v.model)?.name ?? modelLabel(v.model),
      detail: v.voice,
      status: v.status,
      bytes: v.bytes,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.createdBy,
      createdByEmail: emailOf.get(v.createdBy) ?? null,
      costUsd: costOf.get(v.id) ?? null,
      url: v.status === "ready" ? `/api/voice/${v.id}/file` : null,
      openHref: "/ask/voice",
      deleteUrl: canDelete(v.createdBy) ? `/api/voice/${v.id}` : null,
    })),
    ...rows.notes.map((n) => ({
      id: n.id,
      type: "scribe" as LibraryType,
      title: n.title,
      text: n.title,
      model: n.noteModel,
      modelName: n.noteModel ? modelLabel(n.noteModel) : null,
      detail: n.status,
      status: n.status,
      bytes: n.sizeBytes,
      createdAt: n.createdAt.toISOString(),
      createdBy: n.createdBy,
      createdByEmail: emailOf.get(n.createdBy) ?? null,
      costUsd: null,
      url: n.audioKey ? `/api/scribe/${n.id}/audio` : null,
      openHref: "/ask/scribe",
      // Only the clinician sees a note at all, so whoever sees it may delete it (the Scribe API checks again).
      deleteUrl: `/api/scribe/${n.id}`,
    })),
    ...rows.fileRows.map((r) => ({
      id: r.id,
      type: "file" as LibraryType,
      title: r.name,
      text: r.name,
      model: null,
      modelName: null,
      detail: r.source === "computer" ? "From an agent computer" : (r.type ?? "file").toUpperCase(),
      status: "ready",
      bytes: r.bytes,
      createdAt: r.createdAt.toISOString(),
      createdBy: r.createdBy,
      createdByEmail: emailOf.get(r.createdBy) ?? null,
      costUsd: null,
      url: `/api/library/files/${r.id}`,
      openHref: r.sessionId ? "/settings/computer" : "/ask/library",
      deleteUrl: canDelete(r.createdBy) ? `/api/library/files/${r.id}` : null,
    })),
    ...rows.docRows.map((d) => ({
      id: d.id,
      type: "doc" as LibraryType,
      title: d.title,
      text: d.body.slice(0, 2000),
      model: null,
      modelName: null,
      detail: d.visibility === "workspace" ? "Shared with the workspace" : "Private",
      status: "ready",
      bytes: null,
      createdAt: d.updatedAt.toISOString(),
      createdBy: d.createdBy,
      createdByEmail: d.updatedByLabel ?? d.createdByLabel,
      costUsd: null,
      url: null,
      openHref: `/ask/library/docs/${d.id}`,
      deleteUrl: canManage(ctx, d) ? `/api/library/docs/${d.id}` : null,
    })),
    ...rows.docFileRows.map((f) => ({
      id: f.id,
      type: "file" as LibraryType,
      title: f.title,
      text: f.filename,
      model: null,
      modelName: null,
      detail: isOfficeFormat(f.format) ? FORMAT_LABEL[f.format] : f.format,
      status: "ready",
      bytes: f.sizeBytes,
      createdAt: f.createdAt.toISOString(),
      createdBy: f.createdBy,
      createdByEmail: f.createdByLabel,
      costUsd: null,
      url: `/api/doc-files/${f.id}/file`,
      openHref: "/ask/library?type=file",
      deleteUrl: canDelete(f.createdBy) ? `/api/doc-files/${f.id}` : null,
    })),
    ...rows.made.map((c) => {
      const vs = rows.madeVersions.filter((v) => v.creationId === c.id);
      const cur = vs.find((v) => v.n === c.currentVersion);
      const latest = vs.reduce<(typeof vs)[number] | undefined>((a, v) => (!a || v.n > a.n ? v : a), undefined);
      const cover =
        cur?.status === "ready" ? cur.files.find((x) => x.role === "slide" || x.role === "poster") : undefined;
      return {
        id: c.id,
        type: "creation" as LibraryType,
        title: c.title,
        text: vs.map((v) => v.ask).join("\n"),
        model: cur?.model ?? null,
        modelName: cur?.model ? modelLabel(cur.model) : null,
        detail: CREATION_KIND[c.kind] ?? c.kind,
        status: latest?.status === "ready" || cur ? "ready" : latest?.status === "failed" ? "failed" : "running",
        bytes: cur ? cur.files.reduce((a, x) => a + x.bytes, 0) : null,
        createdAt: c.createdAt.toISOString(),
        createdBy: c.createdBy,
        createdByEmail: emailOf.get(c.createdBy) ?? null,
        costUsd: vs.reduce((a, v) => a + Number(v.costUsd), 0) || null,
        url: cur && cover ? `/api/create/${c.id}/files/${cur.n}/${cover.name}` : null,
        openHref: `/ask/create?open=${c.id}`,
        deleteUrl: canDelete(c.createdBy) ? `/api/create/${c.id}` : null,
      };
    }),
  ];
  for (const p of pageRows) {
    items.push({
      id: p.id,
      type: "page",
      title: p.title,
      text: p.title,
      model: null,
      modelName: null,
      detail: p.kind === "app" ? "Built page" : "Report",
      status: "ready",
      bytes: null,
      createdAt: p.updatedAt.toISOString(),
      createdBy: p.createdBy,
      createdByEmail: emailOf.get(p.createdBy) ?? null,
      costUsd: null,
      url: null,
      openHref: `/pages/${p.id}`,
      deleteUrl: p.canChange ? `/api/pages/${p.id}` : null,
    });
  }
  const listed = filterLibrary(items, f);
  const peopleList = people.map((id) => ({ id, email: emailOf.get(id) ?? null }));
  return { items: listed, people: peopleList, me: { id: ctx.userId, admin } };
}
