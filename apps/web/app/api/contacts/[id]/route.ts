import { changeContact, contactDetail, removeContact } from "@/lib/server/contacts";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** One contact and its timeline: tasks, bots' mail, your meetings and your chats tied to its address. */
export const GET = handle(async (req, { params }: P) =>
  json(await contactDetail(await requireTenant(req), (await params).id)),
);

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ contact: await changeContact(ctx, (await params).id, await readJson(req)) });
});

export const DELETE = handle(async (req, { params }: P) => {
  await removeContact(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
