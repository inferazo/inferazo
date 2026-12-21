import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import {
  connectorTools,
  deleteConnector,
  getConnectorRow,
  listBots,
  listScopes,
  publicConnector,
  spaceChoices,
  updateConnector,
} from "@/lib/server/gateway";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await getConnectorRow(ctx, (await params).id);
  let tools: { name: string; description: string; access: string; cap?: string }[] = [];
  let toolsError: string | null = null;
  try {
    tools = (await connectorTools(r)).map((t) => ({
      name: t.name,
      description: t.description,
      access: t.access,
      cap: t.cap,
    }));
  } catch (e) {
    toolsError = (e as Error).message;
  }
  return json({
    connector: publicConnector(r),
    tools,
    toolsError,
    scopes: await listScopes(ctx, r.id),
    bots: (await listBots(ctx)).filter((b) => !b.revokedAt).map((b) => ({ id: b.id, name: b.name })),
    spaces: await spaceChoices(ctx),
  });
});

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await updateConnector(ctx, (await params).id, await readJson(req));
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await deleteConnector(ctx, (await params).id);
  return json({ ok: true });
});
