import { describe, expect, it } from "vitest";
import { botRoleOf, normaliseEditors, withOwnerAndEditors } from "@/lib/server/bot-ownership";

const bot = { createdBy: "u-own", editors: { userIds: ["u-ed"], groupIds: ["g-ed"] } };

describe("members' own bots", () => {
  it("roles: admins manage every bot, then the owner, then the people and groups who can edit it", () => {
    expect(botRoleOf(bot, { userId: "u-x", role: "admin" })).toBe("admin");
    expect(botRoleOf(bot, { userId: "u-own", role: "owner" })).toBe("admin");
    expect(botRoleOf(bot, { userId: "u-own", role: "member" })).toBe("owner");
    expect(botRoleOf(bot, { userId: "u-ed", role: "member" })).toBe("editor");
    expect(botRoleOf(bot, { userId: "u-g", role: "member" }, ["g-ed"])).toBe("editor");
    expect(botRoleOf(bot, { userId: "u-x", role: "member" })).toBeNull();
    expect(botRoleOf({ createdBy: "a", editors: null }, { userId: "u-x", role: "member" })).toBeNull();
  });

  it("the owner and the editors can always use a bot shared with selected people", () => {
    expect(withOwnerAndEditors({ mode: "everyone" }, "u-own", bot.editors)).toEqual({ mode: "everyone" });
    expect(withOwnerAndEditors({ mode: "selected", userIds: ["u-a"] }, "u-own", bot.editors)).toEqual({
      mode: "selected",
      userIds: ["u-a", "u-own", "u-ed"],
      groupIds: ["g-ed"],
    });
    // An owner who is an admin may use every bot already: not added.
    expect(withOwnerAndEditors({ mode: "selected", userIds: ["u-a"] }, null, {})).toEqual({
      mode: "selected",
      userIds: ["u-a"],
      groupIds: [],
    });
  });

  it("editors are ids only, at most 100", () => {
    expect(normaliseEditors(undefined)).toEqual({});
    expect(normaliseEditors({ userIds: ["a", "a", "b"] })).toEqual({ userIds: ["a", "b"] });
    expect(() => normaliseEditors({ userIds: ["bad id"] })).toThrow();
    expect(() => normaliseEditors({ userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) })).toThrow();
    expect(() => normaliseEditors("x")).toThrow();
  });
});
