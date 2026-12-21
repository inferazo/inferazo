import { describe, expect, it } from "vitest";
import { signView, verifyView, viewKey } from "../src/token.ts";

const key = viewKey({ APP_SECRET: "test-secret-test-secret-test-secret" });
const claims = { t: "tenant-a", c: "pc-1", k: "iz-desk-0123456789abcdef", v: true, e: Date.now() + 60_000 };

describe("desk view tokens", () => {
  it("round-trips and is bound to the key", () => {
    const tok = signView(claims, key);
    expect(verifyView(tok, key)).toEqual(claims);
    expect(verifyView(tok, viewKey({ APP_SECRET: "another-secret-another-secret-xx" }))).toBeNull();
    expect(viewKey({ DESK_VIEW_SECRET: "x", APP_SECRET: "y" })).not.toEqual(viewKey({ APP_SECRET: "y" }));
  });

  it("rejects edits, expiry and unsafe container names", () => {
    const tok = signView(claims, key);
    const [body, sig] = tok.split(".");
    const edited = Buffer.from(JSON.stringify({ ...claims, t: "tenant-b" })).toString("base64url");
    expect(verifyView(`${edited}.${sig}`, key)).toBeNull();
    expect(verifyView(`${body}.x${sig}`, key)).toBeNull();
    expect(verifyView(signView({ ...claims, e: Date.now() - 1 }, key), key)).toBeNull();
    expect(verifyView(signView({ ...claims, k: "x; rm -rf /" }, key), key)).toBeNull();
    expect(verifyView("garbage", key)).toBeNull();
  });
});
