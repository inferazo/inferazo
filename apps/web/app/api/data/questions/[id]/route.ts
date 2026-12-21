import { requireTenant } from "@/lib/server/context";
import { removeQuestion, rerunQuestion } from "@/lib/server/data";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type P = { params: Promise<{ id: string }> };

/** Run a saved question now; its page gets a new version. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await rerunQuestion(ctx, (await params).id));
});

/** Remove a saved question and its schedule; ?page=1 removes its page too. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await removeQuestion(ctx, (await params).id, new URL(req.url).searchParams.get("page") === "1");
  return json({ ok: true });
});
