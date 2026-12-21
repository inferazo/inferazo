import { describe, expect, it } from "vitest";
import { parseFilter } from "../lib/server/scim";

describe("SCIM filters", () => {
  it("reads the eq filters Entra and Okta send", () => {
    expect(parseFilter('userName eq "Ola@Example.com"')).toEqual({ attr: "username", value: "Ola@Example.com" });
    expect(parseFilter('externalId eq "a\\"b"')).toEqual({ attr: "externalid", value: 'a"b' });
    expect(parseFilter('emails[type eq "work"].value eq "x@y.z"')).toEqual({ attr: "emails.value", value: "x@y.z" });
    expect(parseFilter('displayName EQ "Admins"')).toEqual({ attr: "displayname", value: "Admins" });
    expect(parseFilter(null)).toBeNull();
  });

  it("refuses other filters with invalidFilter", () => {
    expect(() => parseFilter('userName sw "o"')).toThrow(/Unsupported filter/);
    expect(() => parseFilter('userName eq "a" or userName eq "b"')).toThrow(/Unsupported filter/);
  });
});
