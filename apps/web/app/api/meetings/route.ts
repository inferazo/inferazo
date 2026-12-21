import { connectors, withTenant } from "@inferazo/db";
import { and, eq, inArray } from "drizzle-orm";
import { requireTenant } from "@/lib/server/context";
import { runsHere } from "@/lib/server/features";
import { handle, json, readJson } from "@/lib/server/http";
import { BOT_NAME, listMeetings, meetingSettings, startMeeting } from "@/lib/server/meetings";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The meeting bot's state for this person: whether it is on here, their meetings (admins: all), calendar choices. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = ctx.role === "owner" || ctx.role === "admin";
  const here = runsHere("meetings");
  const settings = here ? await meetingSettings(ctx) : {};
  const calendars = admin
    ? await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select({ id: connectors.id, name: connectors.name, kind: connectors.kind })
          .from(connectors)
          .where(
            and(
              eq(connectors.tenantId, ctx.tenantId),
              inArray(connectors.kind, ["google_calendar", "outlook_calendar"]),
            ),
          ),
      )
    : [];
  return json({
    runsHere: here,
    admin,
    botName: BOT_NAME,
    settings: {
      enabled: settings.enabled === true,
      calendarConnectorId: settings.calendarConnectorId ?? null,
      maxMinutes: settings.maxMinutes ?? 120,
      teamsGraph: settings.teamsGraph
        ? { directoryId: settings.teamsGraph.directoryId, clientId: settings.teamsGraph.clientId }
        : null,
      zoomSdk: settings.zoomSdk
        ? {
            sdkKey: settings.zoomSdk.sdkKey,
            sdkVersion: settings.zoomSdk.sdkVersion,
            termsAcceptedAt: settings.zoomSdk.termsAcceptedAt,
            termsAcceptedBy: settings.zoomSdk.termsAcceptedBy,
          }
        : null,
    },
    calendars,
    meetings: here ? await listMeetings(ctx) : [],
  });
});

/** Send the bot to a meeting now: { url, title?, consent: true }. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await startMeeting(ctx, await readJson(req)), 202);
});
