import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  botComputerName,
  homeOverCap,
  planSlot,
  presenceOf,
  runtimeLimits,
  snapshotDue,
  trimSnapshots,
} from "../lib/server/computer-runtime";
import { settingsFrom } from "../lib/server/computer-settings";
import { deskHomeName, FakeDeskRunner } from "../lib/server/desk";
import { sendVerdict, utcDay } from "../lib/server/send-limits";

const at = (min: number) => new Date(Date.UTC(2026, 11, 18, 12, min)).toISOString();
const snap = (min: number) => ({ key: `k${min}`, bytes: 10, at: at(min), sessionId: null });

describe("bot computers: limits by mode", () => {
  it("Inferazo Cloud is short and small, an install longer and bigger; env overrides", () => {
    expect(runtimeLimits({}, "saas")).toMatchObject({
      seconds: 600,
      maxSteps: 60,
      maxRunning: 2,
      homeCapBytes: 1024 ** 3,
      staleDays: 14,
      snapshotsKept: 3,
    });
    expect(runtimeLimits({}, "onprem")).toMatchObject({ seconds: 1800, maxSteps: 150, maxRunning: 4, staleDays: 0 });
    expect(
      runtimeLimits(
        { COMPUTERS_MAX_RUNNING: "6", COMPUTER_SESSION_SECONDS: "900", COMPUTER_SESSION_MAX_STEPS: "x" },
        "onprem",
      ),
    ).toMatchObject({ maxRunning: 6, seconds: 900, maxSteps: 150 });
    // never zero desktops
    expect(runtimeLimits({ COMPUTERS_MAX_RUNNING: "0" }, "saas").maxRunning).toBe(1);
  });

  it("a home over its cap stops new tasks until Reset or Update", () => {
    expect(homeOverCap(2e9, 1024 ** 3)).toBe(true);
    expect(homeOverCap(1e6, 1024 ** 3)).toBe(false);
    expect(homeOverCap(null, 1024 ** 3)).toBe(false);
    expect(homeOverCap(5e12, 0)).toBe(false);
  });

  it("names: one computer and one home volume per bot", () => {
    expect(botComputerName("0b9f-12ab-cd34-ef56")).toBe("Bot computer 0b9f12abcd34");
    expect(deskHomeName("t1", "pc1")).toMatch(/^iz-desk-home-[a-f0-9]{32}$/);
    expect(deskHomeName("t1", "pc1")).not.toBe(deskHomeName("t2", "pc1"));
  });
});

describe("server slots", () => {
  const d = (tenantId: string, id: string, status: string, min: number) => ({
    tenantId,
    id,
    status,
    updatedAt: new Date(Date.UTC(2026, 11, 18, 12, min)),
  });

  it("a free slot is taken; a full server waits; idle desktops make room, the oldest first", () => {
    expect(planSlot([], [], 2, "t:a")).toEqual({ ok: true, evict: [] });
    expect(planSlot([d("t", "b", "running", 1), d("u", "c", "running", 2)], [], 2, "t:a").ok).toBe(false);
    expect(planSlot([d("t", "b", "running", 1)], ["u:c"], 2, "t:a").ok).toBe(false);
    expect(planSlot([d("t", "b", "idle", 1), d("u", "c", "idle", 0)], [], 2, "t:a")).toEqual({
      ok: true,
      evict: ["u:c"],
    });
    // the computer's own idle desktop is reused, not counted
    expect(planSlot([d("t", "a", "idle", 1), d("u", "c", "running", 0)], [], 2, "t:a")).toEqual({
      ok: true,
      evict: [],
    });
    // a claimed idle desktop is about to work: it is not evicted
    expect(planSlot([d("u", "c", "idle", 0)], ["u:c"], 1, "t:a").ok).toBe(false);
  });
});

describe("snapshots", () => {
  it("keeps the newest N and takes one at most every few minutes", () => {
    const [keep, drop] = trimSnapshots([snap(1), snap(30), snap(10), snap(20)], 3);
    expect(keep.map((s) => s.key)).toEqual(["k30", "k20", "k10"]);
    expect(drop.map((s) => s.key)).toEqual(["k1"]);
    expect(snapshotDue([], 15)).toBe(true);
    expect(snapshotDue([snap(30)], 15, Date.parse(at(40)))).toBe(false);
    expect(snapshotDue([snap(30)], 15, Date.parse(at(45)))).toBe(true);
  });
});

describe("presence (Grok Bot's Awake / Asleep)", () => {
  it("follows the computer and the task", () => {
    expect(presenceOf("running")).toBe("online");
    expect(presenceOf("idle")).toBe("online");
    expect(presenceOf("stopped")).toBe("offline");
    expect(presenceOf(null)).toBe("offline");
    expect(presenceOf("stopped", "starting")).toBe("waking");
  });
});

describe("the fake desktop keeps a home", () => {
  it("installed apps and files stay between desktops; restore and clean-apps work", async () => {
    const f = new FakeDeskRunner();
    const home = deskHomeName("t", "c");
    const spec = { tenantId: "t", computerId: "c", name: "d", home: { volume: home, profile: false } };
    await expect(f.start(spec)).rejects.toThrow(/does not exist/);
    await f.ensureHome("t", home, 0);
    const a = await f.start(spec);
    const run = (id: string, cmd: string) => f.runCommand(id, { cmd, cwd: "/tmp/term", timeoutS: 10 }, () => {});
    await run(a.containerId, "pip install requests");
    const chunks: Buffer[] = [];
    await f.homeSnapshot(a.containerId, async (c) => {
      chunks.push(c);
    });
    await f.stop(a.containerId);
    const b = await f.start(spec);
    await run(b.containerId, "fallocate -l 2000000000 big");
    expect(f.homes.get(home)).toMatchObject({ starts: 2, apps: 1 });
    expect(homeOverCap(await f.homeSize(b.containerId), 1024 ** 3)).toBe(true);
    await f.homeCleanApps(b.containerId);
    expect(f.homes.get(home)?.apps).toBe(0);
    await f.homeRestore(
      b.containerId,
      (async function* () {
        yield* chunks;
      })(),
    );
    expect(f.homes.get(home)).toMatchObject({ starts: 1, apps: 1, bytes: 4096 });
  });
});

// deskctl (in the desktop image, Python 3.13) snapshots and restores a home; runs where python3 has tarfile's data
// filter (3.12+).
const py = spawnSync("python3", ["-c", "import tarfile; tarfile.data_filter"], { encoding: "utf8" });
describe.skipIf(py.status !== 0)("deskctl home snapshots", () => {
  const deskctl = path.resolve(__dirname, "../../../infra/desk/deskctl.py");
  const run = (home: string, cmd: string, input?: Buffer) =>
    spawnSync("python3", [deskctl, cmd], { env: { ...process.env, DESK_HOME_DIR: home }, input });

  it("round-trips files without caches, locks, downloads or links out of the home; clean-apps removes ~/.local", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "desk-home-"));
    const put = (p: string, s: string) => {
      mkdirSync(path.dirname(path.join(home, p)), { recursive: true });
      writeFileSync(path.join(home, p), s);
    };
    put("notes.txt", "keep me");
    put(".config/chromium/Default/Cookies", "cookies");
    put(".config/chromium/SingletonLock", "lock");
    put(".config/chromium/Default/Cache/x", "cache");
    put(".local/lib/python3/site-packages/requests/__init__.py", "x");
    put("Downloads/report.pdf", "pdf");
    symlinkSync("/etc/passwd", path.join(home, "passwd"));
    const snap = run(home, "home-snapshot");
    expect(snap.status).toBe(0);
    expect(Number(run(home, "home-size").stdout.toString())).toBeGreaterThan(0);
    put("notes.txt", "changed");
    put("new.txt", "made after the snapshot");
    put("Downloads/later.pdf", "pdf2");
    expect(run(home, "home-restore", snap.stdout).status).toBe(0);
    expect(readFileSync(path.join(home, "notes.txt"), "utf8")).toBe("keep me");
    expect(existsSync(path.join(home, "new.txt"))).toBe(false);
    expect(existsSync(path.join(home, ".config/chromium/Default/Cookies"))).toBe(true);
    expect(existsSync(path.join(home, ".config/chromium/SingletonLock"))).toBe(false);
    expect(existsSync(path.join(home, ".config/chromium/Default/Cache/x"))).toBe(false);
    expect(existsSync(path.join(home, "passwd"))).toBe(false);
    // the session's downloads are their own volume: a restore leaves them alone
    expect(existsSync(path.join(home, "Downloads/later.pdf"))).toBe(true);
    expect(run(home, "home-clean-apps").status).toBe(0);
    expect(existsSync(path.join(home, ".local"))).toBe(false);
    expect(existsSync(path.join(home, "notes.txt"))).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });
});

describe("sending limits and pace", () => {
  it("defaults by mode; an admin may lower the trial's, not raise them", () => {
    expect(settingsFrom({}, true)).toMatchObject({ sendsPerDay: 10, sendsPerTargetDay: 3, pagesPerSiteMinute: 10 });
    expect(settingsFrom({}, false)).toMatchObject({ sendsPerDay: 40, sendsPerTargetDay: 3, pagesPerSiteMinute: 20 });
    expect(settingsFrom({ sendsPerDay: 500 }, true).sendsPerDay).toBe(10);
    expect(settingsFrom({ sendsPerDay: 5 }, true).sendsPerDay).toBe(5);
    expect(settingsFrom({ sendsPerDay: 5000, pagesPerSiteMinute: 0 }, false)).toMatchObject({
      sendsPerDay: 1000,
      pagesPerSiteMinute: 20,
    });
  });

  it("refuses past the bot's day, then past one target's day, with a plain message", () => {
    const w = { botName: "Helper", target: "forum.example/t/1", channel: "computer" };
    const lim = { perDay: 40, perTargetDay: 3 };
    expect(sendVerdict({ total: 39, toTarget: 2 }, lim, w)).toBeNull();
    expect(sendVerdict({ total: 40, toTarget: 0 }, lim, w)).toMatchObject({ scope: "bot" });
    expect(sendVerdict({ total: 40, toTarget: 0 }, lim, w)?.message).toMatch(/40 sends a day through its computer/);
    expect(sendVerdict({ total: 5, toTarget: 3 }, lim, w)).toMatchObject({ scope: "target" });
    expect(sendVerdict({ total: 5, toTarget: 3 }, lim, w)?.message).toMatch(/forum\.example\/t\/1/);
    expect(utcDay(Date.UTC(2026, 11, 18, 23, 59))).toBe("2026-12-18");
  });
});
