import { offeredFromServed } from "@inferazo/media";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { assertRunsHere } from "@/lib/server/features";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { imageProvider, serviceFor } from "@/lib/server/media-services";

export const dynamic = "force-dynamic";

/** Check the saved service for {area: "images" | "video"}: does it answer, and which offered models does it have. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  assertRunsHere("media");
  const { area } = await readJson<{ area?: string }>(req);
  if (area !== "images" && area !== "video") throw new HttpError(400, "area must be images or video");
  const s = await serviceFor(ctx, area);
  if (!s) throw new HttpError(409, "Save a service address first", "not_configured");
  const t0 = Date.now();
  try {
    const served = await imageProvider(s).models();
    const offered = offeredFromServed(area === "video" ? "video" : "image", served);
    return json({
      ok: true,
      ms: Date.now() - t0,
      offered: offered.map((o) => ({ id: o.id, name: o.model.name, served: o.served })),
      notOffered: served.filter((x) => !offered.some((o) => o.served === x)),
    });
  } catch (e) {
    return json({ ok: false, ms: Date.now() - t0, error: (e as Error).message.slice(0, 300) });
  }
});
