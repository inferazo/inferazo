import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { isoTime } from "./google-calendar";
import { apiCall } from "./oauth";
import { graphBase } from "./outlook-mail";
import { asList, CALENDAR_TOOLS, checkAddresses, clampLimit, json, requireString, timeRange } from "./tools";

/** Microsoft 365 calendar through Microsoft Graph. Times are sent and read in UTC. */
interface GraphEvent {
  id: string;
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  location?: { displayName?: string };
  organizer?: { emailAddress?: { address?: string } };
  webLink?: string;
  onlineMeeting?: { joinUrl?: string } | null;
  bodyPreview?: string;
  categories?: string[];
}

const utc = (iso: string) => iso.replace(/Z$/, "").replace(/\.\d+$/, "");

class OutlookCalendar implements ConnectorInstance {
  private readonly base: string;
  constructor(private readonly d: BuiltinDeps) {
    this.base = graphBase(d.config);
  }
  private api<T = any>(method: string, p: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.d.endpoints.msGraph}${this.base}${p}`, body, {
      fetchFn: this.d.fetchFn,
      headers: { Prefer: 'outlook.timezone="UTC"' },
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
          startDateTime: from,
          endDateTime: to,
          $top: String(clampLimit(args.limit, 20)),
          $orderby: "start/dateTime",
          $select: "id,subject,start,end,location,organizer,onlineMeeting,bodyPreview,categories",
        });
        const r = await this.api<{ value?: GraphEvent[] }>("GET", `/calendarView?${q}`);
        return json(
          (r.value ?? []).map((e) => ({
            id: e.id,
            subject: e.subject ?? "",
            start: e.start?.dateTime ?? "",
            end: e.end?.dateTime ?? "",
            location: e.location?.displayName ?? "",
            organizer: e.organizer?.emailAddress?.address ?? "",
            // The online meeting's address, for the meeting bot; notes = marked "Inferazo notes" (subject, category or body).
            joinUrl:
              e.onlineMeeting?.joinUrl ??
              /https:\/\/[^\s"<>]*(?:teams\.microsoft\.com|teams\.live\.com|zoom\.us|zoom\.com|meet\.jit\.si)[^\s"<>]*/.exec(
                `${e.location?.displayName ?? ""} ${e.bodyPreview ?? ""}`,
              )?.[0] ??
              "",
            notes: /inferazo notes/i.test(
              `${e.subject ?? ""} ${(e.categories ?? []).join(" ")} ${e.bodyPreview ?? ""}`,
            ),
          })),
        );
      }
      case "free_busy": {
        const from = isoTime(args.from, "from");
        const to = isoTime(args.to, "to");
        let schedules = checkAddresses(asList(args.emails));
        if (!schedules.length) {
          const mb = typeof this.d.config.mailbox === "string" ? this.d.config.mailbox.trim() : "";
          if (mb) schedules = [mb];
          else {
            const me = await this.api<{ mail?: string; userPrincipalName?: string }>(
              "GET",
              "?$select=mail,userPrincipalName",
            );
            schedules = [me.mail ?? me.userPrincipalName ?? ""].filter(Boolean);
          }
        }
        const r = await this.api<{
          value?: {
            scheduleId: string;
            scheduleItems?: { start: { dateTime: string }; end: { dateTime: string } }[];
          }[];
        }>("POST", "/calendar/getSchedule", {
          schedules,
          startTime: { dateTime: utc(from), timeZone: "UTC" },
          endTime: { dateTime: utc(to), timeZone: "UTC" },
          availabilityViewInterval: 30,
        });
        return json(
          (r.value ?? []).map((s) => ({
            calendar: s.scheduleId,
            busy: (s.scheduleItems ?? []).map((i) => ({ start: i.start.dateTime, end: i.end.dateTime })),
          })),
        );
      }
      case "create_event": {
        const subject = requireString(args, "subject");
        const start = isoTime(args.start, "start");
        const end = isoTime(args.end, "end");
        if (end <= start) throw new Error("end must be after start");
        const attendees = checkAddresses(asList(args.attendees));
        const e = await this.api<GraphEvent>("POST", "/events", {
          subject,
          start: { dateTime: utc(start), timeZone: "UTC" },
          end: { dateTime: utc(end), timeZone: "UTC" },
          attendees: attendees.map((address) => ({ emailAddress: { address }, type: "required" })),
          ...(typeof args.location === "string" ? { location: { displayName: args.location } } : {}),
          ...(typeof args.body === "string" ? { body: { contentType: "Text", content: args.body } } : {}),
        });
        return json({ id: e.id, link: e.webLink });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const outlookCalendarConnector: BuiltinFactory = (d) => new OutlookCalendar(d);
