import { describe, expect, it } from "vitest";
import { passkeyRelyingParty } from "../src/auth";

describe("passkey relying party", () => {
  it("is the app's host name", () => {
    expect(passkeyRelyingParty("https://app.inferazo.com")).toEqual({
      rpID: "app.inferazo.com",
      origin: "https://app.inferazo.com",
    });
    expect(passkeyRelyingParty("https://ai.firm.example:8443")).toEqual({
      rpID: "ai.firm.example",
      origin: "https://ai.firm.example:8443",
    });
  });

  it("an IP loopback address uses localhost on the same port (browsers refuse IP relying parties)", () => {
    expect(passkeyRelyingParty("http://127.0.0.1:3902")).toEqual({
      rpID: "localhost",
      origin: "http://localhost:3902",
    });
  });
});
