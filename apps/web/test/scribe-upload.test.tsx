// @vitest-environment happy-dom
/**
 * Scribe uploads in the browser: a part refused by the proxy (413, an HTML page) ends in a message and the button
 * comes back; a file over 500 MB is refused before anything is sent. Plus the chunked-upload helper itself: progress, resume, retry.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScribeTab } from "../app/(app)/ask/scribe-tab";
import { chunkedUpload, UploadError } from "../lib/chunked-upload";
import { SCRIBE_LIMITS } from "../lib/scribe-ui";
import { click, flush, render } from "./dom";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));
vi.mock("@/lib/mode-context", () => ({ useMode: () => ({ mode: "saas" }), WhereItRuns: () => null }));

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
const ok = (body: unknown, status = 200) => Response.json(body, { status });
const session = (over: Record<string, unknown> = {}) => ({
  id: "up1",
  partBytes: 8,
  partsTotal: 3,
  partsDone: [] as number[],
  status: "open",
  ...over,
});

/** fetch stand-in: records every call; routes by "METHOD path". */
function fakeFetch(route: Route) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url, body: init.body });
    return route(url, init);
  }) as typeof fetch;
  return { f, calls };
}

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

async function pick(el: HTMLElement, file: File) {
  const input = el.querySelector<HTMLInputElement>("#scribe-upload")!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  for (let i = 0; i < 10; i++) await flush();
}

async function mountTab(route: Route) {
  const { f, calls } = fakeFetch((url, init) => {
    if (url === "/api/scribe") return ok({ notes: [] });
    if (url === "/api/scribe/templates")
      return ok({
        templates: [{ id: "meeting", name: "General meeting", hint: "", kind: "general", headings: [] }],
        custom: [],
        last: "meeting",
        canManage: false,
      });
    return route(url, init);
  });
  vi.stubGlobal("fetch", f);
  const r = await render(<ScribeTab />);
  await flush();
  await click(r.el.querySelector("#scribe-consent")!);
  return { ...r, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("Scribe upload in the browser", () => {
  it("a 413 from the proxy shows a message and gives the upload button back (never stuck on Uploading)", async () => {
    const { el, calls, unmount } = await mountTab((url, init) => {
      if (url === "/api/packs") return ok({ packs: [{ id: "scribe", installed: true }], canManage: true });
      if (url === "/api/uploads" && init.method === "POST")
        return ok({ upload: session({ partBytes: 8 * 1048576, partsTotal: 1 }) }, 201);
      if (url.includes("/parts/"))
        return new Response("<html><body><h1>413 Request Entity Too Large</h1></body></html>", {
          status: 413,
          headers: { "content-type": "text/html" },
        });
      return ok({});
    });
    await pick(el, new File(["x".repeat(100)], "consult.mp4", { type: "video/mp4" }));
    expect(el.querySelector(".err")?.textContent).toContain("too large (413)");
    expect(el.textContent).not.toContain("Uploading");
    expect(el.querySelector('label[for="scribe-upload"]')?.textContent).toBe("Upload audio or video");
    expect(el.textContent).not.toContain("Cancel upload");
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
    unmount();
  });

  it("over 500 MB is refused before anything is sent, with the plain limits", async () => {
    const { el, calls, unmount } = await mountTab((url) =>
      url === "/api/packs" ? ok({ packs: [{ id: "scribe", installed: true }], canManage: true }) : ok({}),
    );
    const big = new File(["x"], "long.mov", { type: "video/quicktime" });
    Object.defineProperty(big, "size", { value: 501 * 1024 * 1024 });
    await pick(el, big);
    expect(el.querySelector(".err")?.textContent).toBe(SCRIBE_LIMITS);
    expect(SCRIBE_LIMITS).toBe("Files up to 60 minutes / 500 MB");
    expect(calls.some((c) => c.url.startsWith("/api/uploads"))).toBe(false);
    unmount();
  });

  it("shows progress and Cancel while sending, then stops and cancels on the server", async () => {
    let release: () => void = () => {};
    const { el, calls, unmount } = await mountTab((url, init) => {
      if (url === "/api/packs") return ok({ packs: [{ id: "scribe", installed: true }], canManage: true });
      if (url === "/api/uploads" && init.method === "POST")
        return ok({ upload: session({ partBytes: 4, partsTotal: 3 }) }, 201);
      if (url.endsWith("/parts/0")) return ok({ upload: session() });
      if (url.endsWith("/parts/1"))
        return new Promise<Response>((_, rej) => {
          init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
          release = () => rej(new Error("never"));
        });
      return ok({ ok: true });
    });
    await pick(el, new File(["123456789012"], "a.wav", { type: "audio/wav" }));
    expect(el.querySelector("progress")?.getAttribute("value")).toBe("33");
    expect(el.textContent).toContain("Uploading 33%");
    const cancel = [...el.querySelectorAll("button")].find((b) => b.textContent === "Cancel upload")!;
    await click(cancel);
    for (let i = 0; i < 5; i++) await flush();
    expect(el.querySelector(".ok")?.textContent).toBe("Upload cancelled.");
    expect(el.querySelector("progress")).toBeNull();
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/uploads/up1")).toBe(true);
    release();
    unmount();
  });
});

describe("chunkedUpload helper", () => {
  it("sends every part with progress, then completes", async () => {
    const { f, calls } = fakeFetch((url, init) => {
      if (url === "/api/uploads") return ok({ upload: session({ partBytes: 4, partsTotal: 3 }) }, 201);
      if (init.method === "PUT") return ok({ upload: session() });
      return ok({ note: { id: "n1" } }, 201);
    });
    const seen: number[] = [];
    const out = await chunkedUpload<{ note: { id: string } }>({
      kind: "scribe",
      file: new File(["0123456789"], "a.wav"),
      fetch: f,
      store: memStore(),
      onProgress: (s) => seen.push(s),
    });
    expect(out.note.id).toBe("n1");
    expect(seen).toEqual([0, 4, 8, 10]);
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual([
      "/api/uploads/up1/parts/0",
      "/api/uploads/up1/parts/1",
      "/api/uploads/up1/parts/2",
    ]);
    expect((calls[2]!.body as Blob).size).toBe(4);
    expect((calls[3]!.body as Blob).size).toBe(2);
  });

  it("resumes a session for the same file: only the missing parts are sent", async () => {
    const store = memStore();
    const file = new File(["0123456789"], "a.wav");
    store.setItem(`upload:scribe:a.wav:10:${file.lastModified}`, "up1");
    const { f, calls } = fakeFetch((url, init) => {
      if (url === "/api/uploads/up1" && (init.method ?? "GET") === "GET")
        return ok({ upload: session({ partBytes: 4, partsTotal: 3, partsDone: [0, 2] }) });
      if (init.method === "PUT") return ok({ upload: session() });
      return ok({ note: { id: "n1" } }, 201);
    });
    const seen: number[] = [];
    await chunkedUpload({ kind: "scribe", file, fetch: f, store, onProgress: (s) => seen.push(s) });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual(["/api/uploads/up1/parts/1"]);
    expect(calls.some((c) => c.url === "/api/uploads" && c.method === "POST")).toBe(false);
    expect(seen).toEqual([6, 10]);
    expect(store.m.size).toBe(0);
  });

  it("retries a part after a dropped connection, but stops with a message after three tries", async () => {
    let tries = 0;
    const { f } = fakeFetch((url, init) => {
      if (url === "/api/uploads") return ok({ upload: session({ partBytes: 10, partsTotal: 1 }) }, 201);
      if (init.method === "PUT") {
        tries++;
        throw new TypeError("Failed to fetch");
      }
      return ok({});
    });
    const e = await chunkedUpload({
      kind: "scribe",
      file: new File(["0123456789"], "a.wav"),
      fetch: f,
      store: memStore(),
    }).catch((x) => x);
    expect(e).toBeInstanceOf(UploadError);
    expect(e.message).toContain("connection dropped");
    expect(tries).toBe(3);
  });
});
