import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { contentLines, fold, icalTime, multistatus, parseXml, serialise } from "../src/connectors/dav";
import { DAV_KINDS } from "../src/connectors/dav-kinds";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockRequest, type MockServer, startMock } from "./mock-server";

/**
 * CalDAV, CardDAV and WebDAV (Nextcloud-style) against a stand-in DAV server: prefixed and unprefixed namespaces,
 * discovery through the principal, ETags and 412 on a stale If-Match, a folded iCalendar line, TZID and all-day events.
 */
let dav: MockServer;
let etagN = 0;
const items = new Map<string, { body: string; etag: string; type: string }>();
const folders = new Set<string>();
/** Someone else changes this item right after we read it (the next PUT then carries a stale ETag). */
let staleAfterGet: string | null = null;
const AUTH = `Basic ${Buffer.from("anna:app-pass-1").toString("base64")}`;

const ICS_TZ = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Berlin",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "UID:ev-1",
  "DTSTART;TZID=Europe/Berlin:20261218T100000",
  "DTEND;TZID=Europe/Berlin:20261218T113000",
  "SUMMARY:Budget review\\, Q1",
  "DESCRIPTION:Bring the numbers\\nand the plan. This line is long enough that the",
  "  server folded it.",
  "LOCATION:Room 2",
  "BEGIN:VALARM",
  "TRIGGER:-PT15M",
  "SUMMARY:Alarm text",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");
const ICS_DAY = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:ev-2",
  "DTSTART;VALUE=DATE:20261219",
  "DTEND;VALUE=DATE:20261220",
  "SUMMARY:Office closed",
  "RRULE:FREQ=YEARLY",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");
const VCF = (uid: string, fn: string, email: string, org = "Reyes & Co;Sales") =>
  [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `UID:${uid}`,
    `FN:${fn}`,
    `N:${fn.split(" ")[1]};${fn.split(" ")[0]};;;`,
    `item1.EMAIL;TYPE=INTERNET:${email}`,
    `ORG:${org}`,
    "X-CUSTOM:keep me",
    "END:VCARD",
  ].join("\r\n");

function reset() {
  items.clear();
  folders.clear();
  const put = (p: string, body: string, type: string) => items.set(p, { body, etag: `"e${++etagN}"`, type });
  put("/dav/calendars/anna/work/ev-1.ics", ICS_TZ, "text/calendar");
  put("/dav/calendars/anna/work/ev-2.ics", ICS_DAY, "text/calendar");
  put("/dav/addressbooks/anna/contacts/c1.vcf", VCF("c1", "Ana Reyes", "a.reyes@example.com"), "text/vcard");
  put(
    "/dav/addressbooks/anna/contacts/c2.vcf",
    VCF("c2", "Mo Osei", "m.osei@example.net", "Osei Partners"),
    "text/vcard",
  );
  for (const f of ["/dav/files/anna/Shared/", "/dav/files/anna/Shared/Reports/", "/dav/files/anna/Private/"])
    folders.add(f);
  put("/dav/files/anna/Shared/Reports/Q3 plan.md", "# Q3\nGrow.", "text/markdown");
  put("/dav/files/anna/Shared/scan.pdf", "%PDF-1.4 fake", "application/pdf");
  put("/dav/files/anna/Private/secret.txt", "nope", "text/plain");
}

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const resp = (href: string, props: string) =>
  `<d:response><d:href>${enc(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:quota-used-bytes/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;
const ms = (body: string) => ({
  status: 207,
  headers: { "content-type": "application/xml; charset=utf-8" },
  text: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav">${body}</d:multistatus>`,
});
const folderProps = (p: string) => {
  const t =
    p.startsWith("/dav/calendars/anna/") && p !== "/dav/calendars/anna/"
      ? "<d:collection/><cal:calendar/>"
      : p.startsWith("/dav/addressbooks/anna/") && p !== "/dav/addressbooks/anna/"
        ? "<d:collection/><card:addressbook/>"
        : "<d:collection/>";
  return `<d:resourcetype>${t}</d:resourcetype>`;
};
const fileProps = (p: string) => {
  const it = items.get(p)!;
  return `<d:resourcetype/><d:getetag>${it.etag}</d:getetag><d:getcontentlength>${Buffer.byteLength(it.body)}</d:getcontentlength><d:getcontenttype>${it.type}</d:getcontenttype><d:getlastmodified>Fri, 18 Dec 2026 09:00:00 GMT</d:getlastmodified>`;
};
const childrenOf = (dir: string) => [
  ...[...folders].filter((f) => f !== dir && f.startsWith(dir) && !f.slice(dir.length, -1).includes("/")),
  ...[...items.keys()].filter((f) => f.startsWith(dir) && !f.slice(dir.length).includes("/")),
];

function handle(r: MockRequest) {
  if (r.auth !== AUTH) return { status: 401, text: "no" };
  const p = decodeURIComponent(r.path);
  const isFolder = (x: string) =>
    folders.has(x) ||
    [
      "/dav/",
      "/dav/principals/anna/",
      "/dav/calendars/anna/",
      "/dav/calendars/anna/work/",
      "/dav/calendars/anna/tasks/",
      "/dav/addressbooks/anna/",
      "/dav/addressbooks/anna/contacts/",
    ].includes(x);
  if (r.method === "PROPFIND") {
    if (p === "/dav/" || p === "/dav")
      // Unprefixed DAV namespace, the way some servers answer.
      return {
        status: 207,
        text: `<multistatus xmlns="DAV:"><response><href>/dav/</href><propstat><prop><resourcetype><collection/></resourcetype><current-user-principal><href>/dav/principals/anna/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
      };
    if (p === "/dav/principals/anna/")
      return ms(
        resp(
          p,
          `<cal:calendar-home-set><d:href>/dav/calendars/anna/</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/dav/addressbooks/anna/</d:href></card:addressbook-home-set>`,
        ),
      );
    if (p === "/dav/calendars/anna/" && r.headers.depth === "1")
      return ms(
        resp(p, "<d:resourcetype><d:collection/></d:resourcetype>") +
          resp(
            "/dav/calendars/anna/tasks/",
            `<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>`,
          ) +
          resp(
            "/dav/calendars/anna/work/",
            `<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VEVENT"/><cal:comp name="VTODO"/></cal:supported-calendar-component-set>`,
          ),
      );
    if (p === "/dav/addressbooks/anna/" && r.headers.depth === "1")
      return ms(
        resp(p, "<d:resourcetype><d:collection/></d:resourcetype>") +
          resp("/dav/addressbooks/anna/contacts/", folderProps("/dav/addressbooks/anna/contacts/")),
      );
    if (items.has(p)) return ms(resp(p, fileProps(p)));
    if (isFolder(p)) {
      let body = resp(p, folderProps(p));
      if (r.headers.depth === "1")
        for (const c of childrenOf(p)) body += resp(c, items.has(c) ? fileProps(c) : folderProps(c));
      // A misbehaving server listing something outside the folder must not leak it.
      if (p === "/dav/files/anna/Shared/")
        body += resp("/dav/files/anna/Private/secret.txt", fileProps("/dav/files/anna/Private/secret.txt"));
      return ms(body);
    }
    return { status: 404 };
  }
  if (r.method === "REPORT" && p === "/dav/calendars/anna/work/") {
    expect(r.raw).toMatch(/<c:time-range start="\d{8}T\d{6}Z" end="\d{8}T\d{6}Z"\/>/);
    let body = "";
    for (const [k, v] of items)
      if (k.startsWith(p))
        body += resp(
          k,
          `<d:getetag>${v.etag}</d:getetag><cal:calendar-data>${v.body.replace(/&/g, "&amp;")}</cal:calendar-data>`,
        );
    return ms(body);
  }
  if (r.method === "REPORT" && p === "/dav/addressbooks/anna/contacts/") {
    const m = /<card:text-match[^>]*>([^<]*)</.exec(r.raw);
    let body = "";
    for (const [k, v] of items)
      if (k.startsWith(p) && (!m || v.body.toLowerCase().includes(m[1]!.toLowerCase())))
        body += resp(
          k,
          `<d:getetag>${v.etag}</d:getetag><card:address-data>${v.body.replace(/&/g, "&amp;")}</card:address-data>`,
        );
    return ms(body);
  }
  if (r.method === "SEARCH" && p === "/remote.php/dav/") {
    expect(r.raw).toContain("<d:href>/files/anna/Shared</d:href>");
    expect(r.raw).toContain("<d:literal>%plan\\_%</d:literal>");
    const props = "<d:resourcetype/><d:getcontentlength>10</d:getcontentlength>";
    return ms(
      resp("/remote.php/dav/files/anna/Shared/Reports/Q3 plan_a.md", props) +
        resp("/remote.php/dav/files/anna/Private/plan_b.md", props),
    );
  }
  if (r.method === "SEARCH") return { status: 501 };
  if (r.method === "GET") {
    const it = items.get(p);
    if (!it) return { status: 404 };
    const out = { text: it.body, headers: { etag: it.etag, "content-type": it.type } };
    if (staleAfterGet === p) it.etag = '"changed-by-someone"';
    return out;
  }
  if (r.method === "PUT") {
    const it = items.get(p);
    if (r.headers["if-none-match"] === "*" && it) return { status: 412 };
    if (r.headers["if-match"] && r.headers["if-match"] !== it?.etag) return { status: 412 };
    items.set(p, { body: r.raw, etag: `"e${++etagN}"`, type: String(r.headers["content-type"]) });
    return { status: it ? 204 : 201, headers: { etag: items.get(p)!.etag } };
  }
  if (r.method === "DELETE") {
    const it = items.get(p);
    if (r.headers["if-match"] && r.headers["if-match"] !== it?.etag) return { status: 412 };
    if (it) items.delete(p);
    else if (folders.has(p.endsWith("/") ? p : `${p}/`)) folders.delete(p.endsWith("/") ? p : `${p}/`);
    else return { status: 404 };
    return { status: 204 };
  }
  if (r.method === "MKCOL") {
    if (folders.has(p)) return { status: 405 };
    folders.add(p);
    return { status: 201 };
  }
  if (r.method === "MOVE") {
    const dest = decodeURIComponent(new URL(String(r.headers.destination)).pathname);
    if (items.has(dest) && r.headers.overwrite === "F") return { status: 412 };
    const it = items.get(p);
    if (!it) return { status: 404 };
    items.delete(p);
    items.set(dest, it);
    return { status: 201 };
  }
  return { status: 405 };
}

beforeAll(async () => {
  dav = await startMock(handle);
});
afterAll(() => dav.close());
beforeEach(reset);

const ENV = { GATEWAY_ALLOW_PRIVATE_HOSTS: "1" };
const open = (kind: string, path: string, allowWrite = false, mode: "saas" | "onprem" = "onprem") =>
  openKind(DAV_KINDS[kind]!, {
    config: { url: `${dav.url}${path}`, username: "anna", ...(allowWrite ? { allowWrite: true } : {}) },
    secrets: { password: "app-pass-1" },
    env: ENV,
    mode,
  });
const last = (m: string) => dav.requests.filter((r) => r.method === m).at(-1)!;

describe("DAV helpers", () => {
  it("reads multistatus with any prefix, folds and unfolds lines, reads TZID and all-day times", () => {
    const r = multistatus(
      `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/a%20b/</D:href><D:propstat><D:prop><D:displayname>A &amp; B</D:displayname></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
    );
    expect(r[0]!.href).toBe("/a%20b/");
    expect(r[0]!.props.get("displayname")!.text).toBe("A & B");
    expect(() => parseXml("<a><b></a>")).toThrow(/Bad XML/);
    const long = `DESCRIPTION:${"é".repeat(60)}`;
    const folded = fold(long);
    expect(folded.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    expect(contentLines(serialise([long]))[0]!.value).toBe("é".repeat(60));
    expect(icalTime({ name: "DTSTART", params: { TZID: "Europe/Berlin" }, value: "20260701T120000" })!.value).toBe(
      "2026-07-01T10:00:00.000Z",
    );
    expect(icalTime({ name: "DTSTART", params: { VALUE: "DATE" }, value: "20261219" })).toEqual({
      value: "2026-12-19",
      allDay: true,
    });
  });
});

describe("CalDAV", () => {
  it("has the write switch and setup words", async () => {
    await expectWriteSwitch(DAV_KINDS.caldav!);
  });

  it("finds the VEVENT calendar from the server address and lists events with Basic auth", async () => {
    const c = open("caldav", "/dav/");
    const ev = await call(c, "list_events", { from: "2026-12-17T00:00:00Z", to: "2026-12-24T00:00:00Z" });
    expect(ev).toHaveLength(2);
    expect(ev[0]).toMatchObject({
      id: "/dav/calendars/anna/work/ev-1.ics",
      uid: "ev-1",
      subject: "Budget review, Q1",
      start: "2026-12-18T09:00:00.000Z",
      end: "2026-12-18T10:30:00.000Z",
      allDay: false,
      location: "Room 2",
    });
    expect(ev[0].description).toBe(
      "Bring the numbers\nand the plan. This line is long enough that the server folded it.",
    );
    expect(ev[1]).toMatchObject({ subject: "Office closed", start: "2026-12-19", allDay: true, recurring: true });
    expect(dav.requests.every((r) => r.auth === AUTH)).toBe(true);
    expect(last("REPORT").path).toBe("/dav/calendars/anna/work/");
    const fb = await call(c, "free_busy", { from: "2026-12-18T00:00:00Z", to: "2026-12-21T00:00:00Z" });
    expect(fb[0].busy).toEqual([
      { start: "2026-12-18T09:00:00.000Z", end: "2026-12-18T10:30:00.000Z" },
      { start: "2026-12-19T00:00:00.000Z", end: "2026-12-20T00:00:00.000Z" },
    ]);
  });

  it("creates, changes and deletes events only with Allow changes on, with ETags", async () => {
    const off = open("caldav", "/dav/calendars/anna/work/");
    await expect(
      off.callTool("create_event", { subject: "x", start: "2026-12-20T10:00:00Z", end: "2026-12-20T11:00:00Z" }),
    ).rejects.toThrow(/switched off/);
    const c = open("caldav", "/dav/calendars/anna/work/", true);
    const made = await call(c, "create_event", {
      subject: "Call; Ana, re: invoice",
      start: "2026-12-20T10:00:00Z",
      end: "2026-12-20T11:00:00Z",
      attendees: ["a.reyes@example.com"],
    });
    expect(made.id).toMatch(/^\/dav\/calendars\/anna\/work\/[0-9a-f-]{36}\.ics$/);
    const put = last("PUT");
    expect(put.headers["if-none-match"]).toBe("*");
    expect(put.raw).toContain("SUMMARY:Call\\; Ana\\, re: invoice\r\n");
    expect(put.raw).toContain("DTSTART:20261220T100000Z");
    expect(put.raw).toContain("ATTENDEE;RSVP=TRUE:mailto:a.reyes@example.com");
    await expect(
      c.callTool("create_event", { subject: "x", start: "2026-12-20T11:00:00Z", end: "2026-12-20T10:00:00Z" }),
    ).rejects.toThrow(/after start/);

    const etag = items.get("/dav/calendars/anna/work/ev-1.ics")!.etag;
    await call(c, "update_event", {
      id: "/dav/calendars/anna/work/ev-1.ics",
      subject: "Budget review (moved)",
      start: "2026-12-18T12:00:00Z",
      end: "2026-12-18T13:00:00Z",
    });
    const up = last("PUT");
    expect(up.headers["if-match"]).toBe(etag);
    const body = items.get("/dav/calendars/anna/work/ev-1.ics")!.body;
    expect(body).toContain("SUMMARY:Budget review (moved)");
    expect(body).toContain("DTSTART:20261218T120000Z");
    expect(body).not.toContain("TZID=Europe/Berlin:20261218T100000");
    expect(body).toContain("SUMMARY:Alarm text"); // the alarm's own lines are kept
    expect(body).toContain("UID:ev-1");

    await call(c, "delete_event", { id: "/dav/calendars/anna/work/ev-2.ics" });
    expect(last("DELETE").headers["if-match"]).toMatch(/^"e\d+"$/);
    expect(items.has("/dav/calendars/anna/work/ev-2.ics")).toBe(false);
    await expect(c.callTool("delete_event", { id: "/dav/addressbooks/anna/contacts/c1.vcf" })).rejects.toThrow(
      /not in this calendar/,
    );
    await expect(
      c.callTool("delete_event", { id: "/dav/calendars/anna/work/../../../addressbooks/anna/contacts/c1.vcf" }),
    ).rejects.toThrow(/not in this calendar/);
    await expect(c.callTool("update_event", { id: "http://elsewhere.example/x.ics", subject: "x" })).rejects.toThrow(
      /outside/,
    );
  });

  it("reports a stale ETag as a 412 in plain words", async () => {
    const c = open("caldav", "/dav/calendars/anna/work/", true);
    staleAfterGet = "/dav/calendars/anna/work/ev-1.ics";
    const before = items.get(staleAfterGet)!.body;
    await expect(c.callTool("update_event", { id: staleAfterGet, subject: "x" })).rejects.toThrow(
      /412.*changed meanwhile/,
    );
    expect(items.get(staleAfterGet)!.body).toBe(before);
    staleAfterGet = null;
  });

  it("refuses a wrong password in plain words", async () => {
    const c = openKind(DAV_KINDS.caldav!, {
      config: { url: `${dav.url}/dav/calendars/anna/work/`, username: "anna" },
      secrets: { password: "wrong" },
      env: ENV,
    });
    await expect(c.callTool("list_events", {})).rejects.toThrow(/401.*app password was refused/);
  });

  it("on Inferazo Cloud refuses http and private addresses, at setup and at call time", async () => {
    const check = DAV_KINDS.caldav!.checkConfig!;
    await expect(check({ url: "http://cal.example.com/dav/", username: "a" }, { mode: "saas" })).rejects.toThrow(
      /https/,
    );
    await expect(check({ url: "https://127.0.0.1/dav/", username: "a" }, { mode: "saas" })).rejects.toThrow(
      /private or local/,
    );
    await expect(check({ url: "https://u:p@cal.example.com/", username: "a" }, { mode: "saas" })).rejects.toThrow(
      /user name/,
    );
    expect(await check({ url: "http://10.0.0.5/dav/#x", username: " a " }, { mode: "onprem" })).toEqual({
      url: "http://10.0.0.5/dav/",
      username: "a",
    });
    const c = openKind(DAV_KINDS.caldav!, {
      config: { url: `${dav.url}/dav/calendars/anna/work/`, username: "anna" },
      secrets: { password: "app-pass-1" },
      mode: "saas",
    });
    const n = dav.requests.length;
    await expect(c.callTool("list_events", {})).rejects.toThrow(/https|private/);
    expect(dav.requests.length).toBe(n);
  });
});

describe("CardDAV", () => {
  it("has the write switch", async () => {
    await expectWriteSwitch(DAV_KINDS.carddav!);
  });

  it("discovers the address book, searches and reads a card", async () => {
    const c = open("carddav", "/dav/");
    const found = await call(c, "search_contacts", { query: "reyes" });
    expect(found).toEqual([
      {
        id: "/dav/addressbooks/anna/contacts/c1.vcf",
        name: "Ana Reyes",
        emails: ["a.reyes@example.com"],
        phones: [],
        organization: "Reyes & Co, Sales",
        title: "",
      },
    ]);
    expect(last("REPORT").raw).toContain('<card:filter test="anyof">');
    const all = await call(c, "search_contacts", {});
    expect(all.map((x: any) => x.name)).toEqual(["Ana Reyes", "Mo Osei"]);
    const one = await call(c, "get_contact", { id: "/dav/addressbooks/anna/contacts/c2.vcf" });
    expect(one).toMatchObject({ name: "Mo Osei", emails: ["m.osei@example.net"], note: "" });
  });

  it("creates, changes (keeping unknown fields) and deletes contacts", async () => {
    const c = open("carddav", "/dav/addressbooks/anna/contacts/", true);
    const made = await call(c, "create_contact", {
      name: "Lee Park",
      emails: ["lee@example.org"],
      phones: ["+254 700 000001"],
      organization: "Park, Ltd",
    });
    const body = items.get(made.id)!.body;
    expect(body).toContain("FN:Lee Park\r\n");
    expect(body).toContain("N:Park;Lee;;;");
    expect(body).toContain("ORG:Park\\, Ltd");
    expect(body).toContain("VERSION:3.0");
    await expect(c.callTool("create_contact", { name: "X", emails: ["not-an-email"] })).rejects.toThrow(/email/);
    const etag = items.get("/dav/addressbooks/anna/contacts/c1.vcf")!.etag;
    await call(c, "update_contact", {
      id: "/dav/addressbooks/anna/contacts/c1.vcf",
      emails: ["ana@new.example"],
      title: "CFO",
    });
    expect(last("PUT").headers["if-match"]).toBe(etag);
    const up = items.get("/dav/addressbooks/anna/contacts/c1.vcf")!.body;
    expect(up).toContain("EMAIL;TYPE=INTERNET:ana@new.example");
    expect(up).not.toContain("a.reyes@example.com");
    expect(up).toContain("X-CUSTOM:keep me");
    expect(up).toContain("FN:Ana Reyes");
    expect(up.trim().endsWith("END:VCARD")).toBe(true);
    await call(c, "delete_contact", { id: "/dav/addressbooks/anna/contacts/c2.vcf" });
    expect(last("DELETE").headers["if-match"]).toMatch(/^"e\d+"$/);
    expect(items.has("/dav/addressbooks/anna/contacts/c2.vcf")).toBe(false);
  });
});

describe("WebDAV files", () => {
  it("has the write switch", async () => {
    await expectWriteSwitch(DAV_KINDS.webdav!);
  });

  it("lists, searches (walking folders when SEARCH is missing), reads and downloads inside the folder only", async () => {
    const c = open("webdav", "/dav/files/anna/Shared/");
    const top = await call(c, "list_files", {});
    expect(top.map((f: any) => [f.id, f.type])).toEqual([
      ["Reports", "folder"],
      ["scan.pdf", "file"],
    ]);
    const inner = await call(c, "list_files", { folder: "Reports" });
    expect(inner[0]).toMatchObject({ id: "Reports/Q3 plan.md", type: "file", size: 10 });
    const found = await call(c, "search_files", { query: "plan" });
    expect(found.map((f: any) => f.id)).toEqual(["Reports/Q3 plan.md"]);
    expect(await call(c, "read_file", { file: "Reports/Q3 plan.md" })).toMatchObject({ text: "# Q3\nGrow." });
    expect((await call(c, "read_file", { file: "scan.pdf" })).note).toMatch(/Not a text file/);
    const dl = await call(c, "download_file", { file: "scan.pdf" });
    expect(Buffer.from(dl.data, "base64").toString()).toBe("%PDF-1.4 fake");
    // ".." and other servers are refused before anything is asked.
    const n = dav.requests.length;
    await expect(c.callTool("read_file", { file: "../Private/secret.txt" })).rejects.toThrow(/inside the folder/);
    await expect(c.callTool("read_file", { file: "Reports/%2e%2e/../x" })).rejects.toThrow(/inside the folder/);
    await expect(c.callTool("read_file", { file: "http://evil.example/x" })).rejects.toThrow(/another server/);
    expect(dav.requests.length).toBe(n);
    // An href the server lists outside the folder is dropped.
    expect(JSON.stringify(top)).not.toContain("secret");
  });

  it("uses Nextcloud's SEARCH when the folder is a Nextcloud DAV address, keeping only hits inside the folder", async () => {
    const c = open("webdav", "/remote.php/dav/files/anna/Shared/");
    const found = await call(c, "search_files", { query: "plan_" });
    expect(found).toEqual([{ id: "Reports/Q3 plan_a.md", name: "Q3 plan_a.md", type: "file", size: 10 }]);
  });

  it("uploads without overwriting, makes folders, moves and deletes with Allow changes", async () => {
    const off = open("webdav", "/dav/files/anna/Shared/");
    await expect(off.callTool("delete_file", { path: "scan.pdf" })).rejects.toThrow(/switched off/);
    const c = open("webdav", "/dav/files/anna/Shared/", true);
    expect(await call(c, "upload_file", { path: "Reports/notes.txt", content: "hello" })).toMatchObject({
      saved: "Reports/notes.txt",
      size: 5,
    });
    expect(last("PUT").headers["if-none-match"]).toBe("*");
    await expect(c.callTool("upload_file", { path: "Reports/notes.txt", content: "again" })).rejects.toThrow(
      /overwrite: true/,
    );
    await call(c, "upload_file", {
      path: "Reports/notes.txt",
      contentBase64: Buffer.from("v2").toString("base64"),
      overwrite: true,
    });
    expect(items.get("/dav/files/anna/Shared/Reports/notes.txt")!.body).toBe("v2");
    await call(c, "make_folder", { path: "Invoices" });
    expect(folders.has("/dav/files/anna/Shared/Invoices/")).toBe(true);
    await call(c, "move_file", { from: "Reports/notes.txt", to: "Invoices/notes 2.txt" });
    expect(last("MOVE").headers).toMatchObject({
      overwrite: "F",
      destination: `${dav.url}/dav/files/anna/Shared/Invoices/notes%202.txt`,
    });
    await expect(c.callTool("move_file", { from: "scan.pdf", to: "Invoices/notes 2.txt" })).rejects.toThrow(
      /already at the new place/,
    );
    await expect(c.callTool("move_file", { from: "scan.pdf", to: "../Private/x.pdf" })).rejects.toThrow(
      /inside the folder/,
    );
    await expect(c.callTool("delete_file", { path: "/" })).rejects.toThrow(/top folder/);
    await call(c, "delete_file", { path: "scan.pdf" });
    expect(items.has("/dav/files/anna/Shared/scan.pdf")).toBe(false);
  });
});
