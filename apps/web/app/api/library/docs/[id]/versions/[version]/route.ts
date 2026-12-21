import { requireTenant } from "@/lib/server/context";
import { getVersion, restoreVersion } from "@/lib/server/docs";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; version: string }> };

const num = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, "No such version");
  return n;
};

export const GET = handle(async (req, { params }: P) => {
  const p = await params;
  return json(await getVersion(await requireTenant(req), p.id, num(p.version)));
});

/** Restore this version (saved as a new version; nothing is lost). */
export const POST = handle(async (req, { params }: P) => {
  const p = await params;
  return json({ doc: await restoreVersion(await requireTenant(req), p.id, num(p.version)) });
});
