import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { inbox } from "@/lib/server/mail-calendar";

export const dynamic = "force-dynamic";

/**
 * The mailboxes this person may read and one mailbox's threads (?box=<connector id>, default the first; ?q= searches
 * it), read through the gateway as them, with bots' drafts waiting for approval on the threads they answer.
 */
export const GET = handle(async (req) => {
  const q = new URL(req.url).searchParams;
  return json(await inbox(await requireTenant(req), { box: q.get("box"), q: q.get("q") }));
});
