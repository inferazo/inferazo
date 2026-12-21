import { addContact, contactList } from "@/lib/server/contacts";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The workspace's contacts by name; ?q= keeps those where every word matches a field, ?tag= one tag. */
export const GET = handle(async (req) => {
  const q = new URL(req.url).searchParams;
  return json(await contactList(await requireTenant(req), { q: q.get("q") ?? "", tag: q.get("tag") ?? "" }));
});

/** A new contact: { name, kind?, email?, phone?, company?, tags?, notes? }. An address already listed is refused. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ contact: await addContact(ctx, await readJson(req)) }, 201);
});
