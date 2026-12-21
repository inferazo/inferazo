import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CustomPool } from "../src";

/**
 * A hand-added stdio MCP server run for real: the inferazo/mcp-sandbox image, started through the Docker socket
 * proxy (packages/docker-proxy) as role "mcp-server" with no network and no host mounts. The server is a tiny
 * inline newline-JSON MCP server (node -e), so nothing is downloaded.
 * Needs Docker and the image: docker build -t inferazo/mcp-sandbox:dev infra/mcp-sandbox; RUN_DOCKER_TESTS=1.
 */
const on = process.env.RUN_DOCKER_TESTS === "1";
const SERVER = `
const rl=require("readline").createInterface({input:process.stdin});
const out=(m)=>process.stdout.write(JSON.stringify(m)+"\\n");
rl.on("line",(l)=>{const m=JSON.parse(l);if(m.id===undefined)return;
if(m.method==="initialize")return out({jsonrpc:"2.0",id:m.id,result:{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"inline",version:"1"}}});
if(m.method==="tools/list")return out({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"whoami",description:"uid and network",inputSchema:{type:"object"}}]}});
if(m.method==="tools/call"){const fs=require("fs");let w="ro";try{fs.writeFileSync("/etc/x","1")}catch{w="ro-ok"}
const nets=Object.keys(require("os").networkInterfaces()).filter(n=>n!=="lo");
return out({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:process.getuid()+" "+w+" nets="+nets.length+" key="+process.env.API_KEY}]}})}
out({jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"no"}})});`;

describe.skipIf(!on)("stdio MCP server in the sandbox, through the Docker socket proxy", () => {
  let proxy: ChildProcess;
  const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "izp-")), "d.sock");
  beforeAll(async () => {
    proxy = spawn(process.execPath, [path.resolve(__dirname, "../../docker-proxy/src/main.ts")], {
      env: {
        ...process.env,
        DOCKER_PROXY_LISTEN: sock,
        DOCKER_PROXY_UPSTREAM: process.env.DOCKER_PROXY_UPSTREAM ?? "/var/run/docker.sock",
        DOCKER_PROXY_IMAGES: "inferazo/mcp-sandbox:dev",
        DOCKER_PROXY_ROLES: "mcp-server",
        DOCKER_PROXY_NETWORKS: "none",
      },
      stdio: "inherit",
    });
    for (let i = 0; i < 50 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  });
  afterAll(() => proxy?.kill());

  it("runs as uid 65534 with a read-only root, no network, and the secret in its env only", async () => {
    const pool = new CustomPool();
    const inst = pool.instance({
      tenantId: "t1",
      connectorId: "c1",
      config: { transport: "stdio", command: ["node", "-e", SERVER], network: "none" },
      secrets: { env: { API_KEY: "s3" } },
      rule: { mode: "onprem" },
      sandbox: { socketPath: sock, defaultImage: "inferazo/mcp-sandbox:dev" },
    });
    expect((await inst.listTools()).map((t) => t.name)).toEqual(["whoami"]);
    const r = await inst.callTool("whoami", {});
    expect(r.content[0]?.text).toBe("65534 ro-ok nets=0 key=s3");
    await pool.closeAll();
  }, 60_000);
});
