import { loadConfig, log, mediaKey } from "@inferazo/core";
import { logActivity, mediaItems, withTenant } from "@inferazo/db";
import {
  CATALOG,
  catalogModel,
  MediaProviderError,
  NOT_OFFERED,
  namesARealPerson,
  type Output,
  offeredFromServed,
  SIZES,
  type SizeName,
} from "@inferazo/media";
import { and, count, desc, eq, inArray, lt } from "drizzle-orm";
import { modelLabel } from "../privacy";
import type { TenantContext } from "./context";
import { assertRunsHere, getFeature, getFeatureSecrets, runsHere } from "./features";
import { HttpError } from "./http";
import {
  type Area,
  editingSupported,
  imageProvider,
  type MediaFeatureConfig,
  publicService,
  serviceFor,
} from "./media-services";
import { db, files } from "./services";
import { assertTrialActive, getSettings } from "./tenants";
import { labelForStored, startTrialMedia, trialInfo, trialMediaOn, usedToday } from "./trial-media";

/**
 * Images & video (S.media): pictures and short clips made on the office's own server, stored under
 * tenants/<tenant_id>/media/<id>/file. Generation runs after the request returns; the page polls.
 */
export const MAX_N = 4;
export const MAX_PROMPT = 2000;
export const MAX_RUNNING = 4;
export const MAX_EDIT_BYTES = 10 * 1024 * 1024;

export type GenKind = "image" | "edit" | "video";

export function publicItem(r: typeof mediaItems.$inferSelect) {
  return {
    id: r.id,
    kind: r.kind,
    prompt: r.prompt,
    model: r.model,
    modelName: catalogModel(r.model)?.name ?? modelLabel(r.model),
    /** Hosted-trial results made through OpenRouter carry the label naming the model. */
    label: labelForStored(r.kind === "video" ? "video" : "image", r.model),
    size: r.size,
    status: r.status,
    mime: r.mime,
    error: r.error,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    url: r.status === "ready" ? `/api/media/${r.id}/file` : null,
  };
}

async function offered(ctx: TenantContext, area: Exclude<Area, "speech">) {
  const s = await serviceFor(ctx, area);
  if (!s) return { configured: false as const, models: [], editing: false, kind: null, error: null };
  try {
    const served = await imageProvider(s).models();
    const kind = area === "images" ? "image" : "video";
    const models = offeredFromServed(kind, served).map((o) => ({
      id: o.id,
      served: o.served,
      label: o.model.label,
      name: o.model.name,
    }));
    return {
      configured: true as const,
      models,
      editing: area === "images" && editingSupported(s.cfg),
      kind: s.cfg.kind,
      error: null,
    };
  } catch (e) {
    return {
      configured: true as const,
      models: [],
      editing: false,
      kind: s.cfg.kind,
      error: (e as Error).message.slice(0, 200),
    };
  }
}

export function catalogView() {
  return {
    offered: CATALOG.filter((m) => m.kind !== "speech"),
    notOffered: NOT_OFFERED.filter((m) => m.kind !== "speech"),
  };
}

/** Work cut off by a restart stays "running"; after 3 h it is marked failed so it stops counting as busy. */
async function expireStale(tenantId: string) {
  const before = new Date(Date.now() - 3 * 3_600_000);
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(mediaItems)
      .set({ status: "failed", error: "Interrupted (the server restarted)" })
      .where(
        and(eq(mediaItems.tenantId, tenantId), eq(mediaItems.status, "running"), lt(mediaItems.createdAt, before)),
      ),
  );
}

export async function mediaOverview(ctx: TenantContext) {
  await expireStale(ctx.tenantId);
  const here = runsHere("media");
  const base = { runsHere: here, mode: loadConfig().mode, catalog: catalogView() };
  if (!here) {
    if (!trialMediaOn("media"))
      return { ...base, images: null, video: null, items: [], realPeople: false, trial: null };
    const items = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(mediaItems)
        .where(eq(mediaItems.tenantId, ctx.tenantId))
        .orderBy(desc(mediaItems.createdAt))
        .limit(60),
    );
    return {
      ...base,
      images: null,
      video: null,
      items: items.map(publicItem),
      realPeople: false,
      trial: { ...trialInfo(), used: await usedToday(ctx.tenantId) },
    };
  }
  const [images, video] = await Promise.all([offered(ctx, "images"), offered(ctx, "video")]);
  const { items, realPeople } = await withTenant(db(), ctx.tenantId, async (tx) => ({
    items: await tx
      .select()
      .from(mediaItems)
      .where(eq(mediaItems.tenantId, ctx.tenantId))
      .orderBy(desc(mediaItems.createdAt))
      .limit(60),
    realPeople: (await getFeature<MediaFeatureConfig>(tx, ctx.tenantId, "media")).config.realPeople === true,
  }));
  return { ...base, images, video, items: items.map(publicItem), realPeople, trial: null };
}

export interface GenerateInput {
  kind: GenKind;
  prompt: string;
  model: string;
  size: string;
  n?: number;
  sourceId?: string;
  upload?: File;
}

export async function startGeneration(ctx: TenantContext, b: GenerateInput) {
  await expireStale(ctx.tenantId);
  if (!runsHere("media") && trialMediaOn("media")) return startTrialMedia(ctx, b);
  assertRunsHere("media");
  if (!["image", "edit", "video"].includes(b.kind)) throw new HttpError(400, "kind must be image, edit or video");
  const prompt = String(b.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "Describe the picture");
  if (prompt.length > MAX_PROMPT) throw new HttpError(400, `Prompts up to ${MAX_PROMPT} characters`);
  if (!(b.size in SIZES)) throw new HttpError(400, "size must be 16:9, 1:1 or 9:16");
  const n = b.kind === "video" ? 1 : Math.floor(Number(b.n ?? 1));
  if (!(n >= 1 && n <= MAX_N)) throw new HttpError(400, `n must be 1 to ${MAX_N}`);
  const area: Exclude<Area, "speech"> = b.kind === "video" ? "video" : "images";
  const svc = await serviceFor(ctx, area);
  if (!svc) {
    throw new HttpError(
      409,
      area === "video" ? "No video service is set up yet" : "No picture service is set up yet",
      "not_configured",
    );
  }
  const cat = catalogModel(b.model);
  if (!cat || cat.kind !== (area === "video" ? "video" : "image"))
    throw new HttpError(400, "That model is not offered");
  const provider = imageProvider(svc);
  const served = offeredFromServed(
    cat.kind,
    await provider.models().catch((e) => {
      throw new HttpError(
        502,
        `The ${area === "video" ? "video" : "picture"} service did not answer: ${(e as Error).message}`,
        "provider_error",
      );
    }),
  ).find((o) => o.id === cat.id);
  if (!served)
    throw new HttpError(400, `${cat.name} is not installed on the ${area === "video" ? "video" : "picture"} service`);

  const { settings, realPeople, running } = await withTenant(db(), ctx.tenantId, async (tx) => ({
    settings: await getSettings(tx, ctx.tenantId),
    realPeople: (await getFeature<MediaFeatureConfig>(tx, ctx.tenantId, "media")).config.realPeople === true,
    running:
      (
        await tx
          .select({ n: count() })
          .from(mediaItems)
          .where(and(eq(mediaItems.tenantId, ctx.tenantId), eq(mediaItems.status, "running")))
      )[0]?.n ?? 0,
  }));
  assertTrialActive(settings);
  if (!realPeople && namesARealPerson(prompt)) {
    throw new HttpError(
      400,
      "Pictures of named real people are off for this workspace. An admin can switch them on in media settings.",
      "real_people_off",
    );
  }
  if (running + n > MAX_RUNNING) throw new HttpError(429, "Wait for the pictures already being made", "busy");

  let image: Output | undefined;
  if (b.kind === "edit") {
    if (!editingSupported(svc.cfg)) throw new HttpError(409, "This picture service does not do edits", "no_edits");
    image = await editSource(ctx, b);
  }

  const ids = Array.from({ length: n }, () => crypto.randomUUID());
  const kind = b.kind === "video" ? "video" : "image";
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(mediaItems).values(
      ids.map((id) => ({
        id,
        tenantId: ctx.tenantId,
        kind,
        prompt,
        model: cat.id,
        size: b.size,
        status: "running",
        createdBy: ctx.userId,
      })),
    );
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "media.generate",
      targetType: "media",
      targetId: ids[0],
      detail: { kind: b.kind, model: cat.id, n, size: b.size, service: svc.cfg.kind },
      model: cat.id,
      promptText: settings.logPromptText ? prompt : null,
    });
  });

  void provider
    .generate({
      kind: kind === "video" ? "video" : "image",
      model: served.served,
      prompt,
      size: b.size as SizeName,
      n,
      image,
    })
    .then(async (outs) => {
      for (const [i, id] of ids.entries()) {
        const o = outs[i];
        if (!o) {
          await finish(ctx.tenantId, id, { status: "failed", error: "The service returned fewer pictures than asked" });
          continue;
        }
        const key = mediaKey(ctx.tenantId, id);
        await files().put(ctx.tenantId, key, o.bytes);
        await finish(ctx.tenantId, id, { status: "ready", storageKey: key, mime: o.mime });
      }
    })
    .catch(async (e) => {
      const msg = e instanceof MediaProviderError ? e.message : "Generation failed";
      log.warn("media generation failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
      for (const id of ids)
        await finish(ctx.tenantId, id, { status: "failed", error: msg.slice(0, 300) }).catch(() => {});
    });

  return { ids };
}

async function finish(tenantId: string, id: string, set: Partial<typeof mediaItems.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(mediaItems)
      .set(set)
      .where(and(eq(mediaItems.tenantId, tenantId), eq(mediaItems.id, id))),
  );
}

async function editSource(ctx: TenantContext, b: GenerateInput): Promise<Output> {
  if (b.upload) {
    if (b.upload.size === 0) throw new HttpError(400, "The picture is empty");
    if (b.upload.size > MAX_EDIT_BYTES) throw new HttpError(413, "Pictures up to 10 MB");
    if (!/^image\/(png|jpeg|webp)$/.test(b.upload.type)) throw new HttpError(415, "Upload a PNG, JPEG or WebP picture");
    return { bytes: new Uint8Array(await b.upload.arrayBuffer()), mime: b.upload.type };
  }
  if (!b.sourceId) throw new HttpError(400, "Pick or upload the picture to edit");
  const src = await getItem(ctx, b.sourceId);
  if (src.kind !== "image" || src.status !== "ready" || !src.storageKey)
    throw new HttpError(400, "Pick a finished picture");
  return { bytes: new Uint8Array(await files().get(ctx.tenantId, src.storageKey)), mime: src.mime ?? "image/png" };
}

/** One of the caller's tenant's items; another tenant's id is a 404. */
export async function getItem(ctx: TenantContext, id: string) {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(mediaItems)
      .where(and(eq(mediaItems.tenantId, ctx.tenantId), eq(mediaItems.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

export async function itemsById(ctx: TenantContext, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(mediaItems)
      .where(and(eq(mediaItems.tenantId, ctx.tenantId), inArray(mediaItems.id, ids.slice(0, 50)))),
  );
  return rows.map(publicItem);
}

export async function deleteItem(ctx: TenantContext, id: string) {
  const r = await getItem(ctx, id);
  // The workspace's items: admins may delete any, a member only what they made.
  if (r.createdBy !== ctx.userId && ctx.role !== "owner" && ctx.role !== "admin")
    throw new HttpError(403, "You can delete only what you made; an admin can delete anything", "forbidden");
  if (r.storageKey) await files().delete(ctx.tenantId, r.storageKey);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(mediaItems).where(and(eq(mediaItems.tenantId, ctx.tenantId), eq(mediaItems.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "media.delete",
      targetType: "media",
      targetId: id,
    });
  });
}

export async function mediaSettings(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const f = await getFeature<MediaFeatureConfig>(tx, ctx.tenantId, "media");
    const secrets = f.hasSecrets ? ((await getFeatureSecrets(tx, ctx.tenantId, "media")) ?? {}) : {};
    const saas = loadConfig().mode === "saas";
    return {
      mode: loadConfig().mode,
      runsHere: runsHere("media"),
      /** saas: the operator's service, never editable by the tenant. */
      editable: !saas,
      images: saas ? null : publicService(f.config.images, !!secrets.images),
      video: saas ? null : publicService(f.config.video, !!secrets.video),
      realPeople: f.config.realPeople === true,
    };
  });
}
