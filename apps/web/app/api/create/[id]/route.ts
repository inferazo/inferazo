import { requireTenant } from "@/lib/server/context";
import { deleteCreation, getCreation } from "@/lib/server/create/service";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json(await getCreation(await requireTenant(req), (await params).id)),
);
export const DELETE = handle(async (req, { params }: P) =>
  json(await deleteCreation(await requireTenant(req), (await params).id)),
);
