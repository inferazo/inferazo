import { describe, expect, it } from "vitest";
import { modelHost, staysOnNetwork } from "../src/network";

describe("staysOnNetwork", () => {
  it("keeps office and loopback addresses local", () => {
    for (const u of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:8000/v1",
      "http://192.168.10.52:8000/v1",
      "http://10.0.0.4/v1",
      "http://172.20.1.1/v1",
      "http://100.101.102.103:11435/v1", // Tailscale
      "http://host.docker.internal:11434/v1",
      "http://ollama:11434/v1",
      "http://gpu-box.lan:8000/v1",
      "http://[::1]:8000/v1",
      "http://[fd00::5]:8000/v1",
      "http://[::ffff:10.0.0.1]:8000/v1",
    ])
      expect(staysOnNetwork(u), u).toBe(true);
  });

  it("counts internet hosts and public addresses as leaving", () => {
    for (const u of [
      "https://openrouter.ai/api/v1",
      "https://api.together.xyz/v1",
      "http://8.8.8.8/v1",
      "http://172.32.0.1/v1",
      "http://[2001:db8::1]/v1",
      "http://[::ffff:8.8.8.8]/v1",
      "not a url",
    ])
      expect(staysOnNetwork(u), u).toBe(false);
  });

  it("names the host", () => {
    expect(modelHost("https://openrouter.ai/api/v1")).toBe("openrouter.ai");
  });
});
