import { describe, expect, it } from "vitest";
import { type DesktopInfo, desktopConnectText, shouldAutoPair } from "../lib/desktop";

const base: DesktopInfo = {
  version: "0.1.0",
  platform: "linux-x86_64",
  server: "https://a.example.com",
  paired: false,
  removed: false,
  connect: { state: "off", routed: 0, message: "" },
  connect_bundled: true,
  this_computer: false,
};

describe("desktop app bridge (lib/desktop.ts)", () => {
  it("pairs by itself once, never after the person removed it, and only when Connect is set up", () => {
    expect(shouldAutoPair(base, true)).toBe(true);
    expect(shouldAutoPair(base, false)).toBe(false);
    expect(shouldAutoPair({ ...base, paired: true }, true)).toBe(false);
    expect(shouldAutoPair({ ...base, removed: true }, true)).toBe(false);
  });

  it("says where Connect stands", () => {
    expect(desktopConnectText(base)).toBe("Not connected yet.");
    expect(desktopConnectText({ ...base, removed: true })).toContain("Removed");
    expect(desktopConnectText({ ...base, paired: true, connect: { state: "online", routed: 7, message: "" } })).toBe(
      "Online now · 7 connections routed",
    );
    expect(
      desktopConnectText({ ...base, paired: true, connect: { state: "not_installed", routed: 0, message: "" } }),
    ).toContain("does not include");
  });
});
