/**
 * Built-in "Create" tools: a bot makes carousels and short videos with the same templates as Ask → Create
 * (docs/create.md). The tools only queue a creation (rows in `creations` / `creation_versions`); the web app's render
 * queue drafts and renders it, and the bot waits a little for it or checks back with create.check. What a bot makes
 * lands in the Library like anything else. Posting it outside the office is a separate connector tool, which
 * waits for a person's approval like every "send".
 *
 * - The tenant and bot come from the run (GatewayCallContext), never from the model's arguments.
 * - Inputs are workspace documents, Library pictures and Create uploads of this tenant only (looked up under RLS).
 * - Inferazo Cloud's daily limit counts here as in the web app; spend is metered when the draft is made.
 */
import { randomUUID } from "node:crypto";
import { createPerDay } from "@inferazo/create/enabled";
import { type Template, templatesForPacks } from "@inferazo/create/templates";
import {
  type CreationInput,
  createAssets,
  creations,
  creationVersions,
  type Db,
  documents,
  logActivity,
  mediaItems,
  packInstalls,
  type Tx,
  withTenant,
} from "@inferazo/db";
import { and, count, eq, gte, ne } from "drizzle-orm";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import type { ToolDef } from "./types";

export const CREATE_CONNECTOR = "create";
export const CREATE_LABEL = "Create (carousels and videos)";

const files = {
  type: "array",
  maxItems: 20,
  items: { type: "string" },
  description:
    "Ids of files to use, in order: workspace document ids (from search_documents), Library picture ids, or uploads",
};

export const CREATE_TOOLS: ToolDef[] = [
  {
    name: `${CREATE_CONNECTOR}.list_templates`,
    connector: CREATE_CONNECTOR,
    effect: "read",
    description: "List what you can make: template id, name, what it is for and what it needs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: `${CREATE_CONNECTOR}.make_carousel`,
    connector: CREATE_CONNECTOR,
    effect: "write",
    description:
      "Make a carousel (PNG slides, plus a PDF for LinkedIn) from a plain-words request and optional documents and " +
      "pictures. Waits up to about two minutes; if it is not ready by then, check later with create.check.",
    inputSchema: {
      type: "object",
      properties: {
        request: { type: "string", description: "What it should say, for whom, how many slides" },
        template: { type: "string", description: "A carousel template id (default carousel)" },
        platform: { type: "string", enum: ["linkedin", "instagram", "x"] },
        size: { type: "string", enum: ["1080x1350", "1080x1080"] },
        style: { type: "string", enum: ["bold", "clean", "editorial"] },
        files,
      },
      required: ["request"],
      additionalProperties: false,
    },
  },
  {
    name: `${CREATE_CONNECTOR}.make_video`,
    connector: CREATE_CONNECTOR,
    effect: "write",
    description:
      "Make a short video (9:16, 16:9 or square, up to 90 s, captions) from a request and optional pictures or " +
      "documents. template: short-video (default), product-video (from screenshots) or slideshow (from photos).",
    inputSchema: {
      type: "object",
      properties: {
        request: { type: "string" },
        template: { type: "string" },
        size: { type: "string", enum: ["1080x1920", "1920x1080", "1080x1080"] },
        style: { type: "string", enum: ["bold", "clean", "editorial"] },
        captions: { type: "boolean" },
        narration: { type: "boolean", description: "A voice reads it (when the server has one)" },
        files,
      },
      required: ["request"],
      additionalProperties: false,
    },
  },
  {
    name: `${CREATE_CONNECTOR}.cut_clips`,
    connector: CREATE_CONNECTOR,
    effect: "write",
    description: "Cut the best moments of an uploaded recording into short clips with captions.",
    inputSchema: {
      type: "object",
      properties: {
        recording: { type: "string", description: "Id of an uploaded video" },
        request: { type: "string", description: "What to look for, how many clips, how long" },
        size: { type: "string", enum: ["1080x1920", "1080x1080", "original"] },
        captions: { type: "boolean" },
      },
      required: ["recording", "request"],
      additionalProperties: false,
    },
  },
  {
    name: `${CREATE_CONNECTOR}.add_captions`,
    connector: CREATE_CONNECTOR,
    effect: "write",
    description: "Add captions to an uploaded video.",
    inputSchema: {
      type: "object",
      properties: {
        video: { type: "string", description: "Id of an uploaded video" },
        style: { type: "string", enum: ["bold", "clean", "boxed"] },
      },
      required: ["video"],
      additionalProperties: false,
    },
  },
  {
    name: `${CREATE_CONNECTOR}.check`,
    connector: CREATE_CONNECTOR,
    effect: "read",
    description: "How a carousel or video you asked for is going, and its files when ready.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

const ID = /^[A-Za-z0-9-]{8,64}$/;
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export interface CreateToolOptions {
  mode: "saas" | "onprem";
  /** Whether Create runs on this install (createEnabled). */
  enabled: boolean;
  appUrl: string;
  env?: Record<string, string | undefined>;
  /** How long a make_* call waits for the result (ms). */
  waitMs?: number;
}

async function templatesFor(tx: Tx, tenantId: string): Promise<Template[]> {
  const ids = await tx
    .select({ id: packInstalls.packId })
    .from(packInstalls)
    .where(eq(packInstalls.tenantId, tenantId));
  return templatesForPacks(ids.map((r) => r.id));
}

async function resolveFiles(tx: Tx, tenantId: string, ids: unknown): Promise<CreationInput[]> {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.length > 20) throw new Error("files: up to 20 ids");
  const out: CreationInput[] = [];
  for (const [i, raw] of ids.entries()) {
    const ref = String(raw);
    if (!ID.test(ref)) throw new Error(`unknown file ${ref.slice(0, 40)}`);
    const id = `in${i + 1}`;
    const [a] = await tx
      .select()
      .from(createAssets)
      .where(and(eq(createAssets.tenantId, tenantId), eq(createAssets.id, ref)));
    if (a) {
      out.push({ id, source: "asset", ref, kind: a.kind as CreationInput["kind"], name: a.name });
      continue;
    }
    const [m] = await tx
      .select()
      .from(mediaItems)
      .where(and(eq(mediaItems.tenantId, tenantId), eq(mediaItems.id, ref)));
    if (m?.status === "ready") {
      out.push({ id, source: "media", ref, kind: m.kind === "video" ? "video" : "image", name: m.prompt.slice(0, 80) });
      continue;
    }
    const [d] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.tenantId, tenantId), eq(documents.id, ref)));
    if (d) {
      out.push({ id, source: "document", ref, kind: "text", name: d.filename });
      continue;
    }
    throw new Error(`unknown file ${ref}`);
  }
  return out;
}

export class CreateGateway implements McpGateway {
  private readonly db: Db;
  private readonly inner: McpGateway;
  private readonly o: CreateToolOptions;

  constructor(db: Db, inner: McpGateway, o: CreateToolOptions) {
    this.db = db;
    this.inner = inner;
    this.o = o;
  }

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== CREATE_CONNECTOR);
    return this.o.enabled ? [...CREATE_TOOLS, ...rest] : rest;
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    return this.inner.describeCall?.(ctx, name, args) ?? null;
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${CREATE_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    if (!this.o.enabled) return { content: "Making carousels and videos is not switched on here.", isError: true };
    try {
      const action = name.slice(CREATE_CONNECTOR.length + 1);
      if (action === "list_templates") return await this.list(ctx);
      if (action === "check") return await this.check(ctx, str(args.id, 64), 0);
      if (action === "make_carousel") return await this.make(ctx, "carousel", args);
      if (action === "make_video") return await this.make(ctx, "video", args);
      if (action === "cut_clips") return await this.make(ctx, "clips", args);
      if (action === "add_captions") return await this.make(ctx, "captions", args);
      return { content: `Unknown tool ${name}`, isError: true };
    } catch (e) {
      return { content: `Could not do that: ${(e as Error).message}`, isError: true };
    }
  }

  private async list(ctx: GatewayCallContext): Promise<GatewayResult> {
    const ts = await withTenant(this.db, ctx.tenantId, (tx) => templatesFor(tx, ctx.tenantId));
    return {
      content: JSON.stringify(
        ts.map((t) => ({ id: t.id, kind: t.kind, name: t.name, description: t.description, needs: t.needs })),
      ),
    };
  }

  private async make(
    ctx: GatewayCallContext,
    kind: Template["kind"],
    args: Record<string, unknown>,
  ): Promise<GatewayResult> {
    const id = randomUUID();
    const actor = ctx.actor || `bot:${ctx.botId}`;
    await withTenant(this.db, ctx.tenantId, async (tx) => {
      const ts = await templatesFor(tx, ctx.tenantId);
      const want = str(args.template, 60) || (kind === "video" ? "short-video" : kind);
      const t = ts.find((x) => x.id === want && x.kind === kind);
      if (!t) throw new Error(`no ${kind} template "${want}"; call create.list_templates`);
      const request = str(args.request, 4000) || (kind === "captions" ? "Add captions" : "");
      if (!request) throw new Error("say what it should be in request");
      const fileIds = kind === "clips" ? [args.recording] : kind === "captions" ? [args.video] : args.files;
      const inputs = await resolveFiles(tx, ctx.tenantId, fileIds);
      if (t.needs === "images" && !inputs.some((i) => i.kind === "image"))
        throw new Error(`${t.name} needs at least one picture in files`);
      if (t.needs === "video" && !inputs.some((i) => i.kind === "video" && i.source === "asset"))
        throw new Error(`${t.name} needs an uploaded video`);
      const perDay = createPerDay(this.o.mode, this.o.env ?? process.env);
      if (perDay) {
        const since = new Date();
        since.setUTCHours(0, 0, 0, 0);
        const [r] = await tx
          .select({ n: count() })
          .from(creationVersions)
          .where(
            and(
              eq(creationVersions.tenantId, ctx.tenantId),
              ne(creationVersions.status, "failed"),
              gte(creationVersions.createdAt, since),
            ),
          );
        if ((r?.n ?? 0) >= perDay) throw new Error(`the trial's ${perDay} drafts a day are used; try tomorrow`);
      }
      const size = str(args.size, 20);
      const options: Record<string, unknown> = {
        size: t.sizes.some((s) => s.id === size) ? size : t.defaults.size,
      };
      const style = str(args.style, 20);
      if (kind === "captions") options.style = ["bold", "clean", "boxed"].includes(style) ? style : "bold";
      else if (["bold", "clean", "editorial"].includes(style)) options.style = style;
      if (kind === "carousel") {
        const p = str(args.platform, 20);
        options.platform = ["linkedin", "instagram", "x"].includes(p) ? p : (t.defaults.platform ?? "linkedin");
      }
      if (kind === "video" || kind === "clips")
        options.captions = typeof args.captions === "boolean" ? args.captions : (t.defaults.captions ?? true);
      if (kind === "video")
        options.narration = typeof args.narration === "boolean" ? args.narration : (t.defaults.narration ?? false);
      if (kind === "captions") options.position = "bottom";
      await tx.insert(creations).values({
        id,
        tenantId: ctx.tenantId,
        template: t.id,
        kind: t.kind,
        title: request.slice(0, 80),
        inputs,
        options,
        origin: "bot",
        botId: ctx.botId,
        createdBy: actor,
      });
      await tx.insert(creationVersions).values({
        id: randomUUID(),
        tenantId: ctx.tenantId,
        creationId: id,
        n: 1,
        ask: request,
        status: "queued",
        stage: "Waiting for a free slot",
        createdBy: actor,
      });
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: actor,
        actorEmail: actor,
        action: "create.start",
        targetType: "creation",
        targetId: id,
        detail: { template: t.id, kind: t.kind, inputs: inputs.length, origin: "bot", run: ctx.runId },
      });
    });
    return this.check(ctx, id, this.o.waitMs ?? 120_000);
  }

  /** The creation's state; waits up to waitMs for it to finish. */
  private async check(ctx: GatewayCallContext, id: string, waitMs: number): Promise<GatewayResult> {
    if (!ID.test(id)) return { content: "Unknown id", isError: true };
    const end = Date.now() + waitMs;
    for (;;) {
      const r = await withTenant(this.db, ctx.tenantId, async (tx) => {
        const [c] = await tx
          .select()
          .from(creations)
          .where(and(eq(creations.tenantId, ctx.tenantId), eq(creations.id, id)));
        if (!c) return null;
        const vs = await tx
          .select()
          .from(creationVersions)
          .where(and(eq(creationVersions.tenantId, ctx.tenantId), eq(creationVersions.creationId, id)));
        const latest = vs.reduce<(typeof vs)[number] | undefined>((a, v) => (!a || v.n > a.n ? v : a), undefined);
        return { c, latest };
      });
      if (!r) return { content: "Unknown id", isError: true };
      const v = r.latest;
      const base = this.o.appUrl.replace(/\/+$/, "");
      const page = `${base}/ask/create?open=${id}`;
      if (v?.status === "ready")
        return {
          content: JSON.stringify({
            id,
            status: "ready",
            title: r.c.title,
            open: page,
            files: v.files.map((f) => ({
              name: f.name,
              kind: f.role,
              url: `${base}/api/create/${id}/files/${v.n}/${f.name}`,
            })),
            note: "Files open for people signed in to this workspace; it is also in the Library.",
          }),
        };
      if (v?.status === "failed")
        return { content: JSON.stringify({ id, status: "failed", error: v.error }), isError: true };
      if (Date.now() >= end)
        return {
          content: JSON.stringify({
            id,
            status: "being made",
            stage: v?.stage ?? null,
            open: page,
            note: "Check again later with create.check.",
          }),
        };
      await new Promise((res) => setTimeout(res, 2000));
    }
  }
}
