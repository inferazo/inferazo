import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { decideInvoice } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {decision: "approve" | "reject", confirmDuplicate?, reason?}. Approving adds it to the next import file. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ decision?: string; confirmDuplicate?: boolean; reason?: string }>(req);
  if (b.decision !== "approve" && b.decision !== "reject")
    throw new HttpError(400, "decision must be approve or reject");
  return json(
    await decideInvoice(ctx, (await params).id, b.decision, {
      confirmDuplicate: b.confirmDuplicate === true,
      reason: typeof b.reason === "string" ? b.reason : undefined,
    }),
  );
});
