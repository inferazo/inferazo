import { afterEach, describe, expect, it, vi } from "vitest";
import { api, OFFLINE_MESSAGE } from "../lib/client";

afterEach(() => vi.unstubAllGlobals());

describe("api(): no reply from the server", () => {
  it("turns fetch's TypeError into a plain message and does not repeat a POST", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", f);
    await expect(api("/api/code/projects", { method: "POST", json: { name: "x" } })).rejects.toThrow(OFFLINE_MESSAGE);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("tries a GET once more and returns the second reply", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (n++ === 0) throw new TypeError("Failed to fetch");
        return Response.json({ ok: true });
      }),
    );
    await expect(api("/api/me")).resolves.toEqual({ ok: true });
    expect(n).toBe(2);
  });

  it("a GET that fails twice says the server could not be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(api("/api/me")).rejects.toThrow(OFFLINE_MESSAGE);
  });
});
