import { describe, expect, it } from "vitest";
import { hashLinkToken, hashPassword, onReportAllowList, passwordMatches, titleFrom } from "../src/pages";

describe("pages", () => {
  it("hashes link passwords with a salt and checks them", () => {
    const h = hashPassword("open sesame");
    expect(h).not.toContain("open sesame");
    expect(hashPassword("open sesame")).not.toBe(h);
    expect(passwordMatches("open sesame", h)).toBe(true);
    expect(passwordMatches("open sesamE", h)).toBe(false);
    expect(passwordMatches("x", "garbage")).toBe(false);
  });

  it("stores only a token's hash", () => {
    expect(hashLinkToken("abc")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashLinkToken("abc")).not.toBe(hashLinkToken("abd"));
  });

  it("matches outside addresses against the allow-list", () => {
    const allow = ["ana@client.example", "@accountants.example"];
    expect(onReportAllowList("Ana@Client.example", allow)).toBe(true);
    expect(onReportAllowList("bob@accountants.example", allow)).toBe(true);
    expect(onReportAllowList("bob@client.example", allow)).toBe(false);
    expect(onReportAllowList("eve@evil-accountants.example", allow)).toBe(false);
    expect(onReportAllowList("x@sub.accountants.example", allow)).toBe(false);
  });

  it("titles a report from its first line", () => {
    expect(titleFrom("## **Weekly** overdue invoices\n\nbody")).toBe("Weekly overdue invoices");
    expect(titleFrom("", "Fallback")).toBe("Fallback");
  });
});
