import { execFile } from "node:child_process";
import net from "node:net";
import type { Launcher, LaunchRequest, MakeFs } from "./vms.ts";

/**
 * The root helper (infra/desk-host/vmctl.py, socket-activated by systemd, one root process per request). The desk
 * host itself has no root: booting a VM (the jailer, a tap device, chowning a home image to the VM's uid) is asked
 * for here, one JSON line each way, and the helper checks every field again and computes every path itself.
 */
export class VmctlLauncher implements Launcher {
  constructor(private readonly socketPath: string) {}

  private call<T>(req: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const s = net.createConnection(this.socketPath);
      let got = "";
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error("the VM helper did not answer"));
      }, timeoutMs);
      s.on("connect", () => s.write(`${JSON.stringify(req)}\n`));
      s.on("data", (c: Buffer) => {
        got += c.toString("utf8");
        const nl = got.indexOf("\n");
        if (nl < 0) return;
        clearTimeout(timer);
        s.destroy();
        try {
          const j = JSON.parse(got.slice(0, nl)) as T & { ok?: boolean; error?: string };
          if (j.ok === false) reject(new Error(j.error ?? "the VM helper refused"));
          else resolve(j);
        } catch {
          reject(new Error("the VM helper's answer is not JSON"));
        }
      });
      s.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  async start(r: LaunchRequest) {
    return this.call<{ vsock: string }>({ op: "start", ...r }, 90_000);
  }
  async stop(slot: number, id: string) {
    await this.call({ op: "stop", slot, id });
  }
  async running(slot: number, id: string) {
    return (await this.call<{ running: boolean }>({ op: "status", slot, id }, 10_000)).running === true;
  }
  /** Stop every desktop VM (the desk host starts with none: a VM left from a crash is not in use). */
  async reset() {
    await this.call({ op: "reset" }, 120_000);
  }
  async check() {
    return (await this.call<{ indicators: string[] }>({ op: "check" }, 30_000)).indicators ?? [];
  }
}

/** mkfs.ext4 as this user: the image's root directory belongs to the desktop's uid 65534. */
export const mkfsExt4: MakeFs = (file, label) =>
  new Promise((resolve, reject) =>
    execFile(
      "/usr/sbin/mkfs.ext4",
      ["-q", "-F", "-L", label, "-m", "0", "-E", "root_owner=65534:65534", file],
      { timeout: 60_000 },
      (e) => (e ? reject(e) : resolve()),
    ),
  );
