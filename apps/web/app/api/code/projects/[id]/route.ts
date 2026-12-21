import { deleteProject, getProject, renameProject } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json(await getProject(await requireTenant(req), (await params).id)),
);

/** {name} or {dev: {command, port, stripBase}} (the preview's dev server). */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await renameProject(ctx, (await params).id, await readJson<Record<string, unknown>>(req)));
});

/** Deletes the project's files, its sandbox, its token and every row. */
export const DELETE = handle(async (req, { params }: P) => {
  await deleteProject(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
