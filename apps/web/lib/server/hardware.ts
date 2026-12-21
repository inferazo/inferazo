import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Gpu {
  name: string;
  memoryTotalMb: number;
  memoryUsedMb: number;
  utilizationPct: number | null;
  driver: string | null;
}

export interface Hardware {
  cpus: number;
  cpuModel: string;
  ramTotalMb: number;
  ramFreeMb: number;
  diskTotalGb: number | null;
  diskFreeGb: number | null;
  gpus: Gpu[];
  /** Why there is no GPU list: no nvidia-smi, or it failed. */
  gpuNote: string | null;
}

/**
 * Parse `nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,driver_version --format=csv,noheader,nounits`.
 */
export function parseNvidiaSmi(out: string): Gpu[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name = "", total = "", used = "", util = "", driver = ""] = l.split(",").map((x) => x.trim());
      const n = (v: string) => (Number.isFinite(Number(v)) && v !== "" ? Number(v) : null);
      return {
        name,
        memoryTotalMb: n(total) ?? 0,
        memoryUsedMb: n(used) ?? 0,
        utilizationPct: n(util),
        driver: driver || null,
      };
    })
    .filter((g) => g.name);
}

/** GPUs through nvidia-smi (NVIDIA_SMI overrides the path; absent on Macs and CPU servers). */
export async function detectGpus(): Promise<{ gpus: Gpu[]; note: string | null }> {
  const bin = process.env.NVIDIA_SMI ?? "nvidia-smi";
  try {
    const { stdout } = await run(
      bin,
      ["--query-gpu=name,memory.total,memory.used,utilization.gpu,driver_version", "--format=csv,noheader,nounits"],
      { timeout: 5000 },
    );
    const gpus = parseNvidiaSmi(stdout);
    return { gpus, note: gpus.length ? null : "The NVIDIA driver is installed but reports no graphics card." };
  } catch {
    return { gpus: [], note: "No NVIDIA graphics card is visible to Inferazo on this server." };
  }
}

/** This machine's CPU, memory, disk (of dir) and GPUs. Host details: show them only on-prem. */
export async function detectHardware(dir = process.env.STORAGE_DIR ?? "."): Promise<Hardware> {
  let diskTotalGb: number | null = null;
  let diskFreeGb: number | null = null;
  try {
    const s = await statfs(dir);
    diskTotalGb = Math.round((s.blocks * s.bsize) / 1e9);
    diskFreeGb = Math.round((s.bavail * s.bsize) / 1e9);
  } catch {}
  const { gpus, note } = await detectGpus();
  return {
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    ramTotalMb: Math.round(os.totalmem() / 1e6),
    ramFreeMb: Math.round(os.freemem() / 1e6),
    diskTotalGb,
    diskFreeGb,
    gpus,
    gpuNote: note,
  };
}
