import { describe, expect, it } from "vitest";
import { groupsOf, roleFromGroups, ssoProviderIdFor, tenantOfProviderId } from "../src/sso";

describe("SSO roles from groups", () => {
  it("reads groups from an array or a string", () => {
    expect(groupsOf(["a", 1, "b"])).toEqual(["a", "b"]);
    expect(groupsOf("a, b c")).toEqual(["a", "b", "c"]);
    expect(groupsOf(undefined)).toEqual([]);
  });

  it("the highest mapped role wins, case-insensitively; otherwise the default role", () => {
    const s = {
      defaultRole: "member" as const,
      groupRoles: [
        { group: "Staff", role: "member" as const },
        { group: "IT-Admins", role: "admin" as const },
      ],
    };
    expect(roleFromGroups(["staff", "it-admins"], s)).toBe("admin");
    expect(roleFromGroups(["staff"], s)).toBe("member");
    expect(roleFromGroups([], { defaultRole: "admin" })).toBe("admin");
    expect(roleFromGroups(["other"], s)).toBe("member");
  });

  it("a provider id names its workspace", () => {
    expect(tenantOfProviderId(ssoProviderIdFor("t-1"))).toBe("t-1");
    expect(tenantOfProviderId("google")).toBeNull();
  });
});
