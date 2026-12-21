import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderSpec } from "@inferazo/create";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkCreate,
  checkExec,
  PROXY_LABEL,
  type ProxyPolicy,
  policyFromEnv,
  RENDER_ROLE,
  Refused,
} from "../src/policy.ts";
import { createDockerProxy } from "../src/proxy.ts";

const IMAGE = "inferazo/media-render:latest";
const policy: ProxyPolicy = policyFromEnv({
  DOCKER_PROXY_IMAGES: "inferazo/bot-sandbox:latest",
  DOCKER_PROXY_CODE_IMAGES: "inferazo/code-workspace:latest",
  DOCKER_PROXY_RENDER_IMAGES: IMAGE,
  DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_render,inferazo_codespace",
});

/** A render exactly as packages/create/src/executor.ts renderSpec makes it. */
const job = (): any =>
  renderSpec(
    { image: IMAGE, socketPath: "/x", volume: "inferazo_render", volumeDir: "/render" },
    { tenantId: "t1", jobId: "j1", dir: "/render/t1/j1" },
  );
const refused = (b: unknown) => () => checkCreate(b, policy);

describe("docker proxy: media renders", () => {
  it("accepts the render as the web app makes it", () => {
    const out = checkCreate(job(), policy) as any;
    expect(out.Labels[PROXY_LABEL]).toBe("1");
    expect(out.Labels["inferazo.role"]).toBe(RENDER_ROLE);
    expect(out.HostConfig.NetworkMode).toBe("none");
    expect(out.HostConfig.Mounts.find((m: any) => m.Target === "/in").ReadOnly).toBe(true);
  });

  it("is off unless DOCKER_PROXY_RENDER_IMAGES names the image", () => {
    const off = policyFromEnv({ DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_render" });
    expect(() => checkCreate(job(), off)).toThrow(Refused);
  });

  it("refuses other images in the render role, and the render image in another role", () => {
    const a = job();
    a.Image = "inferazo/bot-sandbox:latest";
    expect(refused(a)).toThrow(/runs only|not a media render image/);
    const b = job();
    b.Labels["inferazo.role"] = "bot-sandbox";
    expect(refused(b)).toThrow(/runs only as a media render/);
    const c = job();
    c.Labels["inferazo.role"] = "code-workspace";
    expect(refused(c)).toThrow(Refused);
  });

  it("refuses any network", () => {
    for (const n of ["inferazo-bots", "bridge", "host"]) {
      const s = job();
      s.HostConfig.NetworkMode = n;
      expect(refused(s)).toThrow(Refused);
    }
  });

  it("refuses a command, extra or writable /in mounts, binds, and mixing two jobs' folders", () => {
    const cmd = job();
    cmd.Cmd = ["sh", "-c", "curl evil"];
    expect(refused(cmd)).toThrow(/own command/);
    const ep = job();
    ep.Entrypoint = ["sh"];
    expect(refused(ep)).toThrow(/own command/);
    const extra = job();
    extra.HostConfig.Mounts.push({
      Type: "volume",
      Source: "inferazo_render",
      Target: "/x",
      VolumeOptions: { Subpath: "t1/j1/x" },
    });
    expect(refused(extra)).toThrow(/exactly \/in and \/out/);
    const rw = job();
    rw.HostConfig.Mounts[0].ReadOnly = false;
    expect(refused(rw)).toThrow(/read-only/);
    const other = job();
    other.HostConfig.Mounts[1].VolumeOptions.Subpath = "t2/j9/out";
    expect(refused(other)).toThrow(/same job/);
    const tmp = job();
    tmp.HostConfig.Tmpfs["/home"] = "rw";
    expect(refused(tmp)).toThrow(/tmpfs/);
    const bind = job();
    bind.HostConfig.Mounts[0] = { Type: "bind", Source: "/etc", Target: "/in", ReadOnly: true };
    expect(refused(bind)).toThrow(Refused);
  });

  it("caps memory, CPU and processes, and needs init and its labels", () => {
    const mem = job();
    mem.HostConfig.Memory = mem.HostConfig.MemorySwap = 8 * 1024 ** 3;
    expect(refused(mem)).toThrow(/memory|4096 MB/);
    const cpu = job();
    cpu.HostConfig.NanoCpus = 4e9;
    expect(refused(cpu)).toThrow(/CPU/);
    const pids = job();
    pids.HostConfig.PidsLimit = 4096;
    expect(refused(pids)).toThrow(/process/);
    const init = job();
    init.HostConfig.Init = false;
    expect(refused(init)).toThrow(/init/);
    const label = job();
    delete label.Labels["inferazo.job"];
    expect(refused(label)).toThrow(/inferazo.job/);
    const root = job();
    root.User = "0";
    expect(refused(root)).toThrow(/65534/);
    const rwroot = job();
    rwroot.HostConfig.ReadonlyRootfs = false;
    expect(refused(rwroot)).toThrow(/read-only/);
  });

  it("refuses exec into a render", () => {
    const labels = { [PROXY_LABEL]: "1", "inferazo.role": RENDER_ROLE };
    expect(() => checkExec({ Cmd: ["sh"] }, labels, policy)).toThrow(/refused/);
  });
});

describe("docker proxy: renders per tenant", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "izrender-"));
  const upstreamSock = path.join(dir, "docker.sock");
  const proxySock = path.join(dir, "proxy.sock");
  let running = 0;
  const created: string[] = [];
  const upstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/containers/json")) {
      const filters = decodeURIComponent(req.url.split("filters=")[1] ?? "");
      const forTenant = filters.includes("inferazo.tenant=t1") ? running : 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.from({ length: forTenant }, (_, i) => ({ Id: `c${i}` }))));
      return;
    }
    if (req.url?.startsWith("/containers/create")) {
      created.push(req.url);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ Id: "new" }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  const proxy = createDockerProxy({
    policy: { ...policy, render: { ...policy.render, perTenant: 1 } },
    upstream: upstreamSock,
  });
  const ready = Promise.all([
    new Promise<void>((r) => upstream.listen(upstreamSock, r)),
    new Promise<void>((r) => proxy.listen(proxySock, r)),
  ]);
  afterAll(() => {
    upstream.close();
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (body: unknown) =>
    new Promise<number>((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const r = http.request(
        {
          socketPath: proxySock,
          method: "POST",
          path: "/containers/create?name=x",
          headers: { "content-type": "application/json", "content-length": data.length },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      r.on("error", reject);
      r.end(data);
    });

  it("allows the first render and refuses a second one at the same time for the same workspace", async () => {
    await ready;
    running = 0;
    expect(await create(job())).toBe(201);
    running = 1;
    expect(await create(job())).toBe(403);
    // Another workspace is not held up.
    const other = job();
    other.Labels["inferazo.tenant"] = "t2";
    other.HostConfig.Mounts = other.HostConfig.Mounts.map((m: any) => ({
      ...m,
      VolumeOptions: { ...m.VolumeOptions, Subpath: m.VolumeOptions.Subpath.replace("t1/", "t2/") },
    }));
    expect(await create(other)).toBe(201);
    expect(created.length).toBe(2);
  });
});
