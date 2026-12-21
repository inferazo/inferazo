import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { policyFromEnv } from "@inferazo/docker-proxy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEgress } from "../lib/server/codespace/egress";
import { PiStream } from "../lib/server/codespace/pi-stream";
import { createPreviewServer, type PreviewTarget, previewBase } from "../lib/server/codespace/preview";
import { DockerWorkspace, type WorkspaceRef } from "../lib/server/codespace/sandbox";
import { initRepo, openTree, projectDirs, restore, snapshot, snapshotDiff } from "../lib/server/codespace/snapshots";
import { TEMPLATES } from "../lib/server/codespace/templates";
import { startRelay } from "../lib/server/coding/relay";
import { piModels } from "../lib/server/coding/runner";

/**
 * Ask → Code against real Docker (RUN_DOCKER_WORKSPACE=1; needs the image, CODE_WS_TEST_IMAGE, default
 * inferazo/code-workspace:dev): the docker proxy in front of the real socket, the workspace container as the web app
 * makes it, the real pi agent inside it talking to a scripted model through the relay socket, the preview through
 * the preview server and the container's socket, the diff and revert, the egress proxy, and the proxy refusing other
 * images and options. Prints the container's memory use.
 */
const RUN = process.env.RUN_DOCKER_WORKSPACE === "1";
const IMAGE = process.env.CODE_WS_TEST_IMAGE ?? "inferazo/code-workspace:dev";
const TENANT = "t-docker-test";
const PROJECT = "1d0c4e2a-0000-4000-8000-00000000d0c4";

let tmp = "";
let proxySock = "";
let proxy: http.Server;
let model: http.Server;
let modelUrl = "";
let preview: http.Server;
let previewPort = 0;
let ws: DockerWorkspace;
let ref: WorkspaceRef;
const key = "dockertestkey0123456789";
const modelRequests: any[] = [];

/** pi streams; answer with one write tool call, then with text once the tool result is back. */
function startModel(): Promise<void> {
  model = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "scripted" }] }));
      }
      const body = JSON.parse(raw);
      modelRequests.push(body);
      const toolDone = (body.messages ?? []).some((m: any) => m.role === "tool");
      const base = {
        id: `gen-${modelRequests.length}`,
        object: "chat.completion.chunk",
        created: 0,
        model: body.model,
      };
      const chunks: unknown[] = toolDone
        ? [
            {
              ...base,
              choices: [{ index: 0, delta: { role: "assistant", content: "Added the line and ran nothing else." } }],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          ]
        : [
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "edit",
                          arguments: JSON.stringify({
                            path: "index.html",
                            edits: [
                              {
                                oldText: "</main>",
                                newText: '  <p id="from-docker">Edited in the sandbox</p>\n    </main>',
                              },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((r) =>
    model.listen(0, "127.0.0.1", () => {
      modelUrl = `http://127.0.0.1:${(model.address() as net.AddressInfo).port}/v1`;
      r();
    }),
  );
}

const fetchPreview = async (p = "") => {
  const r = await fetch(`http://127.0.0.1:${previewPort}${previewBase(PROJECT, key)}${p}`);
  return { status: r.status, text: await r.text() };
};

async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => null as T);
    if (v !== null && ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(v)?.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

describe.skipIf(!RUN)("code workspace in real Docker", () => {
  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "iz-cws-docker-"));
    proxySock = path.join(tmp, "proxy.sock");
    const scratch = path.join(tmp, "codespace");
    // Imported by name at run time: proxy.ts uses .ts import paths the web app's typecheck does not allow.
    const proxyModule = "@inferazo/docker-proxy/proxy";
    const { createDockerProxy } = (await import(proxyModule)) as {
      createDockerProxy: (o: unknown) => http.Server;
    };
    proxy = createDockerProxy({
      upstream: "/var/run/docker.sock",
      policy: policyFromEnv({
        DOCKER_PROXY_IMAGES: "inferazo/bot-sandbox:latest",
        DOCKER_PROXY_CODE_IMAGES: IMAGE,
        DOCKER_PROXY_SCRATCH: scratch,
      }),
      log: () => {},
    });
    await new Promise<void>((r) => proxy.listen(proxySock, r));
    await startModel();
    const dirs = projectDirs(TENANT, PROJECT, scratch);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dirs.work, { recursive: true });
    for (const [p, c] of Object.entries(TEMPLATES.static.files)) {
      await mkdir(path.dirname(path.join(dirs.work, p)), { recursive: true });
      await writeFile(path.join(dirs.work, p), c);
    }
    await initRepo(dirs, "Template");
    await openTree(dirs.work);
    ref = { tenantId: TENANT, projectId: PROJECT, dirs, base: previewBase(PROJECT, key), port: 5173 };
    ws = new DockerWorkspace({ image: IMAGE, socketPath: proxySock });
    await ws.stop(ref).catch(() => {});
    await ws.ensure(ref);
    await writeFile(path.join(dirs.sock, "dev.sh"), `cd /work\n${TEMPLATES.static.dev.command}\n`);
    const reg = new Map<string, PreviewTarget>([
      [
        PROJECT,
        { tenantId: TENANT, key, sock: path.join(dirs.sock, "preview.sock"), stripBase: false, port: 5173, touch() {} },
      ],
    ]);
    preview = createPreviewServer({ registry: reg });
    await new Promise<void>((r) => preview.listen(0, "127.0.0.1", r));
    previewPort = (preview.address() as net.AddressInfo).port;
  }, 120_000);

  afterAll(async () => {
    await ws?.stop(ref).catch(() => {});
    proxy?.close();
    model?.close();
    preview?.close();
    if (tmp) execFileSync("rm", ["-rf", tmp]);
  });

  it("serves the template's preview from inside the sandbox", async () => {
    const page = await until(
      () => fetchPreview(),
      (r) => r.status === 200 && r.text.includes("<main"),
      60_000,
    );
    expect(page.text).toContain("__iz_reload");
  });

  it("runs the real pi agent: it edits a file through the relay, the preview and the diff show it, revert undoes it", async () => {
    const before = await snapshot(ref.dirs, "docker/before");
    await writeFile(path.join(ref.dirs.sock, "agent", "models.json"), JSON.stringify(piModels("scripted")));
    await writeFile(path.join(ref.dirs.sock, "agent", "model"), "scripted");
    await writeFile(path.join(ref.dirs.sock, "agent", "prompt.txt"), "## Request\nAdd a line to the page.");
    const relay = await startRelay(path.join(ref.dirs.sock, "model.sock"), {
      baseUrl: modelUrl,
      model: "scripted",
      openrouter: false,
    });
    const steps: string[] = [];
    const s = new PiStream({
      stepStart: (x) => steps.push(x.summary),
      stepEnd: (x) => x.failed && steps.push(`failed: ${x.output}`),
    });
    const out: string[] = [];
    const r = await ws.exec(ref, ["iz-agent"], (c, k) => (k === "out" ? s.push(c) : out.push(c)), {
      timeoutMs: 120_000,
    });
    s.end();
    await relay.close();
    expect(r.exitCode, out.join("")).toBe(0);
    expect(steps).toContain("edited index.html");
    expect(steps.filter((x) => x.startsWith("failed"))).toEqual([]);
    expect(s.reply).toContain("Added the line");
    expect(modelRequests.length).toBeGreaterThanOrEqual(2);
    // The model saw the tools pi offers, and nothing of the host.
    expect(JSON.stringify(modelRequests[0].tools ?? [])).toContain("edit");
    const page = await until(
      () => fetchPreview(),
      (x) => x.text.includes("from-docker"),
    );
    expect(page.status).toBe(200);
    const after = await snapshot(ref.dirs, "docker/after");
    const diff = await snapshotDiff(ref.dirs, before, after);
    expect(diff.map((f) => f.path)).toEqual(["index.html"]);
    expect(diff[0]?.diff).toMatch(/\n\+\s+<p id="from-docker">/);
    await restore(ref.dirs, ["index.html"], before);
    expect(await readFile(path.join(ref.dirs.work, "index.html"), "utf8")).not.toContain("from-docker");
    await until(
      () => fetchPreview(),
      (x) => !x.text.includes("from-docker"),
    );
  }, 180_000);

  it("has no network: only the egress socket, which refuses hosts off the list", async () => {
    const seen: string[] = [];
    const eg = await startEgress(path.join(ref.dirs.sock, "egress.sock"), {
      policy: () => ({ registryOpen: false, extraHosts: [] }),
      onDecision: (d) => seen.push(`${d.host}:${d.allowed}`),
    });
    const probe = [
      "node -e \"require('https').get('https://example.com',r=>console.log('EXAMPLE',r.statusCode)).on('error',e=>console.log('EXAMPLE ERR',e.message))\"",
      "node -e \"require('net').connect(80,'1.1.1.1').on('connect',()=>console.log('DIRECT OK')).on('error',e=>console.log('DIRECT ERR',e.code))\"",
    ].join("; ");
    const outs: string[] = [];
    await ws.exec(ref, ["iz-run", probe], (c) => outs.push(c), { timeoutMs: 60_000 });
    const text = outs.join("");
    expect(text).toMatch(/EXAMPLE (ERR|403)/);
    expect(text).toMatch(/DIRECT ERR/);
    expect(text).not.toContain("DIRECT OK");
    expect(seen).toContain("example.com:false");
    await eg.close();
  }, 120_000);

  it("the proxy refuses other images, a network and a host mount in the workspace role, and shells by exec", async () => {
    const post = (p: string, body: unknown) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          { socketPath: proxySock, method: "POST", path: p, headers: { "content-type": "application/json" } },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    const spec = (await import("../lib/server/codespace/sandbox")).codeWorkspaceSpec(
      { image: IMAGE, socketPath: "" },
      ref,
    );
    const bad = [
      { ...spec, Image: "alpine:3" },
      { ...spec, HostConfig: { ...spec.HostConfig, NetworkMode: "bridge" } },
      {
        ...spec,
        HostConfig: {
          ...spec.HostConfig,
          Mounts: [...spec.HostConfig.Mounts, { Type: "bind", Source: "/", Target: "/host" }],
        },
      },
      { ...spec, HostConfig: { ...spec.HostConfig, Privileged: true } },
      { ...spec, Labels: { ...spec.Labels, "inferazo.role": "bot-sandbox" } },
    ];
    for (const b of bad) expect(await post("/containers/create?name=iz-cws-evil", b)).toBe(403);
    const name = execFileSync("docker", [
      "ps",
      "--filter",
      `label=inferazo.project=${PROJECT}`,
      "--format",
      "{{.Names}}",
    ])
      .toString()
      .trim();
    expect(await post(`/containers/${name}/exec`, { Cmd: ["sh", "-c", "id"], AttachStdout: true })).toBe(403);
    expect(await post(`/containers/${name}/exec`, { Cmd: ["iz-run"], Env: ["A=1"], AttachStdout: true })).toBe(403);
  });

  it("stays within its limits (memory reported)", () => {
    const name = execFileSync("docker", [
      "ps",
      "--filter",
      `label=inferazo.project=${PROJECT}`,
      "--format",
      "{{.Names}}",
    ])
      .toString()
      .trim();
    const inspect = JSON.parse(execFileSync("docker", ["inspect", name]).toString())[0];
    expect(inspect.HostConfig.Memory).toBe(1024 * 1024 * 1024);
    expect(inspect.HostConfig.NanoCpus).toBe(1e9);
    expect(inspect.HostConfig.NetworkMode).toBe("none");
    expect(inspect.HostConfig.Privileged).toBe(false);
    expect(inspect.Config.User).toBe("65534:65534");
    const stats = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", name]).toString().trim();
    console.log(`code workspace memory (static preview running, agent finished): ${stats}`);
  });

  it("opens what the sandbox made private, so deleting the project can remove it", async () => {
    await ws.exec(ref, ["iz-run", "mkdir -p /home/iz/.local/share/x && chmod 700 /home/iz/.local"], () => {});
    const { rm, stat } = await import("node:fs/promises");
    expect((await stat(path.join(ref.dirs.home, ".local"))).mode & 0o777).toBe(0o700);
    await ws.exec(ref, ["iz-stop", "open"], () => {});
    await rm(path.join(ref.dirs.home, ".local"), { recursive: true });
  });
});
