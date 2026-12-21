import { describe, expect, it } from "vitest";
import { cleanDomains, cleanSettings } from "../lib/server/sso";

describe("SSO settings checks", () => {
  it("domains: lower-cased, de-duplicated, real domains only", () => {
    expect(cleanDomains("Example.com, @example.com example.co.uk")).toEqual(["example.com", "example.co.uk"]);
    expect(() => cleanDomains("")).toThrow(/at least one/);
    expect(() => cleanDomains("not a domain!")).toThrow(/not a domain/);
  });

  it("settings: roles are member or admin, mappings without a group dropped", () => {
    expect(
      cleanSettings({
        defaultRole: "owner" as never,
        groupRoles: [
          { group: " Admins ", role: "admin" },
          { group: "", role: "admin" },
        ],
      }),
    ).toEqual({
      defaultRole: "member",
      groupsClaim: "groups",
      groupRoles: [{ group: "Admins", role: "admin" }],
      requireSso: false,
      breakGlassUserId: null,
      strongAuthForAdmins: false,
    });
    expect(() => cleanSettings({ groupsClaim: "bad claim" })).toThrow(/odd characters/);
  });
});
