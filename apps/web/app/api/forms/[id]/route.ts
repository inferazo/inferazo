import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { cancelForm, fillForm } from "@/lib/server/forms";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Fill a secure form ({action: "fill", values: {key: "..."}}) or say no ({action: "cancel"}). The values go to the
 * bot's next step (or are typed into a computer's sign-in page) and are never returned, logged or kept in a message.
 */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const b = await readJson<{ action?: string; values?: unknown }>(req);
  if (b.action === "fill") return json(await fillForm(ctx, id, b.values));
  if (b.action === "cancel") return json(await cancelForm(ctx, id));
  throw new HttpError(400, "action must be fill or cancel");
});
