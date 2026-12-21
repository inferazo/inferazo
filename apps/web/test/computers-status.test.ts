import { resetConfigCache } from "@inferazo/core";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { afterEach, describe, expect, it } from "vitest";
import { deskContainerName, deskContainerSpec, FakeDeskRunner } from "../lib/server/desk";
import { runsHere } from "../lib/server/features";
import { parseNvidiaSmi } from "../lib/server/hardware";
import { headline, runProbes } from "../lib/server/status";

afterEach(() => {
  delete process.env.INFERAZO_MODE;
  resetConfigCache();
});

describe("agent computer containers", () => {
  const spec = { tenantId: "tenant-a", computerId: "pc-1", name: "desk-1" };
  it("start locked: no network, read-only root, no capabilities, uid 65534, limits, labelled; the proxy accepts it", () => {
    const c = deskContainerSpec(spec, { DESK_IMAGE: "inferazo/desk:test" });
    const h = c.HostConfig;
    expect(h.NetworkMode).toBe("none");
    expect(h.ReadonlyRootfs).toBe(true);
    expect(h.CapDrop).toEqual(["ALL"]);
    expect(h.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(h.Memory).toBe(1536 * 1024 ** 2);
    expect(h.MemorySwap).toBe(h.Memory);
    expect(h.PidsLimit).toBe(512);
    expect(c.User).toBe("65534:65534");
    expect(c.Labels).toMatchObject({ "inferazo.tenant": "tenant-a", "inferazo.computer": "pc-1" });
    expect(c.Image).toBe("inferazo/desk:test");
    expect(JSON.stringify(c)).not.toMatch(/docker\.sock|Privileged":true|Binds|Mounts/);
    const pol = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/desk:test",
      DOCKER_PROXY_DESK_IMAGES: "inferazo/desk:test",
    });
    expect(() => checkCreate(c, { ...pol, networks: ["none"] })).not.toThrow();
  });

  it("on the desk network: the egress proxy, home page, browser allow-list and recording go in as settings", () => {
    const c = deskContainerSpec(
      {
        ...spec,
        homeUrl: "http://demo.inferazo.test/",
        allow: ["http://demo.inferazo.test"],
        record: true,
        maxSeconds: 360,
      },
      { DESK_NETWORK: "inferazo-desk", DESK_PROXY_URL: "http://desk-egress:3128" },
    );
    expect(c.HostConfig.NetworkMode).toBe("inferazo-desk");
    expect(c.Env).toEqual(
      expect.arrayContaining([
        "DESK_PROXY=http://desk-egress:3128",
        "DESK_HOME_URL=http://demo.inferazo.test/",
        "DESK_ALLOW=http://demo.inferazo.test",
        "DESK_RECORD=1",
        "DESK_MAX_SECONDS=360",
      ]),
    );
    const pol = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/desk:latest",
      DOCKER_PROXY_NETWORKS: "none,inferazo-desk",
      DOCKER_PROXY_DESK_NETWORKS: "none,inferazo-desk",
    });
    expect(() => checkCreate(c, pol)).not.toThrow();
  });

  it("names containers per tenant and computer", () => {
    expect(deskContainerName(spec)).not.toBe(deskContainerName({ ...spec, tenantId: "tenant-b" }));
    expect(deskContainerName(spec)).toMatch(/^iz-desk-[0-9a-f]{16}$/);
  });

  it("the fake runner starts, looks, acts, holds a submit, records and stops", async () => {
    const r = new FakeDeskRunner();
    const { containerId } = await r.start(spec);
    const s = await r.session(containerId);
    await s.call("type", { element: 2, text: "hi" });
    expect((await s.call("screenshot", {})).text).toMatch(/1 actions so far/);
    expect((await s.call("click", { element: 1 })).text).toMatch(/"held":true/);
    expect((await s.call("click", { element: 1, confirmed: true })).text).toMatch(/ok/);
    expect(await r.recording(containerId)).toBeInstanceOf(Buffer);
    await r.stop(containerId);
    expect(await r.running(containerId)).toBe(false);
    await expect(s.call("screenshot", {})).rejects.toThrow(/not running/);
  });

  it("runs on-prem, and on Inferazo Cloud only when the operator switches it on", () => {
    process.env.INFERAZO_MODE = "onprem";
    resetConfigCache();
    expect(runsHere("computers", {})).toBe(true);
    process.env.INFERAZO_MODE = "saas";
    process.env.APP_SECRET = process.env.APP_SECRET ?? "unit-test-secret-unit-test-secret";
    resetConfigCache();
    expect(runsHere("computers", {})).toBe(false);
    expect(runsHere("computers", { COMPUTERS_IN_SAAS: "1" })).toBe(true);
  });
});

describe("status probes", () => {
  const fake: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes("parser")) return Response.json({ ok: true, version: "1.2.0" });
    if (u.includes("broken")) return new Response("no", { status: 500 });
    if (u.includes("slow")) return new Promise(() => {}) as Promise<Response>;
    throw new TypeError("fetch failed");
  };

  it("reports up, down with the reason, and versions", async () => {
    const rows = await runProbes(
      [
        {
          key: "parser",
          label: "Parsing",
          url: "http://parser/health",
          read: (b) => ({ version: (b as any).version }),
        },
        { key: "embedder", label: "Embedder", url: "http://broken/health" },
        { key: "qdrant", label: "Search index", url: "http://gone/" },
      ],
      fake,
    );
    expect(rows.map((r) => r.state)).toEqual(["ok", "down", "down"]);
    expect(rows[0]?.version).toBe("1.2.0");
    expect(rows[1]?.detail).toBe("answered 500");
    expect(rows[2]?.detail).toBe("not reachable");
    expect(headline(rows).text).toBe("Embedder, Search index are not answering");
    expect(headline(rows.slice(0, 1))).toEqual({ ok: true, text: "All services running" });
  });

  it("times out a hung service instead of hanging the page", async () => {
    const t0 = Date.now();
    const [r] = await runProbes(
      [{ key: "m", label: "Model server", url: "http://slow/models" }],
      (async (_u: unknown, init?: RequestInit) =>
        new Promise((_ok, no) =>
          init?.signal?.addEventListener("abort", () => no(Object.assign(new Error("t"), { name: "TimeoutError" }))),
        )) as typeof fetch,
      200,
    );
    expect(r?.state).toBe("down");
    expect(r?.detail).toMatch(/no answer/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("reads nvidia-smi's CSV", () => {
    expect(parseNvidiaSmi("NVIDIA A40, 46068, 39620, 71, 570.86\nTesla P40, 24576, 0, [N/A], 535.1\n")).toEqual([
      { name: "NVIDIA A40", memoryTotalMb: 46068, memoryUsedMb: 39620, utilizationPct: 71, driver: "570.86" },
      { name: "Tesla P40", memoryTotalMb: 24576, memoryUsedMb: 0, utilizationPct: null, driver: "535.1" },
    ]);
  });
});
