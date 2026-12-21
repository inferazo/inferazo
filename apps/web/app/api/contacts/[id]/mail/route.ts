import { contactMail } from "@/lib/server/contacts";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Mail with this contact's address in the mailboxes you may read, looked up now through the gateway as you. */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) =>
  json(await contactMail(await requireTenant(req), (await params).id)),
);
