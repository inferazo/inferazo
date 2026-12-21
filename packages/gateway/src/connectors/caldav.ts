import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import {
  type ContentLine,
  component,
  contentLines,
  DavClient,
  escapeText,
  hasType,
  icalTime,
  newName,
  propText,
  serialise,
  toIcalUtc,
  unescapeText,
  xmlEscape,
} from "./dav";
import { isoTime } from "./google-calendar";
import { asList, CALENDAR_TOOLS, checkAddresses, clampLimit, clip, json, requireString, timeRange } from "./tools";

/**
 * Any standards CalDAV calendar (RFC 4791): Nextcloud, Fastmail, iCloud, Radicale, Baïkal, SOGo… with a user name and
 * an app password. Reads events in a time range (calendar-query REPORT), works out free/busy from them, and, with
 * "Allow changes" on, creates, changes and deletes events (PUT/DELETE with ETags, so another person's change in the
 * meantime is never overwritten). Recurring events are listed once, as stored (no expansion), marked recurring.
 */
const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const read = (n: string) => CALENDAR_TOOLS.find((t) => t.name === n)!;

export const CALDAV_TOOLS: ToolDef[] = [
  read("list_events"),
  {
    ...read("free_busy"),
    description: "Busy periods in this calendar between two times (other people's calendars are not read).",
    inputSchema: obj({ from: str("ISO 8601 start"), to: str("ISO 8601 end") }, ["from", "to"]),
  },
  {
    name: "create_event",
    access: "write",
    cap: "create_event",
    description: "Create an event in this calendar. Attendees listed may get an invitation from the calendar server.",
    inputSchema: obj(
      {
        subject: str("Title"),
        start: str("ISO 8601 start"),
        end: str("ISO 8601 end"),
        attendees: { type: "array", items: { type: "string" }, maxItems: 50 },
        location: str("Where"),
        body: str("Description"),
      },
      ["subject", "start", "end"],
    ),
  },
  {
    name: "update_event",
    access: "write",
    description: "Change an event's title, times, place or description (only the fields given).",
    inputSchema: obj(
      {
        id: str("Event id from list_events"),
        subject: str("New title"),
        start: str("New ISO 8601 start"),
        end: str("New ISO 8601 end"),
        location: str("New place"),
        body: str("New description"),
      },
      ["id"],
    ),
  },
  {
    name: "delete_event",
    access: "write",
    description: "Delete an event from this calendar.",
    inputSchema: obj({ id: str("Event id from list_events") }, ["id"]),
  },
];

export interface EventView {
  id: string;
  uid: string;
  subject: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  recurring?: boolean;
  free?: boolean;
}

/** One VEVENT from a calendar object resource, as the bot sees it. */
export function eventView(id: string, ics: string): EventView | null {
  const ev = component(contentLines(ics), "VEVENT");
  if (!ev) return null;
  const get = (n: string): ContentLine | undefined => ev.find((l) => l.name === n);
  const start = icalTime(get("DTSTART"));
  let end = icalTime(get("DTEND"));
  if (!end && start) {
    const dur = get("DURATION")?.value;
    const m = dur && /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(dur);
    if (m && !start.allDay) {
      const s = (+(m[1] ?? 0) * 7 + +(m[2] ?? 0)) * 86_400 + +(m[3] ?? 0) * 3600 + +(m[4] ?? 0) * 60 + +(m[5] ?? 0);
      end = { value: new Date(Date.parse(start.value) + s * 1000).toISOString(), allDay: false };
    } else end = start;
  }
  return {
    id,
    uid: get("UID")?.value ?? "",
    subject: unescapeText(get("SUMMARY")?.value ?? ""),
    start: start?.value ?? "",
    end: end?.value ?? "",
    allDay: start?.allDay ?? false,
    location: unescapeText(get("LOCATION")?.value ?? ""),
    description: clip(unescapeText(get("DESCRIPTION")?.value ?? ""), 2000),
    ...(get("RRULE") ? { recurring: true } : {}),
    ...(get("TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? { free: true } : {}),
  };
}

const STAMP = () => toIcalUtc(new Date().toISOString());

class CalDav implements ConnectorInstance {
  private readonly dav: DavClient;
  private cal: URL | null = null;

  constructor(d: BuiltinDeps) {
    this.dav = new DavClient(d);
  }

  private async calendar(): Promise<URL> {
    this.cal ??= await this.dav.discover("calendar", "c:calendar-home-set", (r) => {
      const set = r.props.get("supported-calendar-component-set");
      const comps = set?.children.filter((c) => c.name === "comp") ?? [];
      return !comps.length || comps.some((c) => /^VEVENT$/i.test(c.attrs.name ?? ""));
    });
    return this.cal;
  }

  /** An event id (its href) as a URL inside this calendar. */
  private async item(id: string): Promise<URL> {
    const cal = await this.calendar();
    const u = this.dav.resolve(id);
    if (!u.pathname.startsWith(cal.pathname) || u.pathname === cal.pathname || u.pathname.includes("/../"))
      throw new Error("That event id is not in this calendar");
    return u;
  }

  private idOf(u: URL): string {
    return u.pathname;
  }

  async listTools() {
    return CALDAV_TOOLS;
  }

  private async events(from: string, to: string): Promise<EventView[]> {
    const cal = await this.calendar();
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${xmlEscape(toIcalUtc(from))}" end="${xmlEscape(toIcalUtc(to))}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const out: EventView[] = [];
    for (const r of await this.dav.report(cal, body)) {
      const ics = propText(r, "calendar-data");
      if (!ics) continue;
      const v = eventView(this.idOf(this.dav.resolve(r.href)), ics);
      if (v) out.push(v);
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  private async fetchItem(u: URL): Promise<{ ics: string; etag: string }> {
    const r = await this.dav.request("GET", u, { headers: { accept: "text/calendar" } });
    return { ics: r.text, etag: r.etag };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_events": {
        const { from, to } = timeRange(args);
        return json((await this.events(from, to)).slice(0, clampLimit(args.limit, 20)));
      }
      case "free_busy": {
        const from = isoTime(args.from, "from");
        const to = isoTime(args.to, "to");
        if (to <= from) throw new Error("to must be after from");
        const busy: { start: string; end: string }[] = [];
        for (const e of await this.events(from, to)) {
          if (e.free || !e.start) continue;
          const s = e.allDay ? `${e.start}T00:00:00.000Z` : e.start;
          const en = e.allDay
            ? new Date(Date.parse(`${e.end}T00:00:00Z`) + (e.end === e.start ? 86_400_000 : 0)).toISOString()
            : e.end;
          const last = busy.at(-1);
          if (last && s <= last.end) {
            if (en > last.end) last.end = en;
          } else busy.push({ start: s, end: en });
        }
        return json([{ calendar: (await this.calendar()).pathname, busy }]);
      }
      case "create_event": {
        const subject = requireString(args, "subject");
        const start = isoTime(args.start, "start");
        const end = isoTime(args.end, "end");
        if (end <= start) throw new Error("end must be after start");
        const attendees = checkAddresses(asList(args.attendees));
        const cal = await this.calendar();
        const file = newName("ics");
        const uid = file.replace(/\.ics$/, "");
        const lines = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Inferazo//Connector//EN",
          "BEGIN:VEVENT",
          `UID:${uid}`,
          `DTSTAMP:${STAMP()}`,
          `DTSTART:${toIcalUtc(start)}`,
          `DTEND:${toIcalUtc(end)}`,
          `SUMMARY:${escapeText(subject)}`,
          ...(typeof args.location === "string" && args.location ? [`LOCATION:${escapeText(args.location)}`] : []),
          ...(typeof args.body === "string" && args.body ? [`DESCRIPTION:${escapeText(args.body)}`] : []),
          ...attendees.map((a) => `ATTENDEE;RSVP=TRUE:mailto:${a}`),
          "END:VEVENT",
          "END:VCALENDAR",
        ];
        const u = new URL(file, cal);
        await this.dav.request("PUT", u, {
          body: serialise(lines),
          type: "text/calendar; charset=utf-8",
          headers: { "if-none-match": "*" },
        });
        return json({ id: this.idOf(u), uid });
      }
      case "update_event": {
        const u = await this.item(requireString(args, "id"));
        const { ics, etag } = await this.fetchItem(u);
        const lines = ics
          .replace(/\r?\n[ \t]/g, "")
          .split(/\r?\n/)
          .filter((l) => l !== "");
        const evStart = lines.findIndex((l) => /^BEGIN:VEVENT$/i.test(l));
        const evEnd = lines.findIndex((l, i) => i > evStart && /^END:VEVENT$/i.test(l));
        if (evStart < 0 || evEnd < 0) throw new Error("That item is not an event");
        const set: Record<string, string> = {};
        if (typeof args.subject === "string") set.SUMMARY = `SUMMARY:${escapeText(args.subject)}`;
        if (typeof args.location === "string") set.LOCATION = `LOCATION:${escapeText(args.location)}`;
        if (typeof args.body === "string") set.DESCRIPTION = `DESCRIPTION:${escapeText(args.body)}`;
        if (args.start !== undefined) set.DTSTART = `DTSTART:${toIcalUtc(isoTime(args.start, "start"))}`;
        if (args.end !== undefined) set.DTEND = `DTEND:${toIcalUtc(isoTime(args.end, "end"))}`;
        if (!Object.keys(set).length) throw new Error("Give at least one field to change");
        set.DTSTAMP = `DTSTAMP:${STAMP()}`;
        // Only the event's own lines (not a nested VALARM's) are replaced; DURATION goes when DTEND is set.
        const body: string[] = [];
        let depth = 0;
        for (let i = evStart + 1; i < evEnd; i++) {
          const l = lines[i]!;
          if (/^BEGIN:/i.test(l)) depth++;
          if (/^END:/i.test(l)) depth--;
          const n = l.split(/[;:]/)[0]!.toUpperCase();
          if (depth === 0 && !/^(BEGIN|END):/i.test(l) && (n in set || (n === "DURATION" && set.DTEND))) continue;
          body.push(l);
        }
        const out = [...lines.slice(0, evStart + 1), ...Object.values(set), ...body, ...lines.slice(evEnd)];
        const check = eventView(u.pathname, out.join("\r\n"));
        if (check && !check.allDay && check.start && check.end && check.end <= check.start)
          throw new Error("end must be after start");
        await this.dav.request("PUT", u, {
          body: serialise(out),
          type: "text/calendar; charset=utf-8",
          headers: etag ? { "if-match": etag } : {},
        });
        return json({ updated: this.idOf(u), fields: Object.keys(set).filter((k) => k !== "DTSTAMP") });
      }
      case "delete_event": {
        const u = await this.item(requireString(args, "id"));
        const head = await this.dav.propfind(u, "0", "<d:getetag/><d:resourcetype/>");
        if (head[0] && hasType(head[0], "collection")) throw new Error("That is a calendar, not an event");
        const etag = head[0] ? propText(head[0], "getetag") : "";
        await this.dav.request("DELETE", u, { headers: etag ? { "if-match": etag } : {} });
        return json({ deleted: this.idOf(u) });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const caldavConnector: BuiltinFactory = (d) => new CalDav(d);
