import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DemoEvent } from "../src/demo-tasks.ts";
import { createEgress } from "../src/egress.ts";
import { DEFAULT_DOWNLOAD_TYPES, downloadName, fileTypeOf, isDownloadResponse } from "../src/file-types.ts";
import { hostAllowed, isInfraHost, parseAllow, siteProblem } from "../src/hosts.ts";

/**
 * Downloads, form writes, private addresses and the transfer budget, against a local "site" (an http server on
 * 127.0.0.1 standing for a public address: the dial hook maps 203.0.113.10 to it, so nothing leaves this machine).
 */
const TOKEN = "t";
const PUBLIC = "203.0.113.10";
let lookups = 0;
const answers: Record<string, string[]> = {
  "files.example.com": [PUBLIC],
  "intranet.example.com": ["10.0.0.5"],
  "meta.example.com": ["169.254.169.254"],
  "mixed.example.com": [PUBLIC, "192.168.1.9"],
};
let sitePort = 0;
let gateOpen = false;
const received: { method: string; path: string; bytes: number }[] = [];
const site = http.createServer((req, res) => {
  let bytes = 0;
  req.on("data", (c: Buffer) => {
    bytes += c.length;
  });
  req.on("end", () => {
    received.push({ method: req.method ?? "", path: req.url ?? "", bytes });
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/report.pdf") {
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="report.pdf"',
      });
      return res.end(Buffer.alloc(2048, 1));
    }
    if (u.pathname === "/tool.exe") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=tool.exe",
      });
      return res.end(Buffer.alloc(100));
    }
    if (u.pathname === "/scan.dcm") {
      res.writeHead(200, {
        "content-type": "application/dicom",
        "content-disposition": "attachment; filename=scan.dcm",
      });
      return res.end(Buffer.alloc(100));
    }
    if (u.pathname === "/big.zip") {
      // a generated stream (no file on disk, nothing real): `size` bytes in 64 KiB pieces, with or without a length
      const size = Number(u.searchParams.get("size"));
      const h: Record<string, string> = {
        "content-type": "application/zip",
        "content-disposition": "attachment; filename=big.zip",
      };
      if (u.searchParams.get("len") === "1") h["content-length"] = String(size);
      res.writeHead(200, h);
      const piece = Buffer.alloc(64 * 1024, 7);
      let left = size;
      const gated = u.searchParams.get("gate") === "1";
      const pump = () => {
        // gate: after the first 1 MB, wait until the far end has received data (a proxy that held the whole file
        // before passing it on would never get there, and the test would time out)
        if (gated && left === size - 1024 * 1024 && !gateOpen) return void setTimeout(pump, 5);
        while (left > 0) {
          const n = Math.min(piece.length, left);
          left -= n;
          if (!res.write(n === piece.length ? piece : piece.subarray(0, n))) return void res.once("drain", pump);
          if (gated && left === size - 1024 * 1024 && !gateOpen) return void setTimeout(pump, 5);
        }
        res.end();
      };
      res.on("error", () => {});
      return pump();
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<p>${req.method} ok</p>`);
  });
});

function egress(allowPrivate: boolean) {
  return createEgress({
    controlToken: TOKEN,
    allowPrivate,
    resolve: async (h) => {
      lookups++;
      return answers[h] ?? [PUBLIC];
    },
    dial: (a) => (a === PUBLIC || a === "10.0.0.5" ? "127.0.0.1" : a),
  });
}
const onprem = egress(true);
const trial = egress(false);
const ports = { onprem: { proxy: 0, control: 0 }, trial: { proxy: 0, control: 0 } };

beforeAll(async () => {
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  sitePort = (site.address() as AddressInfo).port;
  for (const [k, e] of [
    ["onprem", onprem],
    ["trial", trial],
  ] as const) {
    await new Promise<void>((r) => e.proxy.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => e.control.listen(0, "127.0.0.1", r));
    ports[k] = { proxy: (e.proxy.address() as AddressInfo).port, control: (e.control.address() as AddressInfo).port };
  }
});
afterAll(() => {
  site.close();
  for (const e of [onprem, trial]) {
    e.proxy.close();
    e.control.close();
  }
});

type Which = keyof typeof ports;
function via(w: Which, method: string, path: string, body?: string) {
  return new Promise<{ status: number; bytes: number; text: string; aborted: boolean }>((resolve, reject) => {
    const headers = body ? { "content-length": String(Buffer.byteLength(body)) } : {};
    const req = http.request({ host: "127.0.0.1", port: ports[w].proxy, method, path, headers }, (res) => {
      let bytes = 0;
      const head: Buffer[] = [];
      let aborted = false;
      res.on("data", (b: Buffer) => {
        bytes += b.length;
        if (bytes >= 512 * 1024) gateOpen = true;
        if (head.length < 4) head.push(b);
      });
      res.on("aborted", () => {
        aborted = true;
      });
      res.on("error", () => {
        aborted = true;
      });
      res.on("close", () =>
        resolve({ status: res.statusCode ?? 0, bytes, text: Buffer.concat(head).toString("latin1"), aborted }),
      );
    });
    req.on("error", (e) =>
      String(e).includes("socket hang up") ? resolve({ status: 0, bytes: 0, text: "", aborted: true }) : reject(e),
    );
    req.end(body);
  });
}
const control = (w: Which, method: string, path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${ports[w].control}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const events = async (w: Which, since: number) =>
  ((await (await control(w, "GET", `/__events?ip=127.0.0.1&since=${since}`)).json()) as { events: DemoEvent[] }).events;
const url = (host: string, path: string) => `http://${host}:${sitePort}${path}`;

describe("allow-list rules (shared by the web app and the proxy)", () => {
  it("has no length limit, takes wildcards, and refuses our own services and internal names in the trial", () => {
    const many = Array.from({ length: 1200 }, (_, i) => `site${i}.example.org`);
    expect(parseAllow(many.join("\n"))).toHaveLength(1200);
    expect(parseAllow("https://Docs.Example.com/path?q=1, *.example.org  example.org.")).toEqual([
      "docs.example.com",
      "*.example.org",
      "example.org",
    ]);
    expect(hostAllowed("a.b.example.org", ["*.example.org"])).toBe(true);
    const trial = { publicOnly: true };
    expect(siteProblem("*.example.org", trial)).toBeNull();
    expect(siteProblem("app.inferazo.com", trial)).toMatch(/our own/);
    expect(siteProblem("*.inferazo.com", trial)).toMatch(/our own/);
    expect(siteProblem("*.com", trial)).toMatch(/too wide/);
    expect(siteProblem("intranet", trial)).toMatch(/not a site name/);
    expect(siteProblem("hr.corp", trial)).toMatch(/internal name/);
    expect(siteProblem("10.1.2.3", trial)).toMatch(/private/);
    expect(siteProblem("169.254.169.254", { publicOnly: false, allowInternal: true })).toMatch(/link-local/);
    expect(siteProblem("127.0.0.1", { publicOnly: false, allowInternal: true })).toMatch(/loopback/);
    // an install: internal only once "Allow internal sites" is ticked
    expect(siteProblem("hr.corp", { publicOnly: false })).toMatch(/Allow internal/);
    expect(siteProblem("hr.corp", { publicOnly: false, allowInternal: true })).toBeNull();
    expect(siteProblem("intranet", { publicOnly: false, allowInternal: true })).toBeNull();
    expect(siteProblem("10.1.2.3", { publicOnly: false, allowInternal: true })).toBeNull();
    expect(siteProblem("web", { publicOnly: false, allowInternal: true })).toMatch(/our own/);
    expect(isInfraHost("files.acme.test", ["*.acme.test"])).toBe(true);
  });

  it("knows file types by name first, then by Content-Type", () => {
    expect(fileTypeOf("Scan 1.DCM")).toBe("dicom");
    expect(fileTypeOf("brain.nii.gz")).toBe("nifti");
    expect(fileTypeOf("photo.jpeg")).toBe("jpg");
    expect(fileTypeOf("setup.exe", "application/pdf")).toBeNull();
    expect(fileTypeOf("download", "application/pdf")).toBe("pdf");
    expect(DEFAULT_DOWNLOAD_TYPES).not.toContain("dicom");
    expect(isDownloadResponse("", "text/html")).toBe(false);
    expect(isDownloadResponse("attachment", "text/html")).toBe(true);
    expect(isDownloadResponse("", "application/dicom")).toBe(true);
    expect(downloadName("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf", "/x")).toBe("résumé.pdf");
    expect(downloadName("", "/files/../../etc/passwd")).toBe("passwd");
  });
});

describe("downloads through the egress proxy", () => {
  it("passes an allowed type under the size cap and records it", async () => {
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      maxFileBytes: 1024 * 1024,
    });
    const since = Date.now() - 1;
    const r = await via("onprem", "GET", url("files.example.com", "/report.pdf"));
    expect(r.status).toBe(200);
    expect(r.bytes).toBe(2048);
    const ev = await events("onprem", since);
    expect(ev.find((e) => e.kind === "download")).toMatchObject({ name: "report.pdf", type: "pdf", size: 2048 });
  });

  it("refuses a type that is not on the list (and DICOM until it is ticked)", async () => {
    await control("onprem", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["files.example.com"] });
    const since = Date.now() - 1;
    const exe = await via("onprem", "GET", url("files.example.com", "/tool.exe"));
    expect(exe.status).toBe(403);
    expect(exe.text).toMatch(/not on the computer's list/);
    expect((await via("onprem", "GET", url("files.example.com", "/scan.dcm"))).status).toBe(403);
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      types: [...DEFAULT_DOWNLOAD_TYPES, "dicom"],
    });
    expect((await via("onprem", "GET", url("files.example.com", "/scan.dcm"))).status).toBe(200);
    const blocked = (await events("onprem", since)).filter((e) => e.kind === "blocked");
    expect(blocked.map((e) => e.reason)).toEqual(["type", "type"]);
  });

  it("refuses a file over the cap up front when the site says its length", async () => {
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      maxFileBytes: 1024 * 1024,
    });
    const r = await via("onprem", "GET", url("files.example.com", `/big.zip?size=${3 * 1024 * 1024}&len=1`));
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/largest file allowed is 1 MB/);
  });

  it("cuts off a streamed file without a length when it runs over the cap", async () => {
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      maxFileBytes: 1024 * 1024,
    });
    const since = Date.now() - 1;
    const r = await via("onprem", "GET", url("files.example.com", `/big.zip?size=${8 * 1024 * 1024}`));
    expect(r.aborted).toBe(true);
    expect(r.bytes).toBeLessThanOrEqual(1024 * 1024 + 128 * 1024);
    const ev = await events("onprem", since);
    expect(ev.some((e) => e.kind === "blocked" && e.reason === "size")).toBe(true);
    expect(ev.some((e) => e.kind === "download")).toBe(false);
  });

  it("streams a large file (64 MB, generated) through as it arrives, never holding it whole", async () => {
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      maxFileBytes: 200 * 1024 * 1024,
    });
    gateOpen = false;
    const r = await via("onprem", "GET", url("files.example.com", `/big.zip?size=${64 * 1024 * 1024}&len=1&gate=1`));
    expect(r.status).toBe(200);
    expect(r.bytes).toBe(64 * 1024 * 1024);
    expect(gateOpen).toBe(true);
  });

  it("stops a desktop past its transfer budget, whatever the route", async () => {
    await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["files.example.com"],
      maxFileBytes: 100 * 1024 * 1024,
      budgetBytes: 2 * 1024 * 1024,
    });
    const r = await via("onprem", "GET", url("files.example.com", `/big.zip?size=${5 * 1024 * 1024}`));
    expect(r.aborted).toBe(true);
    expect((await via("onprem", "GET", url("files.example.com", "/"))).status).toBe(403);
  });
});

describe("form writes and private addresses", () => {
  it("lets forms (POST, PUT, PATCH, DELETE) through to allowed sites and logs method, host, path and size only", async () => {
    await control("trial", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["files.example.com"] });
    const since = Date.now() - 1;
    received.length = 0;
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await via("trial", m, url("files.example.com", "/forms/send?token=secret"), "name=Jane&card=4111");
      expect(r.status, m).toBe(200);
    }
    expect(received.map((x) => x.method)).toEqual(["POST", "PUT", "PATCH", "DELETE"]);
    const writes = (await events("trial", since)).filter((e) => e.kind === "write");
    expect(writes).toHaveLength(4);
    expect(writes[0]).toMatchObject({ method: "POST", host: "files.example.com", path: "/forms/send", size: 19 });
    expect(JSON.stringify(writes)).not.toMatch(/Jane|4111|secret/);
  });

  it("refuses writes to sites off the list", async () => {
    await control("trial", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["files.example.com"] });
    received.length = 0;
    expect((await via("trial", "POST", url("other.example.net", "/x"), "a=1")).status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("trial: private, link-local and mixed answers are refused at connect time (DNS rebinding)", async () => {
    await control("trial", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["intranet.example.com", "meta.example.com", "mixed.example.com"],
      internal: true, // ignored: the trial's proxy never allows private addresses
    });
    received.length = 0;
    // saved as public names; they answer with inside addresses only when the desktop connects
    for (const h of ["intranet.example.com", "meta.example.com", "mixed.example.com"]) {
      expect((await via("trial", "GET", url(h, "/"))).status, h).toBe(403);
      expect((await via("trial", "POST", url(h, "/"), "a=1")).status, h).toBe(403);
    }
    expect(received).toHaveLength(0);
  });

  it("on-prem: private addresses only with Allow internal sites; link-local never", async () => {
    await control("onprem", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["intranet.example.com", "meta.example.com"] });
    expect((await via("onprem", "GET", url("intranet.example.com", "/"))).status).toBe(403);
    const put = await control("onprem", "PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["intranet.example.com", "meta.example.com"],
      internal: true,
    });
    expect(((await put.json()) as { internal: boolean }).internal).toBe(true);
    expect((await via("onprem", "POST", url("intranet.example.com", "/"), "a=1")).status).toBe(200);
    expect((await via("onprem", "GET", url("meta.example.com", "/"))).status).toBe(403);
  });

  it("connects to the address it checked: one lookup per request, never a second", async () => {
    await control("onprem", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["files.example.com"] });
    lookups = 0;
    await via("onprem", "GET", url("files.example.com", "/"));
    expect(lookups).toBe(1);
  });

  it("an unlimited allow-list: the 1,000th site works", async () => {
    const allow = Array.from({ length: 1000 }, (_, i) => `s${i}.example.com`);
    const put = await control("trial", "PUT", "/__desk", { ip: "127.0.0.1", allow });
    expect(((await put.json()) as { allow: string[] }).allow).toHaveLength(1000);
    expect((await via("trial", "GET", url("s999.example.com", "/"))).status).toBe(200);
  });

  it("https: CONNECT is refused for off-list hosts and private answers", async () => {
    await control("trial", "PUT", "/__desk", { ip: "127.0.0.1", allow: ["intranet.example.com"] });
    const reply = await new Promise<string>((resolve) => {
      const s = net.connect(ports.trial.proxy, "127.0.0.1", () =>
        s.write("CONNECT intranet.example.com:443 HTTP/1.1\r\nHost: intranet.example.com\r\n\r\n"),
      );
      s.once("data", (b) => {
        resolve(b.toString());
        s.destroy();
      });
    });
    expect(reply).toMatch(/403/);
  });
});
