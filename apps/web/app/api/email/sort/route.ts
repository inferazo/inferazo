import { requireTenant } from "@/lib/server/context";
import { sortInbox } from "@/lib/server/email";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ ids?: unknown }>(req);
  if (!Array.isArray(b.ids) || b.ids.some((x) => typeof x !== "string")) throw new HttpError(400, "ids must be a list");
  return json(await sortInbox(ctx, b.ids as string[]));
});
