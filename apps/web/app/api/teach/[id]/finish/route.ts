import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { finishTeach } from "@/lib/server/skills";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {narration?, title?}: stop recording, remove the desktop and write the draft skill for review. Admins only. */
export const POST = handle(async (req, { params }: P) => {
  const b = await readJson<{ narration?: unknown; title?: unknown }>(req).catch(() => ({}));
  return json(await finishTeach(await requireTenant(req), (await params).id, b));
});
