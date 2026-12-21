import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { liveOptions } from "@/lib/server/live-pages";

export const dynamic = "force-dynamic";

/** What a live block can be bound to, for me: Data sources and saved questions, routines, bots, read connector tools. */
export const GET = handle(async (req) => json(await liveOptions(await requireTenant(req))));
