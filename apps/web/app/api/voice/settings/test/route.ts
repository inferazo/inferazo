import { offeredFromServed } from "@inferazo/media";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { assertRunsHere } from "@/lib/server/features";
import { HttpError, handle, json } from "@/lib/server/http";
import { serviceFor, speechProvider } from "@/lib/server/media-services";

export const dynamic = "force-dynamic";

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  assertRunsHere("voice");
  const s = await serviceFor(ctx, "speech");
  if (!s) throw new HttpError(409, "Save a service address first", "not_configured");
  const t0 = Date.now();
  try {
    const p = speechProvider(s);
    const [served, voices] = await Promise.all([p.models(), p.voices()]);
    const offered = offeredFromServed("speech", served);
    return json({
      ok: true,
      ms: Date.now() - t0,
      offered: offered.map((o) => ({ id: o.id, name: o.model.name, served: o.served })),
      notOffered: served.filter((x) => !offered.some((o) => o.served === x)),
      voices: voices.length,
    });
  } catch (e) {
    return json({ ok: false, ms: Date.now() - t0, error: (e as Error).message.slice(0, 300) });
  }
});
