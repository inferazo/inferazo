import { saveAllowList } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** On an install: the sites agent computers may open besides the demo sites (admins). Fixed on Inferazo Cloud. */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ allow?: unknown }>(req);
  return json(await saveAllowList(ctx, b.allow));
});
