import { computerDetail, removeComputer } from "@/lib/server/computers";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json(await computerDetail(await requireTenant(req), (await params).id)),
);

export const DELETE = handle(async (req, { params }: P) => {
  await removeComputer(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
