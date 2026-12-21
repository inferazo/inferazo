import { readProjectFile, writeProjectFile } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** ?path=src/App.jsx */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = new URL(req.url).searchParams.get("path") ?? "";
  return json(await readProjectFile(ctx, (await params).id, p));
});

/** Save from the editor: {path, content}. */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ path?: string; content?: unknown }>(req);
  return json(await writeProjectFile(ctx, (await params).id, String(b.path ?? ""), b.content));
});
