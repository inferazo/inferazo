import { loadConfig } from "@inferazo/core";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { mediaSettings } from "@/lib/server/media";
import { type Area, parseService, type ServiceInput, saveServices } from "@/lib/server/media-services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await mediaSettings(await requireTenant(req, ADMIN_ROLES))));

/** {images?: {kind, url, apiKey?, workflows?} | null, video?: ... | null, realPeople?: boolean} */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ images?: ServiceInput | null; video?: ServiceInput | null; realPeople?: unknown }>(req);
  const saas = loadConfig().mode === "saas";
  const areas: Partial<Record<Area, ReturnType<typeof parseService>>> = {};
  for (const a of ["images", "video"] as const) {
    if (b[a] === undefined) continue;
    if (saas)
      throw new HttpError(
        400,
        "app.inferazo.com uses its own media service; workspaces don't set addresses",
        "saas_fixed",
      );
    areas[a] = parseService(a, b[a] ?? null);
  }
  const extra: Record<string, unknown> = {};
  if (b.realPeople !== undefined) {
    if (typeof b.realPeople !== "boolean") throw new HttpError(400, "realPeople must be true or false");
    extra.realPeople = b.realPeople;
  }
  if (!Object.keys(areas).length && !Object.keys(extra).length) throw new HttpError(400, "Nothing to change");
  await saveServices(ctx, "media", areas, extra);
  await audit(ctx, "admin.media_settings", "feature", "media", {
    images: areas.images ? (areas.images.cfg ? areas.images.cfg.kind : "removed") : undefined,
    video: areas.video ? (areas.video.cfg ? areas.video.cfg.kind : "removed") : undefined,
    realPeople: extra.realPeople,
  });
  return json(await mediaSettings(ctx));
});
