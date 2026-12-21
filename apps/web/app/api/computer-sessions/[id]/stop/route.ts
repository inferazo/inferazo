import { stopSession } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) =>
  json(await stopSession(await requireTenant(req), (await params).id)),
);
