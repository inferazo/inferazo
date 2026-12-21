import { terminalLink } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** An admin who has taken over opens the desktop's terminal (a 10-minute WebSocket link through the desk proxy). */
export const POST = handle(async (req, { params }: P) =>
  json(await terminalLink(await requireTenant(req), (await params).id)),
);
