import { appendFileSync } from "node:fs";

/**
 * Abnormal desktop behaviour, for the admin page (Admin → Status → Bot computers' host) and the journal.
 *
 *   escape    a host-side escape indicator from the root helper (a process of a VM's uid outside its jail, a file
 *             of a VM's uid outside its jail, a VMM whose root is not its chroot): treat as an incident
 *   protocol  a desktop broke the vsock protocol (bad frame, oversized line): a compromised guest probing the host
 *   process   the guest reported an unexpected root process (best effort: a compromised guest can lie)
 *   vm_exit   a VM ended while its desktop was in use (crash, guest panic, out of memory)
 *   crash_loop the same bot computer's VM ended 3 times in 10 minutes
 *   refused   the desk host refused a request (bad token, replay, unknown desktop): someone else on the socket
 */
export type AlertKind = "escape" | "protocol" | "process" | "vm_exit" | "crash_loop" | "refused";

export interface Alert {
  at: string;
  level: "critical" | "warning";
  kind: AlertKind;
  deskId?: string;
  tenantId?: string;
  detail: string;
}

const LEVEL: Record<AlertKind, Alert["level"]> = {
  escape: "critical",
  protocol: "critical",
  process: "warning",
  vm_exit: "warning",
  crash_loop: "critical",
  refused: "warning",
};

export class Alerts {
  private list: Alert[] = [];
  private exits = new Map<string, number[]>();
  constructor(
    private readonly file?: string,
    private readonly max = 500,
  ) {}

  raise(kind: AlertKind, detail: string, o: { deskId?: string; tenantId?: string } = {}): Alert {
    const a: Alert = { at: new Date().toISOString(), level: LEVEL[kind], kind, detail: detail.slice(0, 500), ...o };
    this.list.push(a);
    if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max);
    // The journal keeps every alert; a critical one is loud on purpose.
    console.error(JSON.stringify({ tenant_id: o.tenantId ?? "-", service: "desk-host", msg: "desk alert", ...a }));
    if (this.file)
      try {
        appendFileSync(this.file, `${JSON.stringify(a)}\n`, { mode: 0o640 });
      } catch {}
    return a;
  }

  /** A VM ended while in use: a vm_exit, and a crash_loop on the third in 10 minutes for the same computer. */
  vmExit(key: string, detail: string, o: { deskId?: string; tenantId?: string }) {
    this.raise("vm_exit", detail, o);
    const now = Date.now();
    const recent = (this.exits.get(key) ?? []).filter((t) => now - t < 10 * 60_000);
    recent.push(now);
    this.exits.set(key, recent);
    if (recent.length >= 3) {
      this.raise("crash_loop", `${recent.length} VM exits in 10 minutes for one bot computer`, o);
      this.exits.set(key, []);
    }
  }

  recent(since?: string): Alert[] {
    return since ? this.list.filter((a) => a.at > since) : [...this.list];
  }
}

/** Root processes a desktop VM is expected to have (besides kernel threads): its init and the vsock agent. */
const ROOT_OK = new Set(["izdesk-init", "bash", "python3", "desk-agent"]);

/**
 * The guest's process list (from the agent; untrusted) → the unexpected ones: a root process that is not the init
 * or the agent and not a kernel thread, or a known tool for getting out (a shell or netcat as root, a debugger).
 */
export function unexpectedProcesses(
  procs: { pid: number; uid: number; comm: string; ppid?: number }[],
  agentPid?: number,
): string[] {
  const out: string[] = [];
  for (const p of procs) {
    if (p.uid !== 0) {
      if (/^(gdb|strace|ltrace|nc|ncat|nmap|insmod|modprobe|kexec)$/.test(p.comm)) out.push(`${p.comm} (uid ${p.uid})`);
      continue;
    }
    if (p.ppid === 0 || p.ppid === 2) continue; // kernel threads
    if (p.pid === 1 || ROOT_OK.has(p.comm)) continue;
    if (agentPid && p.ppid === agentPid) continue; // a child between fork and dropping to the desk user
    out.push(`${p.comm} as root (pid ${p.pid})`);
  }
  return out;
}
