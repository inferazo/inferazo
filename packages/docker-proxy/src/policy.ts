/**
 * What the Docker socket proxy lets through. The worker (bots), and on-prem the web app (coding agent, agent
 * computers), never hold the real Docker socket: holding it is root on the host, and the shared production server
 * also runs other products. They talk to this proxy instead, which allows only what our sandboxes need:
 *
 *   - create a container from an allow-listed image (by name, and by image id/digest when one is pinned), with the
 *     fixed hardening every sandbox uses: read-only root, uid 65534, not privileged, every capability dropped,
 *     no-new-privileges, no host mounts except binds under the per-run scratch root, no devices, no host
 *     namespaces, no ports, memory (swap = memory), CPU and process caps, and a network that is "none" or an
 *     allow-listed *internal* network;
 *   - start / wait / kill / stop / logs / inspect / attach / remove containers that were created through this
 *     proxy (it stamps them with a label it checks on every later call);
 *   - exec into agent-computer containers only, as the container's own user, and only the commands the
 *     desktop bridge runs (deskctl, socat);
 *   - agent computers (role "desk") under narrower rules of their own: only the desk image(s), and the desk image
 *     only as a desk; only the desk networks; the image's own command; tmpfs /tmp and /home/desk and nothing else
 *     mounted; at most 1.5 GB, 1 CPU and 512 processes; init; a tenant label (proxy.ts then allows one desk per
 *     tenant at a time);
 *   - Ask → Code workspaces (role "code-workspace") under narrower rules of their own (checkCodeWorkspace): only
 *     the workspace image(s), and that image only in that role; no network at all (the model, the egress proxy and
 *     the preview are unix sockets in the project's /sock folder); only /work, /sock and /home/iz from the scratch
 *     volume or root, plus tmpfs /tmp; at most 1 GB, 1 CPU and 512 processes by default; init; tenant and project
 *     labels (proxy.ts then allows a set number of running workspaces per tenant); exec only of the workspace's
 *     own helpers (iz-agent, iz-setup, iz-stop, iz-dev, iz-run), as the sandbox user;
 *     only as a desk; only the desk networks; the image's own command; tmpfs /tmp and /home/desk, plus at most one
 *     disk-backed downloads volume at /home/desk/Downloads, and nothing else mounted; at most 1.5 GB, 1 CPU and 512
 *     processes; init; a tenant label (proxy.ts then allows one desk per tenant at a time);
 *   - a desk's downloads volume: created (name iz-desk-dl-<hex>, driver local, at most a `size` quota option, a
 *     tenant label) and removed through this proxy only, mounted only by a desk of the same tenant, by no other
 *     container, and never anywhere but /home/desk/Downloads;
 *   - a bot computer's home volume (its files and, on an install, its browser profile, kept between tasks like
 *     Grok Bot's cloud computer): name iz-desk-home-<hex>, the same rules, mounted only at /home/desk (in place of
 *     the tmpfs home), by one desk at a time; the root filesystem stays read-only;
 *   - read-only pings, the version, and inspecting allow-listed images and networks.
 *
 * Everything else is refused: other images, binds, privileged, cap_add, devices, exec into other containers,
 * image pulls/builds, volume/network/swarm/plugin writes, archive copies, commits and updates. Endpoint filtering
 * alone is not enough (the create body is what makes a container root on the host), so bodies are validated.
 * Pure functions here; the HTTP plumbing is proxy.ts.
 */
export interface ProxyPolicy {
  /** Allowed images: "name:tag", optionally pinned "name:tag@sha256:<image id>". */
  images: { name: string; id?: string }[];
  /** Networks a sandbox may join: "none" and internal networks by name. */
  networks: string[];
  /** Host folders under which per-run scratch binds are allowed (e.g. /srv/inferazo/scratch). */
  scratchRoots: string[];
  /** Named volumes a sandbox may mount, only one sub-folder of (VolumeOptions.Subpath), e.g. inferazo_scratch. */
  scratchVolumes: string[];
  /** Values of the inferazo.role label a sandbox may carry. */
  roles: string[];
  /** Roles whose containers may be exec'd into, and the commands allowed. */
  execRoles: string[];
  execCommands: string[];
  maxMemoryMb: number;
  maxCpus: number;
  maxPids: number;
  /** Agent computers: the images that may run as desks (and only as desks), their networks and limits. */
  desk: {
    images: string[];
    networks: string[];
    maxMemoryMb: number;
    maxCpus: number;
    maxPids: number;
    /** Desks one tenant may have at a time (0 = no limit). */
    perTenant: number;
    /** Desks the whole server may have at a time, all tenants together (0 = no limit). */
    total: number;
    /** Home volumes (one per bot computer) one tenant may hold (0 = no limit). */
    homesPerTenant: number;
    /**
     * The OCI runtime every desk must name (DOCKER_PROXY_DESK_RUNTIME, e.g. "runsc" for gVisor); "" = any allowed
     * runtime. The hosted service sets it when desks run in containers at all (docs/security/desk-isolation.md).
     */
    runtime: string;
  };
  /** Ask → Code workspaces: the images that may run as workspaces (and only as workspaces), limits, exec helpers. */
  code: {
    images: string[];
    maxMemoryMb: number;
    maxCpus: number;
    maxPids: number;
    /** Running workspaces one tenant may have at a time (0 = no limit). */
    perTenant: number;
    execCommands: string[];
  };
  /** Create's renders (role "media-render"): the render image(s), limits, renders one tenant may run at once. */
  render: {
    images: string[];
    maxMemoryMb: number;
    maxCpus: number;
    maxPids: number;
    /** Renders one tenant may run at a time (0 = no limit). */
    perTenant: number;
  };
}

export const PROXY_LABEL = "inferazo.via-proxy";
export const SANDBOX_UID = "65534";

export function policyFromEnv(env: Record<string, string | undefined> = process.env): ProxyPolicy {
  const list = (v: string | undefined, d: string) =>
    (v ?? d)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    images: list(env.DOCKER_PROXY_IMAGES, "inferazo/bot-sandbox:latest").map((s) => {
      const [name = "", id] = s.split("@");
      return { name, id: id || undefined };
    }),
    networks: list(env.DOCKER_PROXY_NETWORKS, "none,inferazo-bots"),
    scratchRoots: list(env.DOCKER_PROXY_SCRATCH, "").map((r) => r.replace(/\/+$/, "")),
    scratchVolumes: list(env.DOCKER_PROXY_SCRATCH_VOLUMES, ""),
    roles: list(env.DOCKER_PROXY_ROLES, "bot-sandbox,code-sandbox,desk"),
    execRoles: list(env.DOCKER_PROXY_EXEC_ROLES, "desk"),
    execCommands: list(env.DOCKER_PROXY_EXEC_COMMANDS, "deskctl,socat,desk-run"),
    maxMemoryMb: Number(env.DOCKER_PROXY_MAX_MEMORY_MB ?? 4096),
    maxCpus: Number(env.DOCKER_PROXY_MAX_CPUS ?? 4),
    maxPids: Number(env.DOCKER_PROXY_MAX_PIDS ?? 1024),
    desk: {
      images: list(env.DOCKER_PROXY_DESK_IMAGES, "inferazo/desk:latest").map((s) => s.split("@")[0] ?? ""),
      networks: list(env.DOCKER_PROXY_DESK_NETWORKS, "none"),
      maxMemoryMb: Number(env.DOCKER_PROXY_DESK_MAX_MEMORY_MB ?? 1536),
      maxCpus: Number(env.DOCKER_PROXY_DESK_MAX_CPUS ?? 1),
      maxPids: Number(env.DOCKER_PROXY_DESK_MAX_PIDS ?? 512),
      // one desk per bot computer now (each bot has its own); the web app's COMPUTERS_MAX_RUNNING is the real cap
      perTenant: Number(env.DOCKER_PROXY_DESK_PER_TENANT ?? 4),
      total: Number(env.DOCKER_PROXY_DESK_MAX ?? 0),
      homesPerTenant: Number(env.DOCKER_PROXY_DESK_HOMES_PER_TENANT ?? 100),
      runtime: env.DOCKER_PROXY_DESK_RUNTIME ?? "",
    },
    code: {
      images: list(env.DOCKER_PROXY_CODE_IMAGES, "").map((s) => s.split("@")[0] ?? ""),
      maxMemoryMb: Number(env.DOCKER_PROXY_CODE_MAX_MEMORY_MB ?? 1024),
      maxCpus: Number(env.DOCKER_PROXY_CODE_MAX_CPUS ?? 1),
      maxPids: Number(env.DOCKER_PROXY_CODE_MAX_PIDS ?? 512),
      perTenant: Number(env.DOCKER_PROXY_CODE_PER_TENANT ?? 1),
      execCommands: ["iz-agent", "iz-setup", "iz-stop", "iz-dev", "iz-run"],
    },
    render: {
      images: list(env.DOCKER_PROXY_RENDER_IMAGES, "").map((s) => s.split("@")[0] ?? ""),
      maxMemoryMb: Number(env.DOCKER_PROXY_RENDER_MAX_MEMORY_MB ?? 4096),
      maxCpus: Number(env.DOCKER_PROXY_RENDER_MAX_CPUS ?? 2),
      maxPids: Number(env.DOCKER_PROXY_RENDER_MAX_PIDS ?? 512),
      perTenant: Number(env.DOCKER_PROXY_RENDER_PER_TENANT ?? 2),
    },
  };
}

export class Refused extends Error {}

const empty = (v: unknown) =>
  v === undefined ||
  v === null ||
  v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === "object" && Object.keys(v as object).length === 0);

function must(ok: boolean, why: string): void {
  if (!ok) throw new Refused(why);
}

/** A bind source is allowed only strictly inside a scratch root, with no ".." anywhere. */
export function scratchPathOk(src: string, roots: string[]): boolean {
  if (!src.startsWith("/") || src.split("/").includes("..")) return false;
  return roots.some((r) => r !== "" && src.startsWith(`${r}/`) && src.length > r.length + 1);
}

/** A Subpath inside a scratch volume: relative, at least two levels deep, no "..". */
export function subpathOk(sub: unknown): boolean {
  if (typeof sub !== "string" || sub === "" || sub.startsWith("/")) return false;
  const parts = sub.split("/");
  return parts.length >= 2 && parts.every((x) => x !== "" && x !== "." && x !== "..");
}

function bindSource(b: string): string {
  // "src:dst[:opts]"; a source without a leading "/" is a named volume.
  return b.split(":")[0] ?? "";
}

const HOSTISH = /^(host|container:|bridge$|default$)/;

/**
 * Validate a POST /containers/create body. Returns the body to forward (with the proxy label added).
 * Throws Refused with the reason otherwise. Image ids are checked separately (they need an upstream lookup).
 */
export function checkCreate(body: unknown, p: ProxyPolicy): Record<string, unknown> {
  must(!!body && typeof body === "object" && !Array.isArray(body), "the create body must be a JSON object");
  const b = body as Record<string, any>;
  const h = (b.HostConfig ?? {}) as Record<string, any>;

  must(
    typeof b.Image === "string" &&
      (p.images.some((i) => i.name === b.Image) ||
        p.code.images.includes(b.Image) ||
        p.render.images.includes(b.Image)),
    `image ${String(b.Image)} is not allowed`,
  );
  const role = b.Labels?.["inferazo.role"];
  must(
    typeof role === "string" &&
      (p.roles.includes(role) ||
        (role === CODE_ROLE && p.code.images.length > 0) ||
        (role === RENDER_ROLE && p.render.images.length > 0)),
    "the inferazo.role label is missing or not allowed",
  );
  must(
    String(b.User ?? "") === SANDBOX_UID || String(b.User ?? "") === `${SANDBOX_UID}:${SANDBOX_UID}`,
    "sandboxes run as uid 65534",
  );

  must(h.ReadonlyRootfs === true, "the root filesystem must be read-only");
  must(h.Privileged !== true, "privileged containers are refused");
  must(empty(h.CapAdd), "cap_add is refused");
  must(
    Array.isArray(h.CapDrop) && h.CapDrop.map((c: string) => String(c).toUpperCase()).includes("ALL"),
    "every capability must be dropped",
  );
  const sec: string[] = Array.isArray(h.SecurityOpt) ? h.SecurityOpt.map(String) : [];
  must(
    sec.some((s) => s === "no-new-privileges" || s === "no-new-privileges:true" || s === "no-new-privileges=true"),
    "no-new-privileges is required",
  );
  must(!sec.some((s) => /unconfined|disable|label[:=]/i.test(s)), "seccomp/apparmor/selinux must stay on");
  for (const k of [
    "Devices",
    "DeviceRequests",
    "DeviceCgroupRules",
    "VolumesFrom",
    "Links",
    "ExtraHosts",
    "Sysctls",
    "GroupAdd",
    "PortBindings",
    "Dns",
    "DnsSearch",
    "DnsOptions",
  ]) {
    must(empty(h[k]), `${k} is refused`);
  }
  must(h.PublishAllPorts !== true, "published ports are refused");
  for (const k of ["PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode"]) {
    must(!h[k] || !HOSTISH.test(String(h[k])), `${k}=${h[k]} is refused`);
  }
  must(empty(h.CgroupParent), "CgroupParent is refused");
  must(h.OomKillDisable !== true, "OomKillDisable is refused");
  must(
    !h.Runtime || ["runc", "runsc", "io.containerd.runc.v2"].includes(String(h.Runtime)),
    `runtime ${h.Runtime} is refused`,
  );
  must(empty(b.Volumes), "anonymous volumes are refused");

  // Network: none or an allow-listed network; never host/bridge/another container's.
  const net = String(h.NetworkMode ?? "");
  must(
    net !== "" && !HOSTISH.test(net) && p.networks.includes(net),
    `network ${net || "(default bridge)"} is not allowed`,
  );
  const eps = Object.keys(b.NetworkingConfig?.EndpointsConfig ?? {});
  must(
    eps.every((n) => n === net),
    "joining other networks is refused",
  );

  // Mounts: binds only inside a scratch root; tmpfs is fine; no volumes, no other mount types.
  for (const bind of (h.Binds ?? []) as string[]) {
    must(
      scratchPathOk(bindSource(String(bind)), p.scratchRoots),
      `bind ${bindSource(String(bind))} is outside the scratch folder`,
    );
  }
  for (const m of (h.Mounts ?? []) as Record<string, any>[]) {
    if (m.Type === "tmpfs") continue;
    if (role === "desk" && (isDeskVolumeMount(m) || isDeskHomeMount(m))) continue; // checkDesk and proxy.ts check it
    if (m.Type === "volume") {
      must(p.scratchVolumes.includes(String(m.Source ?? "")), `volume ${m.Source ?? "(anonymous)"} is refused`);
      must(subpathOk(m.VolumeOptions?.Subpath), "a scratch volume is mounted only by a sub-folder (Subpath)");
      must(empty(m.VolumeOptions?.DriverConfig), "volume driver options are refused");
      continue;
    }
    must(
      m.Type === "bind" && scratchPathOk(String(m.Source ?? ""), p.scratchRoots),
      `mount ${m.Type} ${m.Source ?? ""} is refused`,
    );
    must(!m.BindOptions?.Propagation || m.BindOptions.Propagation === "rprivate", "bind propagation is refused");
  }

  // Limits.
  const mem = Number(h.Memory ?? 0);
  must(mem > 0 && mem <= p.maxMemoryMb * 1024 * 1024, "a memory limit is required (and within the maximum)");
  must(Number(h.MemorySwap ?? 0) === mem, "swap must equal the memory limit");
  const cpus = h.NanoCpus
    ? Number(h.NanoCpus) / 1e9
    : h.CpuQuota && h.CpuPeriod
      ? Number(h.CpuQuota) / Number(h.CpuPeriod)
      : 0;
  must(cpus > 0 && cpus <= p.maxCpus, "a CPU limit is required (and within the maximum)");
  const pids = Number(h.PidsLimit ?? 0);
  must(pids > 0 && pids <= p.maxPids, "a process limit is required (and within the maximum)");
  must(!h.ShmSize || Number(h.ShmSize) <= 512 * 1024 * 1024, "shm is limited to 512 MB");

  if (role === "desk" || p.desk.images.includes(b.Image)) checkDesk(b, h, role, p);
  if (role === CODE_ROLE || p.code.images.includes(b.Image)) checkCodeWorkspace(b, h, role, p);
  if (role === RENDER_ROLE || p.render.images.includes(b.Image)) checkMediaRender(b, h, role, p);

  return { ...b, Labels: { ...(b.Labels ?? {}), [PROXY_LABEL]: "1" } };
}

const DESK_TMPFS = ["/tmp", "/home/desk"];
/** A desk's disk-backed downloads folder: one named volume per session, made through this proxy. */
export const DESK_DOWNLOADS_TARGET = "/home/desk/Downloads";
export const DESK_VOLUME = /^iz-desk-dl-[a-f0-9]{16,64}$/;
export const DESK_VOLUME_ROLE = "desk-downloads";

/** A bot computer's home: one named volume per computer, kept between tasks, mounted at /home/desk only. */
export const DESK_HOME_TARGET = "/home/desk";
export const DESK_HOME_VOLUME = /^iz-desk-home-[a-f0-9]{16,64}$/;
export const DESK_HOME_ROLE = "desk-home";

function isDeskVolumeMount(m: Record<string, any>): boolean {
  return m.Type === "volume" && DESK_VOLUME.test(String(m.Source ?? "")) && m.Target === DESK_DOWNLOADS_TARGET;
}

function isDeskHomeMount(m: Record<string, any>): boolean {
  return m.Type === "volume" && DESK_HOME_VOLUME.test(String(m.Source ?? "")) && m.Target === DESK_HOME_TARGET;
}

/** The downloads volume a desk create body mounts, if any (proxy.ts checks it belongs to the same tenant). */
export function deskVolumeOf(body: Record<string, any>): string | null {
  const m = ((body.HostConfig?.Mounts ?? []) as Record<string, any>[]).find(isDeskVolumeMount);
  return m ? String(m.Source) : null;
}

/** The home volume a desk create body mounts, if any (proxy.ts checks it belongs to the same tenant). */
export function deskHomeOf(body: Record<string, any>): string | null {
  const m = ((body.HostConfig?.Mounts ?? []) as Record<string, any>[]).find(isDeskHomeMount);
  return m ? String(m.Source) : null;
}

/** The role label a desk volume of this name must carry, or null when the name is not a desk volume's. */
export function deskVolumeRole(name: string): string | null {
  if (DESK_VOLUME.test(name)) return DESK_VOLUME_ROLE;
  if (DESK_HOME_VOLUME.test(name)) return DESK_HOME_ROLE;
  return null;
}

/** Validate POST /volumes/create: only a desk's downloads or home volume. Returns the body to forward (labelled). */
export function checkVolumeCreate(body: unknown): Record<string, unknown> {
  must(!!body && typeof body === "object" && !Array.isArray(body), "the volume body must be a JSON object");
  const b = body as Record<string, any>;
  const role = deskVolumeRole(String(b.Name ?? ""));
  must(
    role !== null,
    "only agent computers' downloads (iz-desk-dl-<hex>) and home (iz-desk-home-<hex>) volumes may be made",
  );
  must(!b.Driver || b.Driver === "local", "volumes use the local driver");
  const opts = (b.DriverOpts ?? {}) as Record<string, unknown>;
  must(
    Object.keys(opts).every((k) => k === "size") &&
      (opts.size === undefined || /^\d{1,7}[mMgG]$/.test(String(opts.size))),
    "the only volume option allowed is a size quota",
  );
  must(b.Labels?.["inferazo.role"] === role, `this volume carries inferazo.role=${role}`);
  const tenant = b.Labels?.["inferazo.tenant"];
  must(typeof tenant === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(tenant), "a volume needs its inferazo.tenant label");
  must(empty(b.ClusterVolumeSpec), "cluster volumes are refused");
  return {
    Name: b.Name,
    Driver: "local",
    ...(opts.size ? { DriverOpts: { size: String(opts.size) } } : {}),
    Labels: { "inferazo.role": role as string, "inferazo.tenant": tenant, [PROXY_LABEL]: "1" },
  };
}

/**
 * Agent computers: narrower than any other sandbox. A desktop runs a browser a bot drives on pages we do not
 * control, so it gets no host mounts at all, a short list of networks and smaller limits, and nothing but the
 * desk image runs as a desk (nor the desk image as anything else).
 */
function checkDesk(b: Record<string, any>, h: Record<string, any>, role: string, p: ProxyPolicy): void {
  must(role === "desk", `image ${b.Image} runs only as an agent computer`);
  must(p.desk.images.includes(b.Image), `image ${String(b.Image)} is not an agent computer image`);
  must(p.desk.networks.includes(String(h.NetworkMode ?? "")), `network ${h.NetworkMode} is not allowed for desks`);
  must(empty(b.Cmd) && empty(b.Entrypoint), "desks run the image's own command");
  must(empty(h.Binds), "desks get no binds");
  const mounts = (h.Mounts ?? []) as Record<string, any>[];
  must(
    mounts.every(
      (m) => (m.Type === "tmpfs" && DESK_TMPFS.includes(m.Target)) || isDeskVolumeMount(m) || isDeskHomeMount(m),
    ),
    "desks get only tmpfs /tmp and /home/desk (or their home volume there), and their downloads volume at /home/desk/Downloads",
  );
  const vols = mounts.filter(isDeskVolumeMount);
  must(vols.length <= 1, "a desk mounts one downloads volume at most");
  const homes = mounts.filter(isDeskHomeMount);
  must(homes.length <= 1, "a desk mounts one home volume at most");
  if (homes.length)
    must(
      !Object.keys(h.Tmpfs ?? {}).includes(DESK_HOME_TARGET) &&
        !mounts.some((m) => m.Type === "tmpfs" && m.Target === DESK_HOME_TARGET),
      "a desk's home is its home volume or a tmpfs, not both",
    );
  for (const v of [...vols, ...homes]) {
    must(
      empty(v.VolumeOptions?.DriverConfig) && empty(v.VolumeOptions?.Subpath),
      "a desk volume is mounted whole, without options",
    );
    must(empty(v.BindOptions) && empty(v.TmpfsOptions), "a desk volume takes no bind or tmpfs options");
  }
  must(
    Object.keys(h.Tmpfs ?? {}).every((t) => DESK_TMPFS.includes(t)),
    "desks get only tmpfs /tmp and /home/desk",
  );
  must(h.Init === true, "desks run with init");
  if (p.desk.runtime)
    must(String(h.Runtime ?? "") === p.desk.runtime, `desks run only under the ${p.desk.runtime} runtime here`);
  must(Number(h.Memory) <= p.desk.maxMemoryMb * 1024 * 1024, `desks are limited to ${p.desk.maxMemoryMb} MB`);
  const cpus = h.NanoCpus ? Number(h.NanoCpus) / 1e9 : Number(h.CpuQuota) / Number(h.CpuPeriod);
  must(cpus <= p.desk.maxCpus, `desks are limited to ${p.desk.maxCpus} CPU`);
  must(Number(h.PidsLimit) <= p.desk.maxPids, `desks are limited to ${p.desk.maxPids} processes`);
  const tenant = b.Labels?.["inferazo.tenant"];
  must(typeof tenant === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(tenant), "a desk needs its inferazo.tenant label");
}

export const CODE_ROLE = "code-workspace";
const CODE_TARGETS = ["/work", "/sock", "/home/iz"];

/**
 * Ask → Code workspaces: one long-lived container per active project that runs the project's dev server and, on
 * request, the coding agent and the person's commands. It runs code nobody reviewed (the agent's and the
 * repository's), so: no network at all (the model relay, the egress proxy and the preview are unix sockets the web
 * app serves or reads in /sock), only its own three folders of the scratch volume, smaller limits, init, and nothing
 * but the workspace image as a workspace (nor that image as anything else).
 */
function checkCodeWorkspace(b: Record<string, any>, h: Record<string, any>, role: string, p: ProxyPolicy): void {
  must(role === CODE_ROLE, `image ${b.Image} runs only as a code workspace`);
  must(p.code.images.includes(b.Image), `image ${String(b.Image)} is not a code workspace image`);
  must(String(h.NetworkMode ?? "") === "none", "code workspaces have no network");
  must(empty(b.Cmd) && empty(b.Entrypoint), "code workspaces run the image's own command");
  must(empty(h.Binds), "code workspaces get mounts, not binds");
  const mounts = (h.Mounts ?? []) as Record<string, any>[];
  const targets = mounts.filter((m) => m.Type !== "tmpfs").map((m) => String(m.Target));
  must(
    targets.length === CODE_TARGETS.length && CODE_TARGETS.every((t) => targets.includes(t)),
    "code workspaces mount exactly /work, /sock and /home/iz",
  );
  must(
    mounts.every((m) => m.Type !== "tmpfs" || m.Target === "/tmp") &&
      Object.keys(h.Tmpfs ?? {}).every((t) => t === "/tmp"),
    "code workspaces get only tmpfs /tmp",
  );
  must(h.Init === true, "code workspaces run with init");
  must(Number(h.Memory) <= p.code.maxMemoryMb * 1024 * 1024, `code workspaces are limited to ${p.code.maxMemoryMb} MB`);
  const cpus = h.NanoCpus ? Number(h.NanoCpus) / 1e9 : Number(h.CpuQuota) / Number(h.CpuPeriod);
  must(cpus <= p.code.maxCpus, `code workspaces are limited to ${p.code.maxCpus} CPU`);
  must(Number(h.PidsLimit) <= p.code.maxPids, `code workspaces are limited to ${p.code.maxPids} processes`);
  for (const k of ["inferazo.tenant", "inferazo.project"]) {
    const v = b.Labels?.[k];
    must(typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v), `a code workspace needs its ${k} label`);
  }
}

export const RENDER_ROLE = "media-render";
const RENDER_MOUNTS: Record<string, boolean> = { "/in": true, "/out": false };

/**
 * Create's renders: a short-lived container per render that turns a checked spec into pictures, a PDF or videos
 * with headless Chromium and ffmpeg. It reads inputs it was handed and writes results, nothing else: no network at
 * all, the image's own command, exactly two sub-folders of a scratch volume (/in read-only, /out writable) and tmpfs
 * /tmp, init, at most 4 GB / 2 CPU / 512 processes by default, tenant and job labels (proxy.ts then allows a set
 * number of renders per tenant at once), and nothing but the render image in this role (nor that image in another).
 * Exec into it is refused (checkExec: not an exec role).
 */
function checkMediaRender(b: Record<string, any>, h: Record<string, any>, role: string, p: ProxyPolicy): void {
  must(role === RENDER_ROLE, `image ${b.Image} runs only as a media render`);
  must(p.render.images.includes(b.Image), `image ${String(b.Image)} is not a media render image`);
  must(String(h.NetworkMode ?? "") === "none", "media renders have no network");
  must(empty(b.Cmd) && empty(b.Entrypoint), "media renders run the image's own command");
  must(empty(h.Binds), "media renders get mounts, not binds");
  must(empty(b.ExposedPorts), "media renders expose no ports");
  const mounts = (h.Mounts ?? []) as Record<string, any>[];
  const vols = mounts.filter((m) => m.Type !== "tmpfs");
  must(
    vols.length === 2 && Object.keys(RENDER_MOUNTS).every((t) => vols.some((m) => m.Target === t)),
    "media renders mount exactly /in and /out",
  );
  for (const m of vols) {
    must(m.Type === "volume", "media renders mount only scratch volume sub-folders");
    if (RENDER_MOUNTS[String(m.Target)]) must(m.ReadOnly === true, "/in is mounted read-only");
  }
  const sub = (t: string) => String(vols.find((m) => m.Target === t)?.VolumeOptions?.Subpath ?? "");
  must(
    sub("/in").replace(/\/in$/, "") === sub("/out").replace(/\/out$/, "") && sub("/in").endsWith("/in"),
    "/in and /out are the same job's folders",
  );
  must(
    mounts.every((m) => m.Type !== "tmpfs" || m.Target === "/tmp") &&
      Object.keys(h.Tmpfs ?? {}).every((t) => t === "/tmp"),
    "media renders get only tmpfs /tmp",
  );
  must(h.Init === true, "media renders run with init");
  must(
    Number(h.Memory) <= p.render.maxMemoryMb * 1024 * 1024,
    `media renders are limited to ${p.render.maxMemoryMb} MB`,
  );
  const cpus = h.NanoCpus ? Number(h.NanoCpus) / 1e9 : Number(h.CpuQuota) / Number(h.CpuPeriod);
  must(cpus <= p.render.maxCpus, `media renders are limited to ${p.render.maxCpus} CPU`);
  must(Number(h.PidsLimit) <= p.render.maxPids, `media renders are limited to ${p.render.maxPids} processes`);
  for (const k of ["inferazo.tenant", "inferazo.job"]) {
    const v = b.Labels?.[k];
    must(typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v), `a media render needs its ${k} label`);
  }
}

/** Validate POST /containers/{id}/exec, given the target container's labels. */
export function checkExec(body: unknown, labels: Record<string, string>, p: ProxyPolicy): void {
  must(labels[PROXY_LABEL] === "1", "exec is allowed only into sandboxes this proxy created");
  const role = labels["inferazo.role"] ?? "";
  const isCode = role === CODE_ROLE;
  must(isCode || p.execRoles.includes(role), "exec into this kind of container is refused");
  const b = (body ?? {}) as Record<string, any>;
  must(b.Privileged !== true, "privileged exec is refused");
  const user = String(b.User ?? "");
  must(
    user === "" || user === SANDBOX_UID || user === `${SANDBOX_UID}:${SANDBOX_UID}`,
    "exec runs as the sandbox user only",
  );
  const cmd = Array.isArray(b.Cmd) ? b.Cmd.map(String) : [];
  const allowed = isCode ? p.code.execCommands : p.execCommands;
  must(cmd.length > 0 && allowed.includes(cmd[0] ?? ""), `exec of ${cmd[0] ?? "(nothing)"} is refused`);
  must(!isCode || (empty(b.Env) && b.Tty !== true), "code workspace helpers take no environment and no terminal");
  must(!b.WorkingDir || String(b.WorkingDir).startsWith("/"), "bad working directory");
  if (!isCode && cmd[0] === DESK_RUN) checkDeskRun(cmd, b);
  // only desk-run gets a terminal
  must(isCode || cmd[0] === DESK_RUN || b.Tty !== true, "only the terminal wrapper gets a TTY");
}

/** The terminal wrapper inside desks (infra/desk/desk-run): it confines bash with Landlock as the desk user. */
export const DESK_RUN = "desk-run";
const DESK_RUN_CWD = /^\/(home\/desk\/Downloads|tmp\/term)(\/[^\0]*)?$/;

/**
 * Exactly two shapes: `desk-run --timeout N --cwd DIR -- COMMAND` (N 1..120, DIR in the downloads folder or the
 * terminal's home, one command string, no TTY) or `desk-run --shell` (a TTY: an admin's terminal after Take over).
 * No environment of its own, no working directory, as the sandbox user (checked above).
 */
function checkDeskRun(cmd: string[], b: Record<string, any>): void {
  must(empty(b.Env), "the terminal wrapper takes no environment");
  must(!b.WorkingDir, "the terminal wrapper picks its own folder");
  must(String(b.User ?? "") !== "", "the terminal wrapper runs as the sandbox user, named");
  if (cmd.length === 2 && cmd[1] === "--shell") {
    must(b.Tty === true, "the interactive terminal needs a TTY");
    return;
  }
  must(
    cmd.length === 7 && cmd[1] === "--timeout" && cmd[3] === "--cwd" && cmd[5] === "--",
    "desk-run takes --timeout N --cwd DIR -- COMMAND, or --shell",
  );
  must(/^[1-9][0-9]{0,2}$/.test(cmd[2] ?? "") && Number(cmd[2]) <= 120, "a command runs for 120 seconds at most");
  const cwd = cmd[4] ?? "";
  must(DESK_RUN_CWD.test(cwd) && !cwd.split("/").includes(".."), "the working folder must be Downloads or /tmp/term");
  const c = cmd[6] ?? "";
  must(c.length > 0 && c.length <= 16384 && !c.includes("\0"), "the command must be 1 to 16384 characters");
  must(b.Tty !== true, "a command runs without a TTY");
}

export type Route =
  | { kind: "ping" }
  | { kind: "create" }
  | { kind: "volume-create" }
  | { kind: "volume"; name: string; action: "inspect" | "delete" }
  | { kind: "container"; id: string; action: string }
  | { kind: "exec-create"; id: string }
  | { kind: "exec"; id: string; action: string }
  | { kind: "image-read"; name: string }
  | { kind: "network-read"; name: string }
  | { kind: "refused"; why: string };

const CONTAINER_ACTIONS: Record<string, string[]> = {
  POST: ["start", "wait", "kill", "stop", "attach", "resize"],
  GET: ["json", "logs"],
};

/** Classify a request. Paths may carry an API version prefix (/v1.47/...). */
export function route(method: string, rawPath: string): Route {
  const path = rawPath.split("?")[0]?.replace(/^\/v\d+(\.\d+)?(?=\/)/, "") ?? "";
  if ((method === "GET" || method === "HEAD") && (path === "/_ping" || path === "/version")) return { kind: "ping" };
  if (method === "POST" && path === "/containers/create") return { kind: "create" };
  let m = /^\/containers\/([A-Za-z0-9_.-]{1,128})(?:\/([a-z]+))?$/.exec(path);
  if (m) {
    const id = m[1] ?? "";
    const action = m[2];
    if (method === "DELETE" && !action) return { kind: "container", id, action: "delete" };
    if (action === "exec" && method === "POST") return { kind: "exec-create", id };
    if (action && CONTAINER_ACTIONS[method]?.includes(action)) return { kind: "container", id, action };
    return { kind: "refused", why: `${method} ${path} is refused` };
  }
  m = /^\/exec\/([a-f0-9]{12,64})\/(start|resize|json)$/.exec(path);
  if (m) {
    const ok = (m[2] === "json" && method === "GET") || (m[2] !== "json" && method === "POST");
    return ok
      ? { kind: "exec", id: m[1] ?? "", action: m[2] ?? "" }
      : { kind: "refused", why: `${method} ${path} is refused` };
  }
  if (method === "POST" && path === "/volumes/create") return { kind: "volume-create" };
  m = /^\/volumes\/([A-Za-z0-9_.-]{1,128})$/.exec(path);
  if (m && (method === "GET" || method === "DELETE"))
    return { kind: "volume", name: m[1] ?? "", action: method === "GET" ? "inspect" : "delete" };
  m = /^\/images\/(.+)\/json$/.exec(path);
  if (m && method === "GET") return { kind: "image-read", name: decodeURIComponent(m[1] ?? "") };
  m = /^\/networks\/([A-Za-z0-9_.-]+)$/.exec(path);
  if (m && method === "GET") return { kind: "network-read", name: m[1] ?? "" };
  return { kind: "refused", why: `${method} ${path} is refused` };
}
