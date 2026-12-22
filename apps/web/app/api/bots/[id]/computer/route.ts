import { botComputer } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { giveBotItsComputer } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The bot's computer: Off / Waking up… / Running / Needs you, its newest session and a recent screenshot. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json(await botComputer(ctx, id));
});

/**
 * Give the bot its own computer now (admins). Until 21 Dec 2026 a bot's computer was made only when a computer task
 * started, and a bot without one is not offered the computer tool, so a new bot asked to use a browser could only read
 * pages. Made on request, not for every new bot: each computer is a connector and a home disk.
 */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  await giveBotItsComputer(ctx, id);
  return json(await botComputer(ctx, id));
});
