import { listRuns, startRun } from "@/lib/server/appliance/report";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const pub = (r: Awaited<ReturnType<typeof listRuns>>[number]) => ({
  id: r.id,
  status: r.status,
  model: r.model,
  results: r.results,
  progress: (r.detail as { progress?: unknown }).progress ?? null,
  error: (r.detail as { error?: string }).error ?? null,
  createdAt: r.createdAt,
  finishedAt: r.finishedAt,
});

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ runs: (await listRuns(ctx.tenantId)).map(pub) });
});

/** Start the acceptance test; poll GET /api/report/runs/{id} for progress. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await startRun(ctx), 202);
});
