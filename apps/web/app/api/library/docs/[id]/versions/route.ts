import { requireTenant } from "@/lib/server/context";
import { listVersions } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json({ versions: await listVersions(await requireTenant(req), (await params).id) }),
);
