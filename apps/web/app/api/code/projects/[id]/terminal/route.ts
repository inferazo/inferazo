import { runCommand, terminalLog } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** The preview's log, the dependency install log and commands people ran. */
export const GET = handle(async (req, { params }: P) =>
  json(await terminalLog(await requireTenant(req), (await params).id)),
);

/** Run one command in the sandbox: {command}. Installs only; Inferazo Cloud shows the log only. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ command?: string }>(req);
  return json(await runCommand(ctx, (await params).id, b.command));
});
