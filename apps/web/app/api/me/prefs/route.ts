import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { myPrefs, savePrefs } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** My own preferences in this workspace: theme, density, default bot, notification choices. */
export const GET = handle(async (req) => json({ prefs: await myPrefs(await requireTenant(req)) }));

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ prefs: await savePrefs(ctx, await readJson<Record<string, unknown>>(req)) });
});
