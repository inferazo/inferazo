import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { readMessage } from "@/lib/server/mail-calendar";

export const dynamic = "force-dynamic";

/** One message of a mailbox this person may read, through the gateway as them. Nothing is stored. */
export const GET = handle(async (req, { params }: { params: Promise<{ box: string; id: string }> }) => {
  const { box, id } = await params;
  return json(await readMessage(await requireTenant(req), box, decodeURIComponent(id)));
});
