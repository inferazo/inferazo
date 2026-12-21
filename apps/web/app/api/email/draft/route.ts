import { requireTenant } from "@/lib/server/context";
import { draftReply } from "@/lib/server/email";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ id?: unknown }>(req);
  if (typeof b.id !== "string" || !b.id) throw new HttpError(400, "id is required");
  return json(await draftReply(ctx, b.id));
});
