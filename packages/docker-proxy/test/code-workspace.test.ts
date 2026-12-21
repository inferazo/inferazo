import { describe, expect, it } from "vitest";
import {
  CODE_ROLE,
  checkCreate,
  checkExec,
  PROXY_LABEL,
  type ProxyPolicy,
  policyFromEnv,
  Refused,
} from "../src/policy.ts";

const IMAGE = "inferazo/code-workspace:latest";
const policy: ProxyPolicy = policyFromEnv({
  DOCKER_PROXY_IMAGES: "inferazo/bot-sandbox:latest",
  DOCKER_PROXY_CODE_IMAGES: IMAGE,
  DOCKER_PROXY_SCRATCH: "/srv/scratch",
  DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_codespace",
});

/** A code workspace exactly as apps/web/lib/server/codespace/sandbox.ts codeWorkspaceSpec makes it. */
const ws = (): any => ({
  Image: IMAGE,
  User: "65534:65534",
  WorkingDir: "/work",
  Env: ["HOME=/home/iz", "IZ_BASE=/ask/code/preview/p1/k/", "IZ_PORT=5173"],
  Labels: { "inferazo.role": CODE_ROLE, "inferazo.tenant": "t1", "inferazo.project": "p1" },
  HostConfig: {
    NetworkMode: "none",
    ReadonlyRootfs: true,
    Tmpfs: { "/tmp": "rw,nosuid,size=256m" },
    Mounts: ["work", "sock", "home"].map((d) => ({
      Type: "volume",
      Source: "inferazo_codespace",
      Target: d === "home" ? "/home/iz" : `/${d}`,
      VolumeOptions: { Subpath: `t1/p-abc/${d}` },
    })),
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges"],
    Memory: 1024 * 1024 * 1024,
    MemorySwap: 1024 * 1024 * 1024,
    NanoCpus: 1e9,
    PidsLimit: 512,
    Init: true,
    IpcMode: "private",
  },
});
const refused = (b: unknown) => () => checkCreate(b, policy);

describe("docker proxy: code workspaces", () => {
  it("accepts the workspace as the web app makes it", () => {
    const out = checkCreate(ws(), policy) as any;
    expect(out.Labels[PROXY_LABEL]).toBe("1");
  });

  it("is off unless DOCKER_PROXY_CODE_IMAGES names the image", () => {
    const off = policyFromEnv({ DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_codespace" });
    expect(() => checkCreate(ws(), off)).toThrow(Refused);
  });

  it("refuses other images in the workspace role, and the workspace image in another role", () => {
    for (const image of ["node:24", "inferazo/bot-sandbox:latest", "inferazo/code-workspace:evil", "alpine"]) {
      const s = ws();
      s.Image = image;
      expect(refused(s)).toThrow(Refused);
    }
    for (const role of ["bot-sandbox", "code-sandbox", "desk", "anything"]) {
      const s = ws();
      s.Labels["inferazo.role"] = role;
      expect(refused(s)).toThrow(Refused);
    }
  });

  it("refuses a network, a command, host mounts, extra mounts, privileges and bigger limits", () => {
    const cases: [string, (s: any) => void][] = [
      ["network", (s) => (s.HostConfig.NetworkMode = "bridge")],
      ["host network", (s) => (s.HostConfig.NetworkMode = "host")],
      ["cmd", (s) => (s.Cmd = ["sh", "-c", "curl evil"])],
      ["entrypoint", (s) => (s.Entrypoint = ["sh"])],
      ["bind", (s) => (s.HostConfig.Binds = ["/srv/scratch/x:/work"])],
      [
        "docker socket",
        (s) => s.HostConfig.Mounts.push({ Type: "bind", Source: "/var/run/docker.sock", Target: "/d" }),
      ],
      ["4th mount", (s) => s.HostConfig.Mounts.push({ ...s.HostConfig.Mounts[0], Target: "/x" })],
      ["other volume", (s) => (s.HostConfig.Mounts[0].Source = "inferazo_pg")],
      ["escaping subpath", (s) => (s.HostConfig.Mounts[0].VolumeOptions.Subpath = "t1/../t2/work")],
      ["extra tmpfs", (s) => (s.HostConfig.Tmpfs = { "/tmp": "", "/run": "" })],
      ["privileged", (s) => (s.HostConfig.Privileged = true)],
      ["cap add", (s) => (s.HostConfig.CapAdd = ["NET_ADMIN"])],
      ["writable root", (s) => (s.HostConfig.ReadonlyRootfs = false)],
      ["no init", (s) => (s.HostConfig.Init = false)],
      ["2 GB", (s) => (s.HostConfig.Memory = s.HostConfig.MemorySwap = 2048 * 1024 * 1024)],
      ["2 CPUs", (s) => (s.HostConfig.NanoCpus = 2e9)],
      ["pids", (s) => (s.HostConfig.PidsLimit = 100000)],
      ["no pids", (s) => delete s.HostConfig.PidsLimit],
      ["root", (s) => (s.User = "0")],
      ["port", (s) => (s.HostConfig.PortBindings = { "5173/tcp": [{ HostPort: "5173" }] })],
      ["host pid", (s) => (s.HostConfig.PidMode = "host")],
      ["no tenant", (s) => delete s.Labels["inferazo.tenant"]],
      ["odd tenant", (s) => (s.Labels["inferazo.tenant"] = "t1,inferazo.role=desk")],
      ["seccomp off", (s) => s.HostConfig.SecurityOpt.push("seccomp=unconfined")],
    ];
    for (const [name, mut] of cases) {
      const s = ws();
      mut(s);
      expect(refused(s), name).toThrow(Refused);
    }
  });

  it("runs only the image's helpers by exec, with no environment and no terminal", () => {
    const labels = { [PROXY_LABEL]: "1", "inferazo.role": CODE_ROLE };
    for (const c of ["iz-agent", "iz-setup", "iz-stop", "iz-dev", "iz-run"])
      expect(() => checkExec({ Cmd: [c], AttachStdout: true }, labels, policy)).not.toThrow();
    for (const body of [
      { Cmd: ["sh", "-c", "id"] },
      { Cmd: ["bash"] },
      { Cmd: ["iz-run"], Env: ["OPENROUTER_API_KEY=x"] },
      { Cmd: ["iz-run"], Tty: true },
      { Cmd: ["iz-run"], User: "0" },
      { Cmd: ["iz-run"], Privileged: true },
      { Cmd: [] },
    ])
      expect(() => checkExec(body, labels, policy), JSON.stringify(body)).toThrow(Refused);
    // Not into a container this proxy did not create, and the bot helpers are not workspace helpers.
    expect(() => checkExec({ Cmd: ["iz-run"] }, { "inferazo.role": CODE_ROLE }, policy)).toThrow(Refused);
  });
});
