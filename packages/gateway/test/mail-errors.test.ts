import { describe, expect, it } from "vitest";
import { mailServerError } from "../src/connectors/imap-mail";

describe("mail server errors in plain words", () => {
  const plain = (e: unknown) => mailServerError(e, "mail.firm.example", 993, "IMAP").message;

  it("names a self-signed certificate instead of Node's --use-system-ca hint", () => {
    const e = Object.assign(
      new Error(
        "self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca",
      ),
      { code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
    );
    expect(plain(e)).toMatch(/IMAP server mail\.firm\.example:993 uses a self-signed certificate/);
    expect(plain(e)).not.toMatch(/Node\.js/);
  });

  it("covers expired, wrong-name, refused, unknown host, timeout and bad password", () => {
    expect(plain(Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }))).toMatch(/expired/);
    expect(plain(Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }))).toMatch(/different name/);
    expect(plain(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toMatch(
      /refused the connection/,
    );
    expect(plain(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }))).toMatch(/was not found/);
    expect(plain(Object.assign(new Error("Connection timed out"), { code: "ETIMEOUT" }))).toMatch(
      /did not answer in time/,
    );
    expect(plain(Object.assign(new Error("Command failed"), { authenticationFailed: true }))).toMatch(
      /refused the sign-in/,
    );
  });

  it("passes anything else through unchanged", () => {
    expect(plain(new Error("Mailbox INBOX does not exist"))).toBe("Mailbox INBOX does not exist");
  });
});
