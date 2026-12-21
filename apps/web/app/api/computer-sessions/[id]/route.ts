import { sessionDetail } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json(await sessionDetail(await requireTenant(req), (await params).id)),
);
