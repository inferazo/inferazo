import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Production pulls release images from GHCR and never builds (dockerd on the shared server crashed in BuildKit
// during a build on 17 Dec 2026). These checks keep the compose files, the dev build override and the GPU-box build
// script describing the same images.
const root = path.resolve(import.meta.dirname, "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const saas = read("infra/docker-compose.saas.yml");
const onprem = read("infra/docker-compose.onprem.yml");
const buildFile = read("infra/docker-compose.build.yml");
// The hosted service's build script is not in the public repository (scripts/export-public.sh).
const buildPush = existsSync(path.join(root, "infra/scripts/build-push.sh"))
  ? read("infra/scripts/build-push.sh")
  : null;
const IMAGE = /ghcr\.io\/(?:mwitiderrick|inferazo)\/inferazo-stack-([a-z-]+):\$\{INFERAZO_TAG:-latest\}/g;
// The hosted service pulls its own private images; self-hosters pull the public ones that
// .github/workflows/images.yml publishes from github.com/inferazo/inferazo.
const owner = (yml: string) => (yml === saas ? "mwitiderrick" : "inferazo");
const workflow = read(".github/workflows/images.yml");

const ghcrServices = (yml: string) => new Set([...yml.matchAll(IMAGE)].map((m) => m[1]));

describe("release images", () => {
  it("saas and onprem compose files never build", () => {
    for (const yml of [saas, onprem]) expect(yml).not.toMatch(/^\s+build:/m);
  });

  it("every GHCR image is built by the build override and by build-push.sh", () => {
    const want = [
      "bot-sandbox",
      "code-workspace",
      "desk",
      "embedder",
      "media-render",
      "parser",
      "stt",
      "web",
      "worker",
    ];
    expect([...ghcrServices(saas)].sort()).toEqual(want);
    // The stdio MCP sandbox runs only on the office's own server.
    const all = [...want, "mcp-sandbox", "meetbot"].sort();
    expect([...ghcrServices(onprem)].sort()).toEqual(all);
    const overridden = [...buildFile.matchAll(/^ {2}([a-z-]+):\n {4}build:/gm)].map((m) => m[1]).sort();
    expect(overridden).toEqual(all);
    if (buildPush) {
      const scripted = [...buildPush.matchAll(/^ {2}"([a-z-]+)\|/gm)].map((m) => m[1]).sort();
      expect(scripted).toEqual(all);
    }
    const published = [...workflow.matchAll(/^ {10}- "([a-z-]+)\|/gm)].map((m) => m[1]).sort();
    expect(published).toEqual(all);
  });

  it("each compose file pulls only its own registry's images", () => {
    expect(saas).not.toContain("ghcr.io/inferazo/");
    expect(onprem).not.toContain("ghcr.io/mwitiderrick/");
  });

  it("the web app's desk image is on the proxy's allow-list and is its only desk image", () => {
    for (const yml of [saas, onprem]) {
      const desk = /DESK_IMAGE: (\S+)/.exec(yml)?.[1];
      expect(desk).toBe(`ghcr.io/${owner(yml)}/inferazo-stack-desk:\${INFERAZO_TAG:-latest}`);
      const allowed = /DOCKER_PROXY_IMAGES: \$\{DOCKER_PROXY_IMAGES:-(.+)\}$/m.exec(yml)?.[1] ?? "";
      // The hosted service runs desktops as microVMs (docs/security/desk-isolation.md): no desk containers there.
      if (yml === saas) expect(allowed.split(",")).not.toContain(desk);
      else expect(allowed.split(",")).toContain(desk);
      expect(/DOCKER_PROXY_DESK_IMAGES: (\S+)/.exec(yml)?.[1]).toBe(desk);
      expect(yml).toMatch(/DESK_NETWORK: inferazo-desk/);
      expect(yml).toMatch(/desk:\n {4}name: inferazo-desk\n {4}internal: true/);
    }
  });

  it("the hosted service's socket proxy creates no desk containers, and gVisor ones only if turned back on", () => {
    expect(saas).toMatch(/DOCKER_PROXY_ROLES: \$\{DOCKER_PROXY_ROLES:-bot-sandbox\}/);
    expect(saas).toMatch(/DOCKER_PROXY_EXEC_ROLES: \$\{DOCKER_PROXY_EXEC_ROLES:-none\}/);
    expect(saas).toMatch(/DOCKER_PROXY_DESK_RUNTIME: runsc/);
    expect(saas).toMatch(/DESK_HOST_SOCKET: \$\{DESK_HOST_SOCKET:-\}/);
    expect(saas).toMatch(/- \/var\/lib\/inferazo-desk\/api:\/run\/inferazo-desk-api\n/);
    expect(saas).toMatch(/desk-proxy:\n {4}profiles: \[docker-desks\]/);
  });

  it("the worker's sandbox image is on the proxy's allow-list, string for string", () => {
    for (const yml of [saas, onprem]) {
      const sandbox = /BOT_SANDBOX_IMAGE: (\S+)/.exec(yml)?.[1];
      const allowed = /DOCKER_PROXY_IMAGES: \$\{DOCKER_PROXY_IMAGES:-(.+)\}$/m.exec(yml)?.[1] ?? "";
      expect(sandbox).toBe(`ghcr.io/${owner(yml)}/inferazo-stack-bot-sandbox:\${INFERAZO_TAG:-latest}`);
      expect(allowed.split(",")[0]).toBe(sandbox);
    }
  });

  it("the web app's Create render image is the proxy's only render image, string for string", () => {
    for (const yml of [saas, onprem]) {
      const image = /CREATE_RENDER_IMAGE: (\S+)/.exec(yml)?.[1];
      const allowed = /DOCKER_PROXY_RENDER_IMAGES: \$\{DOCKER_PROXY_RENDER_IMAGES:-(.+)\}$/m.exec(yml)?.[1] ?? "";
      expect(image).toBe(`ghcr.io/${owner(yml)}/inferazo-stack-media-render:\${INFERAZO_TAG:-latest}`);
      expect(allowed.split(",")).toEqual([image]);
      // The bot worker carries the same image so it offers the Create tools whenever the web app renders.
      expect([...yml.matchAll(/CREATE_RENDER_IMAGE: (\S+)/g)].map((m) => m[1])).toEqual([image, image]);
      const volume = /CREATE_RENDER_VOLUME: (\S+)/.exec(yml)?.[1] ?? "";
      expect(/DOCKER_PROXY_SCRATCH_VOLUMES: (\S+)/.exec(yml)?.[1]?.split(",")).toContain(volume);
    }
  });

  it("the web app's code workspace image is on the proxy's code allow-list, string for string", () => {
    for (const yml of [saas, onprem]) {
      const image = /CODE_WS_IMAGE: (\S+)/.exec(yml)?.[1];
      const allowed = /DOCKER_PROXY_CODE_IMAGES: \$\{DOCKER_PROXY_CODE_IMAGES:-(.+)\}$/m.exec(yml)?.[1] ?? "";
      expect(image).toBe(`ghcr.io/${owner(yml)}/inferazo-stack-code-workspace:\${INFERAZO_TAG:-latest}`);
      expect(allowed.split(",")[0]).toBe(image);
      // The volume the sandboxes' folders live on is the one the web app writes, and the proxy allows only it.
      const vol = /CODE_WS_VOLUME: (\S+)/.exec(yml)?.[1];
      expect(yml).toMatch(new RegExp(`DOCKER_PROXY_SCRATCH_VOLUMES: .*${vol}`));
    }
  });
});
