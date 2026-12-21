import { loadCatalog } from "@inferazo/gateway";
import { describe, expect, it } from "vitest";
import { APP_CARDS, APP_CATEGORIES, cardFor, searchApps } from "../lib/apps-catalog";
import { appDataLabel } from "../lib/privacy";
import { cardAvailability } from "../lib/server/apps";

describe("the Apps catalog", () => {
  it("covers every category; ids are unique", () => {
    for (const c of APP_CATEGORIES)
      expect(
        APP_CARDS.some((a) => a.category === c),
        c,
      ).toBe(true);
    expect(new Set(APP_CARDS.map((a) => a.id)).size).toBe(APP_CARDS.length);
  });

  it("an open-source server card is a vetted catalog.json entry with the same OSI licence", () => {
    const catalog = loadCatalog();
    for (const a of APP_CARDS.filter((x) => x.how === "oss")) {
      const ids = a.kinds.filter((k) => k.startsWith("external:")).map((k) => k.slice(9));
      expect(ids.length, a.id).toBeGreaterThan(0);
      for (const id of ids) {
        const e = catalog.find((x) => x.id === id);
        expect(e, id).toBeDefined();
        expect(e!.licence).toBe(a.licence);
        expect(e!.repo).toBe(a.repo);
      }
    }
  });

  it("planned cards connect nothing; connectable ones have somewhere to go", () => {
    for (const a of APP_CARDS) {
      if (a.how === "planned") {
        expect(a.kinds, a.id).toEqual([]);
        expect(a.note, a.id).toBeTruthy();
      } else expect(a.connectHref, a.id).toBeTruthy();
    }
  });

  it("finds a connector's card, external ones by catalog id", () => {
    expect(cardFor({ kind: "gmail" })?.id).toBe("google");
    expect(cardFor({ kind: "external", config: { catalogId: "xero" } })?.id).toBe("xero");
    expect(cardFor({ kind: "custom_mcp" })).toBeUndefined();
    expect(searchApps("invoices").map((a) => a.id)).toEqual(expect.arrayContaining(["quickbooks", "xero"]));
  });

  it("labels where data goes", () => {
    expect(appDataLabel("saas", "Xero", true)).toMatch(/^What bots read or send with Xero .*Xero's own servers/);
    expect(appDataLabel("onprem", "Xero", true)).toMatch(/directly with your office's own keys/);
    expect(appDataLabel("onprem", "Folder", false)).toBe("Stays on your network.");
  });
  it("in the trial, apps that run with the office's own keys say On your own server instead of Connect", () => {
    const card = (id: string) => APP_CARDS.find((c) => c.id === id)!;
    const twenty = cardAvailability(card("twenty"), "saas", {});
    expect(twenty.available).toBe(false);
    expect(twenty.offReason).toMatch(/^Runs on your own server/);
    expect(cardAvailability(card("twenty"), "onprem", {}).available).toBe(true);
    expect(cardAvailability(card("twenty"), "saas", { GATEWAY_EXTERNAL_IN_SAAS: "1" }).available).toBe(true);
    expect(cardAvailability(card("google"), "saas", {}).available).toBe(true);
    // A folder on the server: our own shared-folder connector is off in the trial, and so is its MCP alternative.
    expect(cardAvailability(card("folder"), "saas", {}).available).toBe(false);
  });
});
