import { describe, expect, it } from "vitest";
import { pageTitle } from "../lib/page-title";

describe("pageTitle", () => {
  it("uses the page's own title", () => {
    expect(pageTitle("/ask")).toBe("Ask · Inferazo");
    expect(pageTitle("/settings/models")).toBe("Settings: model sources · Inferazo");
    expect(pageTitle("/documents/")).toBe("Documents · Inferazo");
  });
  it("names detail routes by their example sub-page", () => {
    expect(pageTitle("/packs/invoices/8f2a")).toBe("Invoices: review one · Inferazo");
    expect(pageTitle("/ask/bots/room/sales")).toBe("Bots: chat room · Inferazo");
    expect(pageTitle("/connectors/abc")).toBe("Apps · Inferazo");
  });
  it("calls an unknown address not found", () => {
    expect(pageTitle("/nope")).toBe("Page not found · Inferazo");
    expect(pageTitle("/onboarding")).toBe("Create a workspace · Inferazo");
  });
});
