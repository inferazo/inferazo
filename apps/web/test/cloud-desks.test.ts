import { describe, expect, it } from "vitest";
import { cloudContainerId, parseCloudContainer } from "../lib/server/cloud-desks/client";
import { cloudComputerId, planHasCloudDesks, siteFloor } from "../lib/server/cloud-desks/host";

describe("cloud desktops", () => {
  it("our floors hold whatever the install allows", () => {
    for (const h of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "intranet", "printer.local"])
      expect(siteFloor(h), h).not.toBeNull();
    for (const h of ["example.com", "news.bbc.co.uk", "93.184.216.34"]) expect(siteFloor(h), h).toBeNull();
  });

  it("container ids carry the install workspace and the cloud's desk id, nothing else parses", () => {
    const id = cloudContainerId("t-1", "0b7c7c7e-5a1e-4b8e-9a7f-1d2c3b4a5e6f");
    expect(parseCloudContainer(id)).toEqual({ tenantId: "t-1", deskId: "0b7c7c7e-5a1e-4b8e-9a7f-1d2c3b4a5e6f" });
    expect(parseCloudContainer("iz-desk-abc")).toBeNull();
    expect(parseCloudContainer("cloud:t-1:../../etc")).toBeNull();
  });

  it("one home per linked server and computer; plans that include cloud desktops", () => {
    expect(cloudComputerId("link-a", "iz-desk-home-1")).not.toBe(cloudComputerId("link-b", "iz-desk-home-1"));
    expect(cloudComputerId("link-a", "iz-desk-home-1")).toMatch(/^cd-[0-9a-f]{24}$/);
    expect(planHasCloudDesks("desktops")).toBe(true);
    expect(planHasCloudDesks("pro")).toBe(true);
    expect(planHasCloudDesks("trial")).toBe(false);
  });
});
