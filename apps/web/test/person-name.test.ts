import { describe, expect, it } from "vitest";
import { personName } from "@/lib/server/context";

describe("personName (what a person's messages, tasks and documents show)", () => {
  it("uses the name set on the Profile", () => {
    expect(personName({ name: "  Sam Lee ", email: "sam@example.com" })).toBe("Sam Lee");
  });
  it("falls back to the email's local part, without a +tag, never the whole address", () => {
    expect(personName({ name: "", email: "sam+demo@example.com" })).toBe("sam");
    expect(personName({ name: null, email: "ops@example.com" })).toBe("ops");
    expect(personName({ email: "ops@example.com" })).not.toContain("@");
  });
});
