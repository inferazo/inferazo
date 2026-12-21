import { getComputerSettings, saveComputerSettings, settingsLimits } from "@/lib/server/computer-settings";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Settings → Bot's computer (both modes): allowed sites, internal sites (on-prem), downloads, Library limit. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ settings: await getComputerSettings(ctx.tenantId), limits: settingsLimits() });
});

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ settings: await saveComputerSettings(ctx, await readJson<Record<string, unknown>>(req)) });
});
