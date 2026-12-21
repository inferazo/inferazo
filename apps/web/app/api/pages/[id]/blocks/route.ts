import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { saveLivePage, setOwnerRuns } from "@/lib/server/live-pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** New blocks for a live page I made: {blocks, title?, note?}. A new version (lib/server/live-pages.ts). */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ blocks?: unknown; title?: string; note?: string }>(req);
  if (b.blocks === undefined) throw new HttpError(400, "Give the blocks");
  return json(await saveLivePage(ctx, { pageId: (await params).id, blocks: b.blocks, title: b.title, note: b.note }));
});

/** {runAsOwner: [block ids]}: which blocks people with a link run as me (the page's owner). */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ runAsOwner?: unknown }>(req);
  if (!Array.isArray(b.runAsOwner)) throw new HttpError(400, "Say which blocks run as you for people with a link");
  return json(await setOwnerRuns(ctx, (await params).id, b.runAsOwner));
});
