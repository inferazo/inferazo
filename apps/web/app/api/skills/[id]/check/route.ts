import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { checkNow } from "@/lib/server/playbook-checks";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Check now: run the playbook's read-only check in a throwaway desktop. Answers the result. Admins only. */
export const POST = handle(async (req, { params }: P) =>
  json(await checkNow(await requireTenant(req), (await params).id)),
);
