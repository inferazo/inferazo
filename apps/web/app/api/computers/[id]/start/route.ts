import { startComputer } from "@/lib/server/computers";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) =>
  json(await startComputer(await requireTenant(req), (await params).id)),
);
