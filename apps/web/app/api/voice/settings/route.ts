import { loadConfig } from "@inferazo/core";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { parseService, type ServiceInput, saveServices } from "@/lib/server/media-services";
import { voiceSettings } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await voiceSettings(await requireTenant(req, ADMIN_ROLES))));

/** {speech: {kind: "openai-speech", url, apiKey?, cloning?} | null} */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ speech?: ServiceInput | null }>(req);
  if (b.speech === undefined) throw new HttpError(400, "Nothing to change");
  if (loadConfig().mode === "saas") {
    throw new HttpError(
      400,
      "app.inferazo.com uses its own speech service; workspaces don't set addresses",
      "saas_fixed",
    );
  }
  const speech = parseService("speech", b.speech);
  await saveServices(ctx, "voice", { speech });
  await audit(ctx, "admin.voice_settings", "feature", "voice", {
    speech: speech.cfg ? speech.cfg.kind : "removed",
    cloning: speech.cfg?.cloning ?? false,
  });
  return json(await voiceSettings(ctx));
});
