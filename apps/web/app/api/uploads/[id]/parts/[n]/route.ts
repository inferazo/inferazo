import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { PART_BYTES, putPart } from "@/lib/server/uploads";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
type P = { params: Promise<{ id: string; n: string }> };

/** One part, as the raw request body (application/octet-stream). Sending a part again replaces it. */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, n } = await params;
  if (!/^\d{1,6}$/.test(n)) throw new HttpError(400, "No such part");
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > PART_BYTES) throw new HttpError(413, "A part is at most 8 MB");
  const data = new Uint8Array(await req.arrayBuffer());
  return json({ upload: await putPart(ctx, id, Number(n), data) });
});
