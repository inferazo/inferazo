import { readFileSync } from "node:fs";
import { resetConfigCache } from "@inferazo/core";
import { DEFAULT_DOWNLOAD_TYPES, FILE_TYPES } from "@inferazo/desk/file-types";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { afterEach, describe, expect, it } from "vitest";
import { mergeDownloads } from "../lib/server/computer-files";
import { sessionBudgetBytes, sessionQuotaBytes, settingsFrom } from "../lib/server/computer-settings";
import { deskContainerSpec, deskVolumeName, FakeDeskRunner } from "../lib/server/desk";

afterEach(() => {
  delete process.env.INFERAZO_MODE;
  resetConfigCache();
});

describe("computer settings", () => {
  it("defaults: 100 MB files, the common types (no DICOM), trial sites; caps by mode", () => {
    const trial = settingsFrom({}, true);
    expect(trial).toMatchObject({ maxFileMb: 100, allowInternal: false, libraryQuotaGb: 1 });
    // the trial opens the public web (no list); an install opens it too until an admin saves a list
    expect(trial).toMatchObject({ sites: "open", allow: [], deny: [] });
    expect(settingsFrom({ sites: "list", allow: ["example.com"] }, true).sites).toBe("open");
    expect(settingsFrom({ allow: ["example.com"] }, false).sites).toBe("list");
    expect(settingsFrom({}, false).sites).toBe("open");
    expect(
      settingsFrom({ sites: "open", allow: ["example.com"], deny: ["Facebook.com", "*.com"] }, false),
    ).toMatchObject({
      sites: "open",
      deny: ["facebook.com"],
    });
    expect(trial.types).toEqual(DEFAULT_DOWNLOAD_TYPES);
    expect(trial.types).not.toContain("dicom");
    // a stored value over the trial's cap never comes back above it; internal never in the trial
    expect(settingsFrom({ maxFileMb: 20_000, allowInternal: true }, true)).toMatchObject({
      maxFileMb: 500,
      allowInternal: false,
    });
    const onprem = settingsFrom({ maxFileMb: 20_480, allowInternal: true, allow: [], libraryQuotaGb: 5000 }, false);
    expect(onprem).toMatchObject({ maxFileMb: 20_480, allowInternal: true, allow: [], libraryQuotaGb: 5000 });
    expect(settingsFrom({ types: ["pdf", "dicom", "exe"] }, false).types).toEqual(["pdf", "dicom"]);
  });

  it("a session's folder quota and transfer budget follow the largest file", () => {
    expect(sessionQuotaBytes({ maxFileMb: 100 })).toBe(256 * 1024 ** 2);
    expect(sessionQuotaBytes({ maxFileMb: 20_480 })).toBe(40_960 * 1024 ** 2);
    expect(sessionBudgetBytes({ maxFileMb: 500 })).toBe(1000 * 1024 ** 2 + 1024 ** 3);
  });
});

describe("downloads volume on the desk container", () => {
  it("mounts the session's own volume at ~/Downloads (never the tmpfs), passes the limits; the proxy accepts it", () => {
    const vol = deskVolumeName("tenant-a", "session-1");
    expect(vol).toMatch(/^iz-desk-dl-[a-f0-9]{32}$/);
    expect(deskVolumeName("tenant-a", "session-2")).not.toBe(vol);
    const c = deskContainerSpec(
      {
        tenantId: "tenant-a",
        computerId: "pc-1",
        name: "desk",
        downloads: { volume: vol, maxFileBytes: 5e6, types: ["pdf", "zip"], quotaBytes: 1e7 },
      },
      { DESK_NETWORK: "inferazo-desk", DESK_PROXY_URL: "http://desk-egress:3128" },
    );
    expect(c.HostConfig.Mounts).toEqual([{ Type: "volume", Source: vol, Target: "/home/desk/Downloads" }]);
    expect(Object.keys(c.HostConfig.Tmpfs)).toEqual(["/tmp", "/home/desk"]);
    expect(c.Env).toEqual(
      expect.arrayContaining(["DESK_DL_MAX_BYTES=5000000", "DESK_DL_TYPES=pdf,zip", "DESK_DL_QUOTA_BYTES=10000000"]),
    );
    const pol = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/desk:latest",
      DOCKER_PROXY_NETWORKS: "none,inferazo-desk",
      DOCKER_PROXY_DESK_NETWORKS: "none,inferazo-desk",
    });
    expect(() => checkCreate(c, pol)).not.toThrow();
  });
});

describe("deskctl's copy of the file types", () => {
  it("matches file-types.ts (ids, name endings and Content-Types)", () => {
    const py = readFileSync(new URL("../../../infra/desk/deskctl.py", import.meta.url), "utf8");
    const block = /FILE_TYPES = \{([\s\S]*?)\n\}/.exec(py)?.[1] ?? "";
    for (const t of FILE_TYPES) {
      const line = new RegExp(`"${t.id}": \\(\\[([^\\]]*)\\], \\[([^\\]]*)\\]\\)`).exec(block);
      expect(line, t.id).not.toBeNull();
      const list = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      expect(list(line?.[1] ?? ""), t.id).toEqual(t.ext);
      expect(list(line?.[2] ?? ""), t.id).toEqual(t.mime);
    }
    expect([...block.matchAll(/^\s+"(\w+)": \(/gm)].map((m) => m[1])).toEqual(FILE_TYPES.map((t) => t.id));
  });
});

describe("the session's download records", () => {
  it("adds new files, reports finished and refused ones once, and keeps the saved state", () => {
    const a = { name: "a.pdf", size: 10, total: 100, type: "pdf", state: "in_progress" as const, at: 1, url: "u1" };
    let r = mergeDownloads([], [a]);
    expect(r.done).toEqual([]);
    r = mergeDownloads(r.next, [{ ...a, size: 100, state: "completed" }]);
    expect(r.done.map((d) => d.state)).toEqual(["completed"]);
    const saved = r.next.map((d) => ({ ...d, savedId: "lib-1" }));
    r = mergeDownloads(saved, [{ ...a, size: 100, state: "completed" }]);
    expect(r.done).toEqual([]);
    expect(r.next[0]?.savedId).toBe("lib-1");
    r = mergeDownloads(r.next, [
      { name: "x.exe", size: 0, total: null, type: null, state: "blocked", reason: "type", at: 2 },
    ]);
    expect(r.done.map((d) => d.name)).toEqual(["x.exe"]);
  });

  it("the fake desktop keeps the download rules (type, size, folder quota)", async () => {
    const f = new FakeDeskRunner();
    const { containerId } = await f.start({
      tenantId: "t",
      computerId: "c",
      name: "d",
      downloads: { volume: "v", maxFileBytes: 1000, types: ["pdf"], quotaBytes: 1500 },
    });
    const s = await f.session(containerId);
    for (const u of [
      "/files/a.pdf?size=800",
      "/files/b.exe?size=10",
      "/files/c.pdf?size=5000",
      "/files/d.pdf?size=800",
    ])
      await s.call("open_url", { url: `http://demo.inferazo.test${u}` });
    const st = await f.status(containerId, 0);
    expect(st.files.map((x) => [x.name, x.state])).toEqual([
      ["a.pdf", "completed"],
      ["b.exe", "blocked"],
      ["c.pdf", "blocked"],
      ["d.pdf", "blocked"],
    ]);
    let n = 0;
    expect(
      await f.readDownload(containerId, "a.pdf", async (c) => {
        n += c.length;
      }),
    ).toBe(800);
    expect(n).toBe(800);
  });
});
