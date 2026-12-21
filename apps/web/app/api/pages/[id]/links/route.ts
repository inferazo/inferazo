import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { makeLink } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A new share link. Body: {days?, password?}. The URL (with its token) is returned once. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ days?: number | null; password?: string | null }>(req);
  return json(await makeLink(ctx, (await params).id, b), 201);
});
