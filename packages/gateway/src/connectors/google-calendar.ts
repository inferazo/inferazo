import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import { asList, CALENDAR_TOOLS, checkAddresses, clampLimit, json, requireString, timeRange } from "./tools";

/** Google Calendar (primary calendar of the signed-in account), own Google app keys. */
interface GEvent {
  id: string;
  summary?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  location?: string;
  organizer?: { email?: string };
  htmlLink?: string;
  hangoutLink?: string;
  description?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
}

function iso(v: unknown, key: string): string {
  const d = new Date(String(v ?? ""));
  if (!v || Number.isNaN(d.getTime())) throw new Error(`${key} must be an ISO 8601 time`);
  return d.toISOString();
}

class GoogleCalendar implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}
  private api<T = any>(method: string, p: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.d.endpoints.googleApi}/calendar/v3${p}`, body, {
      fetchFn: this.d.fetchFn,
    });
  }
  async listTools() {
    return CALENDAR_TOOLS;
  }
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_events": {
        const { from, to } = timeRange(args);
        const q = new URLSearchParams({
          timeMin: from,
          timeMax: to,
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: String(clampLimit(args.limit, 20)),
        });
        const r = await this.api<{ items?: GEvent[] }>("GET", `/calendars/primary/events?${q}`);
        return json(
          (r.items ?? []).map((e) => ({
            id: e.id,
            subject: e.summary ?? "",
            start: e.start?.dateTime ?? e.start?.date ?? "",
            end: e.end?.dateTime ?? e.end?.date ?? "",
            location: e.location ?? "",
            organizer: e.organizer?.email ?? "",
            // The video meeting's address (Meet, or a Teams/Zoom/Jitsi link in the event), for the meeting bot.
            joinUrl:
              e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ??
              e.hangoutLink ??
              /https:\/\/[^\s"<>]*(?:teams\.microsoft\.com|teams\.live\.com|zoom\.us|zoom\.com|meet\.jit\.si)[^\s"<>]*/.exec(
                `${e.location ?? ""} ${e.description ?? ""}`,
              )?.[0] ??
              "",
            notes: /inferazo notes/i.test(`${e.summary ?? ""} ${e.description ?? ""}`),
          })),
        );
      }
      case "free_busy": {
        const from = iso(args.from, "from");
        const to = iso(args.to, "to");
        const emails = checkAddresses(asList(args.emails));
        const items = (emails.length ? emails : ["primary"]).map((id) => ({ id }));
        const r = await this.api<{ calendars?: Record<string, { busy?: { start: string; end: string }[] }> }>(
          "POST",
          "/freeBusy",
          { timeMin: from, timeMax: to, items },
        );
        return json(
          Object.entries(r.calendars ?? {}).map(([calendar, v]) => ({
            calendar,
            busy: (v.busy ?? []).map((b) => ({ start: b.start, end: b.end })),
          })),
        );
      }
      case "create_event": {
        const subject = requireString(args, "subject");
        const start = iso(args.start, "start");
        const end = iso(args.end, "end");
        if (end <= start) throw new Error("end must be after start");
        const attendees = checkAddresses(asList(args.attendees));
        const e = await this.api<GEvent>("POST", "/calendars/primary/events?sendUpdates=all", {
          summary: subject,
          start: { dateTime: start },
          end: { dateTime: end },
          ...(attendees.length ? { attendees: attendees.map((email) => ({ email })) } : {}),
          ...(typeof args.location === "string" ? { location: args.location } : {}),
          ...(typeof args.body === "string" ? { description: args.body } : {}),
        });
        return json({ id: e.id, link: e.htmlLink });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const googleCalendarConnector: BuiltinFactory = (d) => new GoogleCalendar(d);
export { iso as isoTime };
