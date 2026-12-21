import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { calendarWeek } from "@/lib/server/mail-calendar";

export const dynamic = "force-dynamic";

/**
 * Seven days from ?from= (an ISO time; default this week's Monday, UTC) of every calendar this person may read, with
 * Inferazo notes marks, events bots made or wait to make, and bots' scheduled routines.
 */
export const GET = handle(async (req) =>
  json(await calendarWeek(await requireTenant(req), new URL(req.url).searchParams.get("from"))),
);
