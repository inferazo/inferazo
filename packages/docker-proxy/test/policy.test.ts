import { containerSpec } from "@inferazo/bots";
import { describe, expect, it } from "vitest";
import { deskContainerSpec } from "../../../apps/web/lib/server/desk";
import {
  checkCreate,
  checkExec,
  checkVolumeCreate,
  deskHomeOf,
  deskVolumeOf,
  PROXY_LABEL,
  type ProxyPolicy,
  policyFromEnv,
  Refused,
  route,
} from "../src/policy.ts";

const policy: ProxyPolicy = {
  ...policyFromEnv({}),
  images: [{ name: "inferazo/bot-sandbox:latest" }, { name: "inferazo/desk:latest" }],
  networks: ["none", "inferazo-bots"],
  scratchRoots: ["/srv/scratch"],
  scratchVolumes: ["inferazo_scratch"],
};
// The M4 bot run, exactly as the worker creates it.
const bot = () =>
  containerSpec(
    { image: "inferazo/bot-sandbox:latest", network: "inferazo-bots" },
    { runId: "r1", token: "t", brokerUrl: "http://bot-broker:8095", maxMinutes: 5 },
  ) as any;
const refused = (b: unknown) => () => checkCreate(b, policy);

describe("docker proxy: container create", () => {
  it("accepts the bot sandbox as the worker makes it, and stamps its own label", () => {
    const out = checkCreate(bot(), policy) as any;
    expect(out.Labels[PROXY_LABEL]).toBe("1");
    expect(out.HostConfig).toEqual(bot().HostConfig);
  });

  it("refuses a bind mount of a host folder, the Docker socket or a named volume", () => {
    for (const b of ["/:/host", "/var/run/docker.sock:/var/run/docker.sock", "/srv/scratch/../etc:/x", "data:/x"]) {
      const s = bot();
      s.HostConfig.Binds = [b];
      expect(refused(s)).toThrow(Refused);
    }
    const s = bot();
    s.HostConfig.Mounts = [{ Type: "bind", Source: "/etc", Target: "/x" }];
    expect(refused(s)).toThrow(/mount bind \/etc/);
    s.HostConfig.Mounts = [{ Type: "volume", Source: "pg", Target: "/x", VolumeOptions: { Subpath: "a/b" } }];
    expect(refused(s)).toThrow(/volume pg/);
    s.HostConfig.Mounts = [{ Type: "volume", Source: "inferazo_scratch", Target: "/x" }];
    expect(refused(s)).toThrow(/Subpath/);
    s.HostConfig.Mounts = [
      { Type: "volume", Source: "inferazo_scratch", Target: "/x", VolumeOptions: { Subpath: "a/../../b" } },
    ];
    expect(refused(s)).toThrow(/Subpath/);
  });

  it("allows only the per-run scratch folder", () => {
    const s = bot();
    s.HostConfig.Mounts = [
      { Type: "bind", Source: "/srv/scratch/t1/run", Target: "/work" },
      { Type: "volume", Source: "inferazo_scratch", Target: "/sock", VolumeOptions: { Subpath: "runs/izc-1" } },
    ];
    expect(() => checkCreate(s, policy)).not.toThrow();
  });

  it("refuses privileged, cap_add, devices and a loosened security profile", () => {
    const cases: [string, unknown][] = [
      ["Privileged", true],
      ["CapAdd", ["SYS_ADMIN"]],
      ["Devices", [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }]],
      ["DeviceRequests", [{ Count: -1, Capabilities: [["gpu"]] }]],
      ["SecurityOpt", ["no-new-privileges:true", "seccomp=unconfined"]],
      ["SecurityOpt", []],
      ["CapDrop", []],
      ["ReadonlyRootfs", false],
      ["PidMode", "host"],
      ["IpcMode", "host"],
      ["UsernsMode", "host"],
      ["PortBindings", { "80/tcp": [{ HostPort: "80" }] }],
      ["CgroupParent", "/"],
      ["Runtime", "nvidia"],
    ];
    for (const [k, v] of cases) {
      const s = bot();
      s.HostConfig[k] = v;
      expect(refused(s), k).toThrow(Refused);
    }
  });

  it("refuses another image, another user, and missing limits", () => {
    expect(refused({ ...bot(), Image: "alpine:3" })).toThrow(/image alpine:3/);
    expect(refused({ ...bot(), Image: "inferazo/bot-sandbox:latest@sha256:abc" })).toThrow(/image/);
    expect(refused({ ...bot(), User: "0" })).toThrow(/65534/);
    expect(refused({ ...bot(), User: undefined })).toThrow(/65534/);
    expect(refused({ ...bot(), Labels: {} })).toThrow(/role/);
    for (const [k, v] of [
      ["Memory", 0],
      ["MemorySwap", -1],
      ["NanoCpus", 0],
      ["PidsLimit", 0],
      ["PidsLimit", -1],
      ["Memory", 64 * 1024 ** 3],
    ] as const) {
      const s = bot();
      s.HostConfig[k] = v;
      expect(refused(s), `${k}=${v}`).toThrow(Refused);
    }
  });

  it("refuses the host network, the default bridge, another container's network and extra networks", () => {
    for (const n of ["host", "bridge", "default", "container:web", "", "inferazo_default"]) {
      const s = bot();
      s.HostConfig.NetworkMode = n;
      expect(refused(s), n).toThrow(/network/);
    }
    const s = bot();
    s.NetworkingConfig = { EndpointsConfig: { inferazo_default: {} } };
    expect(refused(s)).toThrow(/other networks/);
  });
});

describe("docker proxy: exec and routes", () => {
  const desk = { [PROXY_LABEL]: "1", "inferazo.role": "desk" };
  it("allows exec of deskctl or socat into its own desks, as the sandbox user", () => {
    expect(() => checkExec({ Cmd: ["deskctl", "mcp"], User: "65534" }, desk, policy)).not.toThrow();
    expect(() => checkExec({ Cmd: ["deskctl", "recording"], User: "65534" }, desk, policy)).not.toThrow();
    expect(() => checkExec({ Cmd: ["socat", "STDIO", "TCP:127.0.0.1:6080"] }, desk, policy)).not.toThrow();
  });
  it("refuses exec of anything else, as root, or into other containers", () => {
    expect(() => checkExec({ Cmd: ["sh", "-c", "id"] }, desk, policy)).toThrow(/sh/);
    expect(() => checkExec({ Cmd: ["deskdive", "mcp"] }, desk, policy)).toThrow(/deskdive/);
    expect(() => checkExec({ Cmd: ["ffmpeg", "-i", "x"] }, desk, policy)).toThrow(/ffmpeg/);
    expect(() => checkExec({ Cmd: ["deskctl", "mcp"], User: "root" }, desk, policy)).toThrow(/user/);
    expect(() => checkExec({ Cmd: ["deskctl", "mcp"], Privileged: true }, desk, policy)).toThrow(/privileged/);
    expect(() => checkExec({ Cmd: ["socat"] }, { "inferazo.role": "desk" }, policy)).toThrow(/this proxy created/);
    expect(() => checkExec({ Cmd: ["socat"] }, { [PROXY_LABEL]: "1", "inferazo.role": "bot-sandbox" }, policy)).toThrow(
      /this kind/,
    );
  });
  it("the terminal: only the fixed wrapper, in its two shapes, as the sandbox user; never root, sudo or a shell", () => {
    const run =
      (cmd: string[], extra: Record<string, unknown> = {}) =>
      () =>
        checkExec({ Cmd: cmd, User: "65534", ...extra }, desk, policy);
    const ok = ["desk-run", "--timeout", "30", "--cwd", "/home/desk/Downloads", "--", "unzip -l a.zip"];
    expect(run(ok)).not.toThrow();
    expect(run(["desk-run", "--timeout", "120", "--cwd", "/tmp/term/x", "--", "ls"])).not.toThrow();
    expect(run(["desk-run", "--shell"], { Tty: true })).not.toThrow();
    // as root, as another user, privileged, with an environment or working folder of its own
    expect(run(ok, { User: "root" })).toThrow(/user/);
    expect(run(ok, { User: "0:0" })).toThrow(/user/);
    expect(run(ok, { User: "1000" })).toThrow(/user/);
    expect(() => checkExec({ Cmd: ok }, desk, policy)).toThrow(/named/);
    expect(run(ok, { Privileged: true })).toThrow(/privileged/);
    expect(run(ok, { Env: ["LD_PRELOAD=/tmp/x.so"] })).toThrow(/environment/);
    expect(run(ok, { WorkingDir: "/" })).toThrow(/folder/);
    // other binaries, sudo, a shell, and any other shape
    for (const c of [
      ["sudo", "desk-run", "--shell"],
      ["bash", "-c", "id"],
      ["/usr/local/bin/desk-run", "--shell"],
      ["su", "-"],
      ["python3", "-c", "1"],
      ["desk-run", "--timeout", "30", "--cwd", "/home/desk/Downloads", "unzip"],
      ["desk-run", "--timeout", "121", "--cwd", "/home/desk/Downloads", "--", "ls"],
      ["desk-run", "--timeout", "0", "--cwd", "/home/desk/Downloads", "--", "ls"],
      ["desk-run", "--timeout", "30", "--cwd", "/home/desk", "--", "ls"],
      ["desk-run", "--timeout", "30", "--cwd", "/home/desk/Downloads/../.config", "--", "ls"],
      ["desk-run", "--timeout", "30", "--cwd", "/tmp/run", "--", "ls"],
      ["desk-run", "--timeout", "30", "--cwd", "/tmp/term", "--", ""],
      ["desk-run", "--timeout", "30", "--cwd", "/tmp/term", "--", "x".repeat(16385)],
      ["desk-run", "--shell", "-c", "id"],
      ["desk-run"],
    ])
      expect(run(c), c.join(" ").slice(0, 60)).toThrow();
    // a TTY only for the interactive shell; the shell only with one
    expect(run(ok, { Tty: true })).toThrow(/TTY/);
    expect(run(["desk-run", "--shell"])).toThrow(/TTY/);
    expect(run(["deskctl", "mcp"], { Tty: true })).toThrow(/TTY/);
    // never into another kind of container
    expect(() =>
      checkExec({ Cmd: ok, User: "65534" }, { [PROXY_LABEL]: "1", "inferazo.role": "bot-sandbox" }, policy),
    ).toThrow(/this kind/);
  });
  it("classifies endpoints; refuses image, volume, network, swarm, build and archive writes", () => {
    expect(route("POST", "/v1.47/containers/create?name=x").kind).toBe("create");
    expect(route("POST", "/containers/abc/start")).toEqual({ kind: "container", id: "abc", action: "start" });
    expect(route("DELETE", "/containers/abc?force=1")).toEqual({ kind: "container", id: "abc", action: "delete" });
    expect(route("GET", "/containers/abc/logs?stdout=1").kind).toBe("container");
    expect(route("GET", "/_ping").kind).toBe("ping");
    for (const [m, p] of [
      ["POST", "/images/create?fromImage=alpine"],
      ["POST", "/build"],
      ["DELETE", "/images/inferazo/web:latest"],
      ["POST", "/volumes/prune"],
      ["GET", "/volumes"],
      ["POST", "/networks/create"],
      ["POST", "/networks/bridge/connect"],
      ["DELETE", "/networks/inferazo-bots"],
      ["PUT", "/containers/abc/archive?path=/"],
      ["GET", "/containers/abc/archive?path=/"],
      ["POST", "/containers/abc/update"],
      ["POST", "/commit?container=abc"],
      ["POST", "/containers/abc/rename?name=y"],
      ["GET", "/containers/json"],
      ["POST", "/swarm/init"],
      ["POST", "/plugins/pull"],
      ["POST", "/session"],
      ["GET", "/exec/zzz/json"],
    ]) {
      expect(route(m!, p!).kind, `${m} ${p}`).toBe("refused");
    }
  });
});

describe("docker proxy: agent computers (desk role) are narrower", () => {
  const dp: ProxyPolicy = policyFromEnv({
    DOCKER_PROXY_IMAGES: "inferazo/bot-sandbox:latest,inferazo/desk:latest",
    DOCKER_PROXY_NETWORKS: "none,inferazo-bots,inferazo-desk",
    DOCKER_PROXY_DESK_NETWORKS: "none,inferazo-desk",
    DOCKER_PROXY_SCRATCH: "/srv/scratch",
  });
  const desk = () =>
    deskContainerSpec(
      { tenantId: "t1", computerId: "pc", name: "pc", record: true, homeUrl: "http://demo.inferazo.test/" },
      { DESK_NETWORK: "inferazo-desk", DESK_PROXY_URL: "http://desk-egress:3128" },
    ) as any;
  const no = (b: unknown) => () => checkCreate(b, dp);

  it("accepts the desk exactly as the web app creates it", () => {
    expect(() => checkCreate(desk(), dp)).not.toThrow();
  });

  it("runs the desk image only as a desk, and only the desk image as a desk", () => {
    const asBot = desk();
    asBot.Labels["inferazo.role"] = "bot-sandbox";
    expect(no(asBot)).toThrow(/runs only as an agent computer/);
    const otherImage = desk();
    otherImage.Image = "inferazo/bot-sandbox:latest";
    expect(no(otherImage)).toThrow(/not an agent computer image/);
    const unknown = desk();
    unknown.Image = "debian:trixie";
    expect(no(unknown)).toThrow(/not allowed/);
  });

  it("refuses more memory, CPU or processes than a desk gets, even within the general maximum", () => {
    const mem = desk();
    mem.HostConfig.Memory = mem.HostConfig.MemorySwap = 2 * 1024 ** 3;
    expect(no(mem)).toThrow(/1536 MB/);
    const cpu = desk();
    cpu.HostConfig.NanoCpus = 2e9;
    expect(no(cpu)).toThrow(/1 CPU/);
    const pids = desk();
    pids.HostConfig.PidsLimit = 1000;
    expect(no(pids)).toThrow(/512 processes/);
  });

  it("refuses any mount, another network, its own command, no init, or no tenant label", () => {
    const bind = desk();
    bind.HostConfig.Binds = ["/srv/scratch/t1/x:/home/desk/x"]; // allowed for other sandboxes, never for desks
    expect(no(bind)).toThrow(/no binds/);
    const tmp = desk();
    tmp.HostConfig.Tmpfs["/etc"] = "rw";
    expect(no(tmp)).toThrow(/only tmpfs/);
    const net = desk();
    net.HostConfig.NetworkMode = "inferazo-bots";
    expect(no(net)).toThrow(/not allowed for desks/);
    const cmd = desk();
    cmd.Cmd = ["sh", "-c", "curl evil"];
    expect(no(cmd)).toThrow(/own command/);
    const init = desk();
    init.HostConfig.Init = false;
    expect(no(init)).toThrow(/init/);
    const lab = desk();
    delete lab.Labels["inferazo.tenant"];
    expect(no(lab)).toThrow(/tenant label/);
    const priv = desk();
    priv.HostConfig.Privileged = true;
    expect(no(priv)).toThrow(/privileged/);
  });

  it("a desk's downloads volume: only the iz-desk-dl volume, whole, at /home/desk/Downloads", () => {
    const withVol = () => {
      const d = desk() as ReturnType<typeof desk> & { HostConfig: { Mounts?: Record<string, unknown>[] } };
      d.HostConfig.Mounts = [
        { Type: "volume", Source: `iz-desk-dl-${"a".repeat(32)}`, Target: "/home/desk/Downloads" },
      ];
      return d;
    };
    expect(() => checkCreate(withVol(), dp)).not.toThrow();
    expect(deskVolumeOf(withVol())).toBe(`iz-desk-dl-${"a".repeat(32)}`);
    const other = withVol();
    other.HostConfig.Mounts![0]!.Source = "inferazo_pgdata";
    expect(no(other)).toThrow(/refused|only tmpfs/);
    const elsewhere = withVol();
    elsewhere.HostConfig.Mounts![0]!.Target = "/home/desk/.config";
    expect(no(elsewhere)).toThrow(/refused|only tmpfs/);
    const two = withVol();
    two.HostConfig.Mounts!.push({ ...two.HostConfig.Mounts![0]! });
    expect(no(two)).toThrow(/one downloads volume/);
    const sub = withVol();
    sub.HostConfig.Mounts![0]!.VolumeOptions = { Subpath: "a/b" };
    expect(no(sub)).toThrow(/without options/);
    const bind = withVol();
    bind.HostConfig.Mounts![0] = { Type: "bind", Source: "/var/lib/docker/volumes", Target: "/home/desk/Downloads" };
    expect(no(bind)).toThrow();
    // a bot sandbox cannot mount a desk's volume
    const b = bot() as Record<string, any>;
    b.HostConfig.Mounts = [{ Type: "volume", Source: `iz-desk-dl-${"a".repeat(32)}`, Target: "/home/desk/Downloads" }];
    expect(() => checkCreate(b, { ...dp, images: [...dp.images, { name: "inferazo/bot-sandbox:latest" }] })).toThrow(
      /volume/,
    );
  });

  it("a bot computer's home: one iz-desk-home volume, whole, at /home/desk (instead of the tmpfs), with its downloads", () => {
    const home = `iz-desk-home-${"c".repeat(32)}`;
    const dl = `iz-desk-dl-${"a".repeat(32)}`;
    const withHome = () =>
      deskContainerSpec(
        {
          tenantId: "t1",
          computerId: "pc",
          name: "pc",
          home: { volume: home, profile: true },
          downloads: { volume: dl, maxFileBytes: 1e6, types: ["pdf"], quotaBytes: 2e6 },
        },
        { DESK_NETWORK: "inferazo-desk", DESK_PROXY_URL: "http://desk-egress:3128" },
      ) as any;
    const ok = withHome();
    expect(ok.HostConfig.Tmpfs["/home/desk"]).toBeUndefined();
    expect(ok.HostConfig.Mounts).toEqual([
      { Type: "volume", Source: home, Target: "/home/desk" },
      { Type: "volume", Source: dl, Target: "/home/desk/Downloads" },
    ]);
    expect(ok.Env).toEqual(expect.arrayContaining(["DESK_PROFILE=home"]));
    expect(() => checkCreate(ok, dp)).not.toThrow();
    expect(deskHomeOf(ok)).toBe(home);
    expect(deskVolumeOf(ok)).toBe(dl);
    // never with the tmpfs home too, never two homes, never a downloads volume as a home or the other way round
    const both = withHome();
    both.HostConfig.Tmpfs["/home/desk"] = "rw";
    expect(no(both)).toThrow();
    const two = withHome();
    two.HostConfig.Mounts.push({ Type: "volume", Source: `iz-desk-home-${"d".repeat(32)}`, Target: "/home/desk" });
    expect(no(two)).toThrow();
    const swapped = withHome();
    swapped.HostConfig.Mounts[0].Source = dl;
    expect(no(swapped)).toThrow();
    const opts = withHome();
    opts.HostConfig.Mounts[0].VolumeOptions = { Subpath: "x" };
    expect(no(opts)).toThrow(/without options/);
    // the trial keeps no browser profile in the home
    const trial = deskContainerSpec(
      { tenantId: "t1", computerId: "pc", name: "pc", home: { volume: home, profile: false } },
      { DESK_NETWORK: "inferazo-desk" },
    ) as any;
    expect(trial.Env).toEqual(expect.arrayContaining(["DESK_PROFILE=tmp"]));
    // home volumes are made like downloads volumes, under their own name and role
    const v = { Name: home, Labels: { "inferazo.role": "desk-home", "inferazo.tenant": "t1" } };
    expect(checkVolumeCreate(v)).toMatchObject({ Labels: { [PROXY_LABEL]: "1" } });
    expect(() => checkVolumeCreate({ ...v, Labels: { ...v.Labels, "inferazo.role": "desk-downloads" } })).toThrow();
    expect(() => checkVolumeCreate({ ...v, Name: `iz-desk-home-short` })).toThrow();
  });

  it("makes downloads volumes only by name pattern, local driver, a size quota at most, with a tenant", () => {
    const ok = {
      Name: `iz-desk-dl-${"b".repeat(32)}`,
      Labels: { "inferazo.role": "desk-downloads", "inferazo.tenant": "t1" },
    };
    expect(checkVolumeCreate(ok)).toMatchObject({ Driver: "local", Labels: { [PROXY_LABEL]: "1" } });
    expect(checkVolumeCreate({ ...ok, DriverOpts: { size: "2048m" } })).toMatchObject({
      DriverOpts: { size: "2048m" },
    });
    expect(() => checkVolumeCreate({ ...ok, Name: "pgdata" })).toThrow(/downloads \(iz-desk-dl-<hex>\) and home/);
    expect(() => checkVolumeCreate({ ...ok, Driver: "nfs" })).toThrow(/local driver/);
    expect(() => checkVolumeCreate({ ...ok, DriverOpts: { type: "none", o: "bind", device: "/" } })).toThrow(
      /size quota/,
    );
    expect(() => checkVolumeCreate({ ...ok, Labels: { "inferazo.role": "desk-downloads" } })).toThrow(/tenant/);
    expect(route("POST", "/volumes/create").kind).toBe("volume-create");
    expect(route("DELETE", `/volumes/iz-desk-dl-${"b".repeat(32)}`)).toMatchObject({
      kind: "volume",
      action: "delete",
    });
  });

  it("leaves other sandboxes as they were (the bot run is still accepted)", () => {
    expect(() =>
      checkCreate(bot(), { ...dp, images: [...dp.images, { name: "inferazo/bot-sandbox:latest" }] }),
    ).not.toThrow();
  });
});
