import { describe, expect, it } from "vitest";
import { deskMay } from "../src/egress.ts";
import { classifyHost, denyProblem, isBrowserService, policyAllows, type SitePolicy } from "../src/hosts.ts";

/**
 * Site policy of agent computers (hosts.ts classifyHost): Inferazo Cloud and installs by default open the public
 * web minus private and internal addresses, our own services and the deny list; an install may switch to a list.
 */
const open: SitePolicy = { open: true, allow: [], deny: ["facebook.com", "*.tiktok.com"], internal: false };

describe("open-web policy", () => {
  it("lets public sites through", () => {
    for (const h of ["example.com", "en.wikipedia.org", "outlook.office.com", "93.184.215.14", "Example.COM."])
      expect(classifyHost(h, open), h).toBe("allowed");
  });

  it("refuses private, loopback, link-local and metadata addresses and internal names", () => {
    for (const h of [
      "10.0.0.5",
      "172.16.3.4",
      "192.168.1.1",
      "127.0.0.1",
      "169.254.169.254",
      "0.0.0.0",
      "intranet",
      "hr.corp",
      "printer.local",
      "nas.lan",
    ])
      expect(policyAllows(h, open), h).toBe(false);
    expect(classifyHost("169.254.169.254", open)).toBe("internal");
    expect(classifyHost("[::1]", open)).toBe("bad");
    expect(classifyHost("fd00::1", open)).toBe("bad");
  });

  it("refuses our own services and the app's host, whatever the settings", () => {
    const p = { ...open, internal: true, infraHosts: ["app.example.org"] };
    for (const h of [
      "localhost",
      "desk-egress",
      "postgres",
      "docker-proxy",
      "app.inferazo.com",
      "metadata.google.internal",
    ])
      expect(classifyHost(h, p), h).toBe("infra");
    expect(classifyHost("app.example.org", p)).toBe("infra");
    expect(classifyHost("example.org", p)).toBe("allowed");
  });

  it("refuses the deny list (exact or *.domain)", () => {
    expect(classifyHost("facebook.com", open)).toBe("denied");
    expect(classifyHost("m.facebook.com", open)).toBe("allowed");
    expect(classifyHost("www.tiktok.com", open)).toBe("denied");
  });

  it("an install that allows internal sites opens them, but never link-local or our services", () => {
    const p = { ...open, internal: true };
    expect(policyAllows("10.0.0.5", p)).toBe(true);
    expect(policyAllows("intranet", p)).toBe(true);
    expect(policyAllows("169.254.169.254", p)).toBe(false);
    expect(policyAllows("localhost", p)).toBe(false);
  });
});

describe("list policy", () => {
  it("opens only the list, still never our services or link-local", () => {
    const p: SitePolicy = {
      open: false,
      allow: ["example.com", "*.corp.example", "localhost", "169.254.169.254"],
      deny: [],
      internal: true,
    };
    expect(classifyHost("example.com", p)).toBe("allowed");
    expect(classifyHost("a.corp.example", p)).toBe("allowed");
    expect(classifyHost("en.wikipedia.org", p)).toBe("not_listed");
    expect(classifyHost("localhost", p)).toBe("infra");
    expect(classifyHost("169.254.169.254", p)).toBe("internal");
  });
});

describe("deny-list entries", () => {
  it("takes site names, *.domains and addresses; refuses too-wide wildcards and junk", () => {
    for (const ok of ["facebook.com", "*.tiktok.com", "10.0.0.5", "intranet"]) expect(denyProblem(ok), ok).toBeNull();
    for (const bad of ["*.com", "not a site", "http://x y"]) expect(denyProblem(bad), bad).not.toBeNull();
  });
});

describe("the egress proxy's check (deskMay)", () => {
  it("follows the desktop's mode", () => {
    expect(deskMay({ allow: [], open: true, deny: [] }, "example.com")).toBe(true);
    expect(deskMay({ allow: [], open: true, deny: ["example.com"] }, "example.com")).toBe(false);
    expect(deskMay({ allow: [], open: true, deny: [] }, "10.0.0.5")).toBe(false);
    expect(deskMay({ allow: [], open: true, deny: [], internal: true }, "10.0.0.5")).toBe(true);
    expect(deskMay({ allow: [], open: true, deny: [] }, "desk-egress")).toBe(false);
    expect(deskMay({ allow: [], open: true, deny: [] }, "app.example.org", ["app.example.org"])).toBe(false);
    expect(deskMay({ allow: ["example.com"] }, "example.com")).toBe(true);
    expect(deskMay({ allow: ["example.com"] }, "example.org")).toBe(false);
  });
});

describe("the browser's own background services", () => {
  it("are recognised by host, and ordinary sites are not", () => {
    for (const h of [
      "edgedl.me.gvt1.com",
      "redirector.gvt1.com",
      "update.googleapis.com",
      "clients2.google.com",
      "safebrowsing.googleapis.com",
      "optimizationguide-pa.googleapis.com",
      "UPDATE.googleapis.com.",
    ])
      expect(isBrowserService(h), h).toBe(true);
    for (const h of ["google.com", "www.google.com", "github.com", "gvt1.com.evil.net", "mygvt1.com", "httpbin.org"])
      expect(isBrowserService(h), h).toBe(false);
  });
});
