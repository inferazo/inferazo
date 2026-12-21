import { workspaceInfo } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** What the Code workspace page needs to start: on/off, mode, model, the trial notice, templates, sign-in options. */
export const GET = handle(async (req) => json(await workspaceInfo(await requireTenant(req))));
