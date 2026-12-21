import { describe, expect, it } from "vitest";
import { applyDraftEdits, DraftEditError, draftOf, personsVersion } from "../src/drafts";

const email = { to: ["ana@client.org"], cc: ["kim@ours.com"], subject: "Invoice 4471", body: "Paid on Monday." };

describe("draft cards", () => {
  it("an email: From, To, Cc, Subject, body, and what Send does", () => {
    const d = draftOf("outlook.send_message", "send", email)!;
    expect(d.kind).toBe("email");
    expect(d.fields.map((f) => [f.label, f.value])).toEqual([
      ["From", "the outlook mailbox"],
      ["To", "ana@client.org"],
      ["Cc", "kim@ours.com"],
      ["Subject", "Invoice 4471"],
      ["Message", "Paid on Monday."],
    ]);
    expect(d.fields[0]!.readOnly).toBe(true);
    expect(d.what).toBe(
      "Sends an email from the outlook mailbox to ana@client.org, copying kim@ours.com, subject “Invoice 4471”.",
    );
  });

  it("a message, an event, a pull request and a form", () => {
    expect(draftOf("slack.post_message", "send", { channel: "general", text: "Standup in 5" })).toMatchObject({
      kind: "message",
      what: "Posts a message in #general (slack).",
    });
    const ev = draftOf("outlook-cal.create_event", "write", {
      subject: "Review",
      start: "2026-12-18T10:00",
      end: "2026-12-18T11:00",
      attendees: ["a@x.com", "b@x.com"],
    })!;
    expect(ev.kind).toBe("event");
    expect(ev.what).toBe(
      "Creates “Review” on 2026-12-18T10:00 and sends invitations to a@x.com, b@x.com (outlook-cal).",
    );
    expect(ev.fields.map((f) => f.label)).toEqual(["Title", "Starts", "Ends", "Attendees"]);
    expect(
      draftOf("github.create_pull_request", "write", { title: "Fix login", head: "fix", base: "main", body: "x" }),
    ).toMatchObject({ kind: "pr", what: "Opens a pull request “Fix login” in github." });
    const form = draftOf("desk.submit_form", "submit", { url: "https://forms.example.com", name: "Ana", age: 31 })!;
    expect(form.kind).toBe("form");
    expect(form.what).toBe("Submits a form on https://forms.example.com with 3 filled-in fields.");
  });

  it("no card for reads, deletes and things that aren't outbound", () => {
    expect(draftOf("mail.read", "read", { id: "1" })).toBeNull();
    expect(draftOf("files.delete", "delete", { path: "/a" })).toBeNull();
  });

  it("edits: only the card's fields, addresses checked, lists stay lists", () => {
    const r = applyDraftEdits("outlook.send_message", "send", email, {
      to: "ana@client.org; billing@client.org",
      subject: "Invoice 4471: paid",
      body: "Paid on Monday.",
    });
    expect(r.changed).toEqual(["to", "subject"]);
    expect(r.args).toEqual({ ...email, to: ["ana@client.org", "billing@client.org"], subject: "Invoice 4471: paid" });
    const s = applyDraftEdits(
      "mail.send",
      "send",
      { to: "a@x.com", subject: "s", body: "b" },
      { to: "a@x.com, b@x.com" },
    );
    expect(s.args.to).toBe("a@x.com, b@x.com");
    expect(() => applyDraftEdits("outlook.send_message", "send", email, { to: "ana" })).toThrow(DraftEditError);
    expect(() => applyDraftEdits("outlook.send_message", "send", email, { to: "" })).toThrow(/at least one/);
    expect(() => applyDraftEdits("outlook.send_message", "send", email, { bcc: "x@y.com" })).toThrow(
      /can't be changed/,
    );
    expect(() => applyDraftEdits("outlook.send_message", "send", email, { "": "me@evil.com" })).toThrow(
      /can't be changed/,
    );
    expect(() => applyDraftEdits("outlook.send_message", "send", email, { subject: 5 as any })).toThrow(/text/);
    expect(() => applyDraftEdits("files.delete", "delete", { path: "/a" }, { path: "/b" })).toThrow(/can't be edited/);
    const f = applyDraftEdits("desk.submit_form", "submit", { name: "Ana", age: 31 }, { age: "32" });
    expect(f.args.age).toBe(32);
  });

  it("tells the bot the person's version", () => {
    const edited = { ...email, subject: "Paid" };
    expect(personsVersion("outlook.send_message", "send", edited, ["subject"])).toBe(
      "A person edited it before sending (subject). What was sent:\nSubject: Paid",
    );
  });
});
