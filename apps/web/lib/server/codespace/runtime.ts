import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { dockerSocket } from "@inferazo/bots/docker";
import { type EgressDecision, startEgress } from "./egress";
import { FakeWorkspace } from "./fake";
import { previewBase, previewRegistry } from "./preview";
import { DockerWorkspace, type ProjectDirs, prepareDirs, type Workspace, type WorkspaceRef } from "./sandbox";
import { codespaceDir } from "./snapshots";

/**
 * The web process's view of running workspaces (one per active project): the preview key, the egress proxy on the
 * project's socket and its allow-list state, the task running in it, and when it was last used. Workspaces stop after
 * CODE_WS_IDLE_MINUTES (15) without use and no task running. The list is also written to <codespace>/active.json so
 * a restarted web process picks running workspaces up again (or stops them).
 *
 * Live updates for the page (agent steps, thinking line, file changes, preview state) go through `bus` to the
 * project's server-sent-event stream.
 */
export interface Running {
  tenantId: string;
  projectId: string;
  dirs: ProjectDirs;
  key: string;
  port: number;
  stripBase: boolean;
  lastActive: number;
  /** Package registries open until this time (setup, or a turn right after an approval). */
  registryOpenUntil: number;
  extraHosts: string[];
  /** Refusals during the current task (network approvals are asked from these). */
  refused: EgressDecision[];
  task: { id: string; abort: AbortController } | null;
  /** Dependencies installed and the preview started (tasks wait for it). */
  ready?: Promise<void>;
  closeEgress?: () => Promise<void>;
}

export type BusEvent = Record<string, unknown> & { type: string };
type Listener = (e: BusEvent) => void;

interface State {
  running: Map<string, Running>;
  listeners: Map<string, Set<Listener>>;
  sweeper?: NodeJS.Timeout;
  workspace?: Workspace;
  loaded?: Promise<void>;
}
const G = globalThis as unknown as { __izCodespace?: State };
function state(): State {
  if (!G.__izCodespace) G.__izCodespace = { running: new Map(), listeners: new Map() };
  return G.__izCodespace;
}

export const bus = {
  on(projectId: string, fn: Listener): () => void {
    const s = state();
    let set = s.listeners.get(projectId);
    if (!set) {
      set = new Set();
      s.listeners.set(projectId, set);
    }
    set.add(fn);
    return () => set?.delete(fn);
  },
  emit(projectId: string, e: BusEvent) {
    for (const fn of state().listeners.get(projectId) ?? []) {
      try {
        fn(e);
      } catch {}
    }
  },
};

export function workspace(env: Record<string, string | undefined> = process.env): Workspace {
  const s = state();
  if (!s.workspace) {
    s.workspace =
      env.CODE_WS_RUNNER === "fake"
        ? new FakeWorkspace()
        : new DockerWorkspace({
            image: env.CODE_WS_IMAGE ?? "inferazo/code-workspace:latest",
            socketPath: dockerSocket(),
            memoryMb: env.CODE_WS_MEMORY_MB ? Number(env.CODE_WS_MEMORY_MB) : 1024,
            cpus: env.CODE_WS_CPUS ? Number(env.CODE_WS_CPUS) : 1,
            volume: env.CODE_WS_VOLUME || undefined,
            volumeDir: env.CODE_WS_VOLUME ? codespaceDir(env) : undefined,
          });
  }
  return s.workspace;
}

export const idleMs = () => Number(process.env.CODE_WS_IDLE_MINUTES ?? 15) * 60_000;

export function getRunning(projectId: string): Running | undefined {
  return state().running.get(projectId);
}

export function allRunning(): Running[] {
  return [...state().running.values()];
}

export function touch(projectId: string) {
  const r = state().running.get(projectId);
  if (r) r.lastActive = Date.now();
}

export function refFor(r: Running): WorkspaceRef {
  return {
    tenantId: r.tenantId,
    projectId: r.projectId,
    dirs: r.dirs,
    base: previewBase(r.projectId, r.key),
    port: r.port,
  };
}

async function persist() {
  const file = path.join(codespaceDir(), "active.json");
  const list = allRunning().map((r) => ({
    tenantId: r.tenantId,
    projectId: r.projectId,
    key: r.key,
    port: r.port,
    stripBase: r.stripBase,
    extraHosts: r.extraHosts,
    lastActive: r.lastActive,
    dirs: r.dirs,
  }));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(list));
  await rename(`${file}.tmp`, file);
}

function registerPreview(r: Running) {
  previewRegistry().set(r.projectId, {
    tenantId: r.tenantId,
    key: r.key,
    sock: path.join(r.dirs.sock, "preview.sock"),
    stripBase: r.stripBase,
    port: r.port,
    touch: () => touch(r.projectId),
  });
}

async function openEgress(r: Running) {
  await r.closeEgress?.().catch(() => {});
  const e = await startEgress(path.join(r.dirs.sock, "egress.sock"), {
    policy: () => ({
      registryOpen: Date.now() < r.registryOpenUntil,
      extraHosts: r.extraHosts,
      allowPrivate: process.env.CODE_WS_EGRESS_ALLOW_PRIVATE === "1",
    }),
    onDecision: (d) => {
      if (!d.allowed) {
        if (r.refused.length < 50) r.refused.push(d);
        bus.emit(r.projectId, { type: "egress", host: d.host, allowed: false, reason: d.reason ?? "" });
      }
    },
  });
  r.closeEgress = e.close;
}

/** Pick up workspaces a previous web process left running (once per process). */
export function loadState(): Promise<void> {
  const s = state();
  if (!s.loaded) {
    s.loaded = (async () => {
      startSweeper();
      let list: any[] = [];
      try {
        list = JSON.parse(await readFile(path.join(codespaceDir(), "active.json"), "utf8"));
      } catch {
        return;
      }
      for (const x of Array.isArray(list) ? list : []) {
        const ref = { tenantId: String(x.tenantId), projectId: String(x.projectId) };
        const up = await workspace()
          .running(ref)
          .catch(() => false);
        if (!up) continue;
        const r: Running = {
          ...ref,
          dirs: x.dirs,
          key: String(x.key),
          port: Number(x.port),
          stripBase: !!x.stripBase,
          lastActive: Date.now(),
          registryOpenUntil: 0,
          extraHosts: Array.isArray(x.extraHosts) ? x.extraHosts.map(String) : [],
          refused: [],
          task: null,
        };
        s.running.set(r.projectId, r);
        registerPreview(r);
        await openEgress(r).catch(() => {});
      }
    })();
  }
  return s.loaded;
}

export interface StartOptions {
  tenantId: string;
  projectId: string;
  dirs: ProjectDirs;
  port: number;
  stripBase: boolean;
  extraHosts: string[];
}

/** Start (or reuse) the project's workspace. Returns the running entry and whether the container was started now. */
export async function startWorkspace(o: StartOptions): Promise<{ r: Running; started: boolean }> {
  await loadState();
  const s = state();
  let r = s.running.get(o.projectId);
  if (
    r &&
    (await workspace()
      .running(r)
      .catch(() => false))
  ) {
    r.lastActive = Date.now();
    r.extraHosts = o.extraHosts;
    return { r, started: false };
  }
  r = {
    tenantId: o.tenantId,
    projectId: o.projectId,
    dirs: o.dirs,
    key: randomBytes(18).toString("base64url"),
    port: o.port,
    stripBase: o.stripBase,
    lastActive: Date.now(),
    registryOpenUntil: 0,
    extraHosts: o.extraHosts,
    refused: [],
    task: null,
  };
  s.running.set(o.projectId, r);
  try {
    // The sockets live in the project's /sock folder: make the folders before anything listens there.
    await prepareDirs(r.dirs);
    // A sandbox still running without our record (this process restarted without its state, or an earlier start
    // failed half-way) has another preview key baked into its environment: replace it.
    if (
      await workspace()
        .running(r)
        .catch(() => false)
    )
      await workspace().stop(r);
    await openEgress(r);
    const started = await workspace().ensure(refFor(r));
    registerPreview(r);
    await persist().catch(() => {});
    return { r, started };
  } catch (e) {
    s.running.delete(o.projectId);
    await r.closeEgress?.().catch(() => {});
    throw e;
  }
}

export async function stopWorkspace(projectId: string, tenantId?: string): Promise<void> {
  await loadState();
  const s = state();
  const r = s.running.get(projectId);
  r?.task?.abort.abort();
  s.running.delete(projectId);
  previewRegistry().delete(projectId);
  await r?.closeEgress?.().catch(() => {});
  const t = r?.tenantId ?? tenantId;
  if (t) {
    const ref = { tenantId: t, projectId };
    // Files the sandbox made private (pip's ~/.local is 0700) would outlive "delete project": open them first.
    if (r)
      await workspace()
        .exec(refFor(r), ["iz-stop", "open"], () => {}, { timeoutMs: 60_000 })
        .catch(() => {});
    await workspace()
      .stop(ref)
      .catch(() => {});
  }
  await persist().catch(() => {});
  bus.emit(projectId, { type: "sandbox", state: "stopped" });
}

/** Stop idle workspaces (no use for CODE_WS_IDLE_MINUTES and no task running). */
export async function sweep(now = Date.now()): Promise<string[]> {
  const stopped: string[] = [];
  for (const r of allRunning()) {
    if (!r.task && now - r.lastActive > idleMs()) {
      await stopWorkspace(r.projectId);
      stopped.push(r.projectId);
    }
  }
  return stopped;
}

function startSweeper() {
  const s = state();
  if (s.sweeper) return;
  s.sweeper = setInterval(() => void sweep().catch(() => {}), 60_000);
  s.sweeper.unref();
}
