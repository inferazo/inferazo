import { discardFiles } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Remove a finished session's desktop and the downloads nobody saved, before its hold runs out (admins). */
export const POST = handle(async (req, { params }: P) =>
  json(await discardFiles(await requireTenant(req), (await params).id)),
);
