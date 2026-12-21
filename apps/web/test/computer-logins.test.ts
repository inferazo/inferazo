import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computerLoginsPrivacy } from "../lib/privacy";
import {
  installKeyBytes,
  loginBinding,
  openLogin,
  sealLogin,
  workspaceLoginKey,
} from "../lib/server/computer-logins-crypto";

/** Saved logins: encryption, per-workspace keys, binding to bot + site, the wording, and deskctl's masking. */
const install = installKeyBytes({ APP_SECRET: "test-secret-test-secret-test-secret" });
const PASSWORD = "Vault-Test-Pass-9137";

describe("saved-login encryption", () => {
  it("round-trips, and the blob holds no plain text", () => {
    const k = workspaceLoginKey("T1", install);
    const bind = loginBinding("T1", "botA", "intranet.example.com", "password");
    const blob = sealLogin({ username: "mary", password: PASSWORD }, k, bind);
    expect(blob).toMatch(/^l1:/);
    expect(blob).not.toContain(PASSWORD);
    expect(Buffer.from(blob.split(":")[3] ?? "", "base64").toString("latin1")).not.toContain(PASSWORD);
    expect(openLogin<{ password: string }>(blob, k, bind).password).toBe(PASSWORD);
  });

  it("does not open for another bot, site, kind or workspace", () => {
    const k1 = workspaceLoginKey("T1", install);
    const blob = sealLogin({ password: PASSWORD }, k1, loginBinding("T1", "botA", "a.example.com", "password"));
    expect(() => openLogin(blob, k1, loginBinding("T1", "botB", "a.example.com", "password"))).toThrow();
    expect(() => openLogin(blob, k1, loginBinding("T1", "botA", "b.example.com", "password"))).toThrow();
    expect(() => openLogin(blob, k1, loginBinding("T1", "botA", "a.example.com", "session"))).toThrow();
    const k2 = workspaceLoginKey("T2", install);
    expect(k2.equals(k1)).toBe(false);
    expect(() => openLogin(blob, k2, loginBinding("T1", "botA", "a.example.com", "password"))).toThrow();
    // a different install key opens nothing
    const other = workspaceLoginKey("T1", installKeyBytes({ APP_SECRET: "another-secret-another-secret-xx" }));
    expect(() => openLogin(blob, other, loginBinding("T1", "botA", "a.example.com", "password"))).toThrow();
  });

  it("says where logins live, per mode", () => {
    expect(computerLoginsPrivacy("onprem")).toMatch(/encrypted/);
    expect(computerLoginsPrivacy("onprem")).toMatch(/model never sees it/);
    expect(computerLoginsPrivacy("saas")).toMatch(/available on your own server/);
  });
});

// deskctl (Python, in the desktop image) covers password fields in every picture it sends out. Runs when Pillow is
// installed (the desk image has it; CI installs it for this test).
const py = spawnSync("python3", ["-c", "import PIL"], { encoding: "utf8" });
describe.skipIf(py.status !== 0)("deskctl masking", () => {
  it("covers password fields in screenshots and thumbnails", () => {
    const deskctl = path.resolve(__dirname, "../../../infra/desk");
    const code = `
import sys; sys.path.insert(0, ${JSON.stringify(deskctl)})
import importlib.util
spec = importlib.util.spec_from_file_location("deskctl", ${JSON.stringify(`${deskctl}/deskctl.py`)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
from PIL import Image
img = Image.new("RGB", (200, 100), (255, 255, 255))
img.putpixel((50, 50), (0, 0, 0))  # "a password character"
out = m.mask_boxes(img, [[40, 40, 60, 60], ["bad"], [500, 500, 600, 600]])
inside = {out.getpixel((x, y)) for x in range(40, 61) for y in range(40, 61)}
print("ok" if inside == {(70, 74, 82)} and out.getpixel((10, 10)) == (255, 255, 255) else f"bad {inside}")
print("host", m.host_matches("a.example.com", "*.example.com"), m.host_matches("evil.com", "example.com"))
`;
    const r = spawnSync("python3", ["-c", code], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("ok\nhost True False\n");
  });
});
