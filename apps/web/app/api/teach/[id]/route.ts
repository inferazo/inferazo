import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { saveNarration, teachDetail } from "@/lib/server/skills";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The recorded steps so far (new ones are read from the computer on each call), the narration and the draft. */
export const GET = handle(async (req, { params }: P) =>
  json(await teachDetail(await requireTenant(req), (await params).id)),
);

/** {narration}: the person's typed explanation, saved as they write. Admins only. */
export const PATCH = handle(async (req, { params }: P) => {
  const b = await readJson<{ narration?: unknown }>(req);
  return json(await saveNarration(await requireTenant(req), (await params).id, b.narration));
});
