import { describe, expect, it } from "vitest";
import {
  ContactInputError,
  cleanContactFields,
  cleanPhone,
  cleanTags,
  contactMatches,
  csvToContacts,
  isRobotSender,
  mergeContact,
  nameFromEmail,
  parseCsv,
  parseSender,
  sendersToContacts,
} from "../src/contact-rules";
import { CONTACTS_TOOLS, describeContactChange } from "../src/contacts";
import { DEFAULT_BOT_SCOPES } from "../src/documents-tool";
import { needsApproval, visibleTools } from "../src/policy";
import { ALWAYS_APPROVE } from "../src/types";

describe("contacts rules", () => {
  it("bots: find reads, update always waits for a person, and contacts are off for a new bot", () => {
    expect(CONTACTS_TOOLS.map((t) => [t.name, t.effect])).toEqual([
      ["contacts.find", "read"],
      ["contacts.update", "submit"],
    ]);
    const update = CONTACTS_TOOLS[1]!;
    expect(ALWAYS_APPROVE).toContain(update.effect);
    expect(needsApproval({ approvalEffects: [] }, update)).toBe(true);
    expect(DEFAULT_BOT_SCOPES.contacts).toBeUndefined();
    expect(visibleTools({ scopes: { contacts: "read" } }, CONTACTS_TOOLS).map((t) => t.name)).toEqual([
      "contacts.find",
    ]);
    for (const t of CONTACTS_TOOLS)
      expect(Object.keys((t.inputSchema as any).properties).filter((p) => /tenant|bot|run/i.test(p))).toEqual([]);
  });

  it("checks a contact's fields", () => {
    expect(
      cleanContactFields({
        name: "  Ana   Reyes ",
        email: " Ana@Example.COM ",
        phone: "+254 (0)20 123-4567",
        company: " Reyes & Co ",
        tags: "Client, client; VIP ,",
        kind: "person",
      }),
    ).toEqual({
      name: "Ana Reyes",
      email: "ana@example.com",
      phone: "+254 (0)20 123-4567",
      company: "Reyes & Co",
      tags: ["client", "vip"],
      kind: "person",
    });
    expect(cleanContactFields({ email: "", phone: null, company: " " })).toEqual({
      email: null,
      phone: null,
      company: null,
    });
    expect(() => cleanContactFields({ name: " " })).toThrow(ContactInputError);
    expect(() => cleanContactFields({ email: "ana at example" })).toThrow(/email/);
    expect(() => cleanContactFields({ phone: "call me" })).toThrow(/phone/);
    expect(() => cleanContactFields({ kind: "lead" })).toThrow(/person or a company/);
    expect(cleanPhone("12")).toBeNull();
    expect(cleanPhone("020 7946 0958 ext 12")).toBe("020 7946 0958 ext 12");
    expect(cleanTags(Array.from({ length: 30 }, (_, i) => `t${i}`))).toHaveLength(20);
    expect(nameFromEmail("ana.reyes+billing@example.com")).toBe("Ana Reyes");
  });

  it("reads CSV as other programs write it: quotes, commas and line breaks in cells, semicolons, a BOM", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\n\n"two\nlines",z\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
      ["two\nlines", "z"],
    ]);
    expect(parseCsv("﻿Name;Email\nAna;ana@example.com")).toEqual([
      ["Name", "Email"],
      ["Ana", "ana@example.com"],
    ]);
  });

  it("turns a CSV file into contacts: known headings, one row per address, bad lines said", () => {
    const r = csvToContacts(
      [
        "First Name,Last Name,E-mail Address,Mobile Phone,Company,Tags,Notes,Favourite colour",
        'Ana,Reyes,Ana@Example.com,+254 700 000001,"Reyes, Ltd",client;vip,Pays late,red',
        ",,bo@example.com,,,,,",
        "Cy,Ng,not-an-address,,,,,",
        "Ana,R.,ana@example.com,,Reyes Holdings,partner,,",
        ",,,,Acme Ltd,,,",
        ",,,,,,,",
      ].join("\n"),
    );
    expect(r.columns).toEqual([
      "First Name",
      "Last Name",
      "E-mail Address",
      "Mobile Phone",
      "Company",
      "Tags",
      "Notes",
    ]);
    expect(r.rows).toEqual([
      {
        kind: "person",
        name: "Ana Reyes",
        email: "ana@example.com",
        phone: "+254 700 000001",
        company: "Reyes, Ltd",
        tags: ["client", "vip", "partner"],
        notes: "Pays late",
      },
      { kind: "person", name: "Bo", email: "bo@example.com", phone: null, company: null, tags: [], notes: "" },
      { kind: "person", name: "Acme Ltd", email: null, phone: null, company: "Acme Ltd", tags: [], notes: "" },
    ]);
    expect(r.skipped).toEqual([
      'Line 4: "not-an-address" is not an email address',
      "Line 5: ana@example.com is in the file twice; kept once",
    ]);
    expect(() => csvToContacts("Colour,Size\nred,1")).toThrow(/Name.*Email/);
    expect(() => csvToContacts("Name,Email")).toThrow(/heading line and at least one/);
    expect(() => csvToContacts("x".repeat(1_000_001))).toThrow(/too big/);
    // Google's export.
    expect(
      csvToContacts(
        "Name,E-mail 1 - Value,Phone 1 - Value,Organization 1 - Name,Group Membership\nDee,dee@x.example,,Dee Co,* myContacts ::: Clients",
      ).rows[0],
    ).toMatchObject({ name: "Dee", email: "dee@x.example", company: "Dee Co", tags: ["* mycontacts", "clients"] });
  });

  it("a second row for an address fills what is empty and replaces nothing", () => {
    const have = { name: "Ana Reyes", email: "ana@example.com", phone: "1234567", company: null, tags: ["client"] };
    expect(
      mergeContact(have, {
        name: "A. Reyes",
        email: "ana@example.com",
        phone: "999 9999",
        company: "Reyes Ltd",
        tags: ["vip", "client"],
      }),
    ).toEqual({ company: "Reyes Ltd", tags: ["client", "vip"] });
    expect(mergeContact(have, { name: "Ana Reyes", email: "ana@example.com" })).toEqual({});
    // A name that was only guessed from the address gives way to a real one.
    expect(
      mergeContact({ ...have, name: "Ana", email: "ana@example.com" }, { name: "Ana Reyes", email: "ana@example.com" }),
    ).toEqual({ name: "Ana Reyes" });
  });

  it("reads a mailbox's senders: one row per person, no robots, no colleagues", () => {
    expect(parseSender('"Reyes, Ana" <Ana@Example.com>')).toEqual({ name: "Reyes, Ana", email: "ana@example.com" });
    expect(parseSender("bo@example.com")).toEqual({ name: "Bo", email: "bo@example.com" });
    expect(parseSender("<cy.ng@example.com>")).toEqual({ name: "Cy Ng", email: "cy.ng@example.com" });
    expect(parseSender("Undisclosed recipients")).toBeNull();
    for (const r of ["no-reply@x.example", "noreply@x.example", "MAILER-DAEMON@x.example", "notifications@x.example"])
      expect(isRobotSender(r), r).toBe(true);
    expect(isRobotSender("norma@x.example")).toBe(false);
    expect(
      sendersToContacts(
        [
          "bo@example.com",
          "Ana Reyes <ana@example.com>",
          "Bo Okafor <bo@example.com>",
          "bo@example.com",
          "No Reply <no-reply@shop.example>",
          "Dora <dora@office.example>",
          "Someone <sam@partner.example>",
          null,
        ],
        { emails: ["dora@office.example"], domains: ["partner.example"] },
      ),
    ).toEqual([
      { kind: "person", name: "Bo Okafor", email: "bo@example.com", tags: [] },
      { kind: "person", name: "Ana Reyes", email: "ana@example.com", tags: [] },
    ]);
  });

  it("search: every word must be somewhere in the contact; the approval says who and what", () => {
    const c = { name: "Ana Reyes", email: "ana@example.com", company: "Reyes Ltd", phone: "+254 700", tags: ["vip"] };
    expect(contactMatches(c, "ana ltd")).toBe(true);
    expect(contactMatches(c, "VIP example.com")).toBe(true);
    expect(contactMatches(c, "ana acme")).toBe(false);
    expect(contactMatches(c, " ")).toBe(true);
    expect(
      describeContactChange({
        target: { name: "Ana Reyes", email: "ana@example.com" } as any,
        email: "ana@example.com",
        fields: { phone: "+254 700 000001" },
        addTags: ["vip"],
        note: "Prefers calls after 2pm.",
      }),
    ).toBe(
      "Change the contact Ana Reyes (ana@example.com): phone +254 700 000001; tags vip; note: Prefers calls after 2pm..",
    );
    expect(
      describeContactChange({
        target: undefined,
        email: "new@example.com",
        fields: { name: "New Person" },
        addTags: [],
        note: "",
      }),
    ).toBe('Add a contact for new@example.com: name "New Person".');
  });
});
