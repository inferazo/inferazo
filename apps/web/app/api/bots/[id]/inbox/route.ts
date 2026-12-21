import { botInbox } from "@/lib/server/botmail";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The bot's own inbox (its address, sending state and conversations), for the bot details panel. */
export const GET = handle(async (req, { params }: P) =>
  json(await botInbox(await requireTenant(req), (await params).id)),
);
