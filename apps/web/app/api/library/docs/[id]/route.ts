import { requireTenant } from "@/lib/server/context";
import { deleteDoc, getDoc, saveDoc } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The doc, its comments and its pending suggestions. */
export const GET = handle(async (req, { params }: P) =>
  json(await getDoc(await requireTenant(req), (await params).id)),
);

/** Save: { title?, body?, baseVersion } (409 when someone saved since baseVersion). */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ doc: await saveDoc(ctx, (await params).id, await req.json()) });
});

export const DELETE = handle(async (req, { params }: P) => {
  await deleteDoc(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
