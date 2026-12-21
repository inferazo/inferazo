import { describe, expect, it } from "vitest";
import {
  addressesIn,
  autoSendAllowed,
  botAddressFor,
  botMailSettings,
  internalMailToken,
  isAutomatedMail,
  mailSlug,
  replySubject,
  signSvix,
  verifySvix,
} from "../src/botmail";

describe("bot addresses", () => {
  it("are made from the bot's and workspace's names, per way of receiving", () => {
    expect(mailSlug("Deadline Watch!")).toBe("deadline-watch");
    expect(mailSlug("Ünïcode Bot")).toBe("unicode-bot");
    expect(mailSlug("***")).toBe("bot");
    const off = botMailSettings({}, "onprem");
    expect(botAddressFor(off, "saas", "Clerk", "Acme Legal", "", {})).toBe("clerk.acme-legal@bots.inferazo.com");
    expect(botAddressFor(off, "saas", "Clerk", "acme", "-2", { BOTMAIL_DOMAIN: "bots.example.org" })).toBe(
      "clerk-2.acme@bots.example.org",
    );
    expect(botAddressFor(off, "onprem", "Clerk", "acme")).toBeNull();
    const smtp = botMailSettings({ enabled: true, inbound: "smtp", domain: "Bots.Firm.example" }, "onprem");
    expect(botAddressFor(smtp, "onprem", "Clerk", "acme")).toBe("clerk@bots.firm.example");
    const imap = botMailSettings({ enabled: true, inbound: "imap", mailbox: "bots@firm.example" }, "onprem");
    expect(botAddressFor(imap, "onprem", "Clerk", "acme")).toBe("bots+clerk@firm.example");
  });

  it("the trial receives only through Resend; on-prem never does", () => {
    expect(botMailSettings({ inbound: "imap" }, "saas").inbound).toBe("resend");
    expect(botMailSettings({ inbound: "resend" }, "onprem").inbound).toBe("off");
  });
});

describe("mail rules", () => {
  it("finds addresses in header values", () => {
    expect(addressesIn("Ann <Ann@X.com>, b@y.org; ann@x.com")).toEqual(["ann@x.com", "b@y.org"]);
    expect(addressesIn(["a@b.co", "nothing"])).toEqual(["a@b.co"]);
  });

  it("auto-send list: exact addresses or @domain, nothing looser", () => {
    const list = ["@firm.example", "partner@client.example"];
    expect(autoSendAllowed("Sam@Firm.example", list)).toBe(true);
    expect(autoSendAllowed("partner@client.example", list)).toBe(true);
    expect(autoSendAllowed("other@client.example", list)).toBe(false);
    expect(autoSendAllowed("x@evil-firm.example", list)).toBe(false);
    expect(autoSendAllowed("x@sub.firm.example", list)).toBe(false);
  });

  it("automatic replies, lists and bounces are not answered", () => {
    expect(isAutomatedMail({ "auto-submitted": "auto-replied" }, "a@b.c")).toMatch(/automatic/);
    expect(isAutomatedMail({ "auto-submitted": "no" }, "a@b.c")).toBeNull();
    expect(isAutomatedMail({ precedence: "bulk" }, "a@b.c")).toMatch(/bulk/);
    expect(isAutomatedMail({ "list-id": "<x.y>" }, "a@b.c")).toMatch(/list/);
    expect(isAutomatedMail({}, "MAILER-DAEMON@b.c")).toMatch(/bounce/);
    expect(isAutomatedMail({}, "ann@b.c")).toBeNull();
  });

  it("reply subjects", () => {
    expect(replySubject("Invoice 9")).toBe("Re: Invoice 9");
    expect(replySubject("RE: Invoice 9")).toBe("RE: Invoice 9");
    expect(replySubject("")).toBe("Re: (no subject)");
  });

  it("the internal token depends on the app secret", () => {
    expect(internalMailToken("a")).not.toBe(internalMailToken("b"));
    expect(internalMailToken("a")).toHaveLength(64);
  });
});

describe("Svix (Resend) webhook signatures", () => {
  const secret = `whsec_${Buffer.from("s3cr3t-key-material").toString("base64")}`;
  const body = '{"type":"email.received","data":{"email_id":"e1"}}';
  const now = 1_800_000_000_000;
  const ts = Math.floor(now / 1000);
  it("accepts the right signature, among several", () => {
    const sig = signSvix(secret, "msg_1", ts, body);
    expect(verifySvix(secret, { id: "msg_1", timestamp: String(ts), signature: sig }, body, now)).toBe(true);
    expect(verifySvix(secret, { id: "msg_1", timestamp: String(ts), signature: `v1,AAAA ${sig}` }, body, now)).toBe(
      true,
    );
  });
  it("refuses a changed body, another id, another secret, an old timestamp or no headers", () => {
    const sig = signSvix(secret, "msg_1", ts, body);
    expect(verifySvix(secret, { id: "msg_1", timestamp: String(ts), signature: sig }, `${body} `, now)).toBe(false);
    expect(verifySvix(secret, { id: "msg_2", timestamp: String(ts), signature: sig }, body, now)).toBe(false);
    expect(
      verifySvix(
        `whsec_${Buffer.from("other").toString("base64")}`,
        { id: "msg_1", timestamp: String(ts), signature: sig },
        body,
        now,
      ),
    ).toBe(false);
    expect(verifySvix(secret, { id: "msg_1", timestamp: String(ts), signature: sig }, body, now + 10 * 60_000)).toBe(
      false,
    );
    expect(verifySvix(secret, { id: null, timestamp: null, signature: null }, body, now)).toBe(false);
  });
});
