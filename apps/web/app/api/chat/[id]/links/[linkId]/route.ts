import { removeLink, updateLink } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; linkId: string }> };

/** A GitHub repository's settings: which events start the bot, and whether its replies wait for a person. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, linkId } = await params;
  return json({ link: await updateLink(ctx, id, linkId, await readJson(req)) });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, linkId } = await params;
  await removeLink(ctx, id, linkId);
  return json({ ok: true });
});
