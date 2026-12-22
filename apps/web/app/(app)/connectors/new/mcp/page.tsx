"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

/**
 * Settings → Connectors → Add MCP server. A remote server by its address (Streamable HTTP or SSE) with no auth,
 * a fixed header or an OAuth sign-in; or, on the office's own server only, a command run in a locked container.
 * After it connects, its tools are listed on the connector page, where the admin picks which tools each bot may
 * use and which need a person's approval (write tools need approval by default).
 */
export default function AddMcpServer() {
  const router = useRouter();
  const [mode, setMode] = useState<"saas" | "onprem" | null>(null);
  const [transport, setTransport] = useState<"http" | "sse" | "stdio">("http");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [authKind, setAuthKind] = useState<"none" | "header" | "oauth">("none");
  const [headerName, setHeaderName] = useState("Authorization");
  const [headerValue, setHeaderValue] = useState("");
  const [command, setCommand] = useState("");
  const [image, setImage] = useState("");
  const [envText, setEnvText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    api("/api/connectors")
      .then((d) => setMode(d.mode))
      .catch((e) => setErr(e.message));
  }, []);
  const saas = mode === "saas";

  async function add() {
    setErr("");
    setBusy(true);
    try {
      const env: Record<string, string> = {};
      for (const line of envText.split("\n")) {
        const i = line.indexOf("=");
        if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      const r = await api("/api/connectors", {
        method: "POST",
        json: {
          kind: "custom_mcp",
          name: name || (transport === "stdio" ? command.split(/\s+/).slice(-1)[0] : url),
          config:
            transport === "stdio"
              ? { transport, command, ...(image ? { image } : {}) }
              : { transport, url, auth: authKind, ...(authKind === "header" ? { headerName } : {}) },
          secrets: transport === "stdio" ? { env } : authKind === "header" ? { headerValue } : {},
        },
      });
      if (r.authorizeUrl) window.location.href = r.authorizeUrl;
      else router.push(`/connectors/${r.id}?test=1`);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  return (
    <>
      <h1>Add MCP server</h1>
      <p className="note">
        Any server that speaks the Model Context Protocol. Its tools go through Inferazo's MCP gateway like every other
        connector: you choose which tools each bot may use and which wait for a person's approval, and every call is in
        the <Link href="/activity?action=connector.">Activity log</Link>.{" "}
        {saas
          ? "Hosted Inferazo connects only to https addresses on the public internet."
          : "On this server you can also run a command-line server; it runs in a locked container with no access to this server's files."}
      </p>
      {err && <p className="err">{err}</p>}
      <div className="card">
        <label htmlFor="mcp-name">Name</label>
        <input id="mcp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Issue tracker" />

        <label htmlFor="mcp-transport">How it is reached</label>
        <select id="mcp-transport" value={transport} onChange={(e) => setTransport(e.target.value as typeof transport)}>
          <option value="http">Remote address (Streamable HTTP)</option>
          <option value="sse">Remote address (older SSE servers)</option>
          <option value="stdio" disabled={saas}>
            Command on this server{saas ? " (office's own server only)" : ""}
          </option>
        </select>

        {transport !== "stdio" ? (
          <>
            <label htmlFor="mcp-url">Server address</label>
            <input
              id="mcp-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
            />
            <label htmlFor="mcp-auth">Sign-in</label>
            <select id="mcp-auth" value={authKind} onChange={(e) => setAuthKind(e.target.value as typeof authKind)}>
              <option value="none">None</option>
              <option value="header">A key in a header (API key or Bearer token)</option>
              <option value="oauth">Sign in with the server (OAuth)</option>
            </select>
            {authKind === "header" && (
              <>
                <label htmlFor="mcp-hn">Header name</label>
                <input id="mcp-hn" value={headerName} onChange={(e) => setHeaderName(e.target.value)} />
                <label htmlFor="mcp-hv">Header value</label>
                <input
                  id="mcp-hv"
                  type="password"
                  autoComplete="off"
                  value={headerValue}
                  onChange={(e) => setHeaderValue(e.target.value)}
                  placeholder="Bearer …"
                />
                <p className="note">Stored encrypted for this workspace; never shown again.</p>
              </>
            )}
            {authKind === "oauth" && (
              <p className="note">
                You are sent to the server's own sign-in page; it returns to this workspace, which keeps the token
                encrypted and refreshes it.
              </p>
            )}
          </>
        ) : (
          <>
            <label htmlFor="mcp-cmd">Command</label>
            <input
              id="mcp-cmd"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="npx -y @modelcontextprotocol/server-everything"
            />
            <label htmlFor="mcp-img">Container image (optional)</label>
            <input
              id="mcp-img"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="default: the Inferazo MCP sandbox (node and python)"
            />
            <p className="note">
              Another image runs only if the server's operator allow-listed it for the Docker socket proxy. The
              container has no network unless the operator allows one, no access to this server's files, a read-only
              system and 512 MB of memory.
            </p>
            <label htmlFor="mcp-env">Settings it needs (one NAME=value per line, stored encrypted)</label>
            <textarea id="mcp-env" rows={3} value={envText} onChange={(e) => setEnvText(e.target.value)} />
          </>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn"
            disabled={busy || (transport === "stdio" ? !command : !url)}
            onClick={add}
          >
            {busy ? "Connecting…" : authKind === "oauth" && transport !== "stdio" ? "Add and sign in" : "Add and test"}
          </button>
          <Link className="btn g" href="/connectors">
            Cancel
          </Link>
        </div>
      </div>
    </>
  );
}
