import { requireTenant } from "@/lib/server/context";
import { inbox, triageMailbox } from "@/lib/server/email";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { chosen, mailboxes } = await triageMailbox(ctx);
  if (!chosen)
    return json({ mailbox: null, messages: [], mailboxes: mailboxes.map((m) => ({ id: m.id, name: m.name })) });
  return json(await inbox(ctx));
});
