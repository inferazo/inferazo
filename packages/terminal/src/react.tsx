"use client";
import { useEffect, useRef } from "react";

/**
 * A terminal view (xterm.js, MIT) for sandbox output, with an optional command line. `content` is the whole log so
 * far: when it grows, only the new part is written; when it changes otherwise, the view is redrawn. With `onCommand`
 * the person can type a line (local echo, Backspace, Enter sends it); without it the view is read-only.
 */
export function TerminalView({
  content,
  onCommand,
  disabled = false,
  prompt = "$ ",
  height = 260,
  label = "Terminal",
}: {
  content: string;
  onCommand?: (line: string) => void;
  disabled?: boolean;
  prompt?: string;
  height?: number | string;
  label?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<import("@xterm/xterm").Terminal | null>(null);
  const shown = useRef("");
  const line = useRef("");
  const cb = useRef({ onCommand, disabled, prompt });
  cb.current = { onCommand, disabled, prompt };

  // biome-ignore lint/correctness/useExhaustiveDependencies: one terminal per mount; content is written below
  useEffect(() => {
    let dead = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      await import("@xterm/xterm/css/xterm.css" as string).catch(() => {});
      if (dead || !host.current) return;
      const t = new Terminal({
        convertEol: true,
        disableStdin: !cb.current.onCommand,
        cursorBlink: !!cb.current.onCommand,
        fontSize: 12,
        scrollback: 5000,
        theme: { background: "#070a0e", foreground: "#c9d4e3" },
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host.current);
      fit.fit();
      term.current = t;
      shown.current = "";
      const sub = t.onData((d) => {
        const c = cb.current;
        if (!c.onCommand || c.disabled) return;
        for (const ch of d) {
          if (ch === "\r") {
            const cmd = line.current.trim();
            line.current = "";
            t.write("\r\n");
            if (cmd) c.onCommand(cmd);
          } else if (ch === "\u007f") {
            if (line.current) {
              line.current = line.current.slice(0, -1);
              t.write("\b \b");
            }
          } else if (ch >= " ") {
            line.current += ch;
            t.write(ch);
          }
        }
      });
      const ro = new ResizeObserver(() => fit.fit());
      ro.observe(host.current);
      write(content);
      cleanup = () => {
        sub.dispose();
        ro.disconnect();
        t.dispose();
      };
    })();
    return () => {
      dead = true;
      cleanup();
      term.current = null;
    };
  }, []);

  function write(next: string) {
    const t = term.current;
    if (!t) return;
    if (next.startsWith(shown.current)) t.write(next.slice(shown.current.length));
    else {
      t.reset();
      t.write(next);
    }
    shown.current = next;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: write reads refs
  useEffect(() => {
    write(content);
  }, [content]);

  return <div ref={host} role="log" aria-label={label} style={{ height, width: "100%", background: "#070a0e" }} />;
}

/**
 * An interactive terminal over a WebSocket (the protocol in ../index.ts): keys go out as {"t":"in"}, the view's size as
 * {"t":"resize"}, raw output comes back. `url` may be a path (/desk/<token>/terminal): it is made ws(s):// on this host.
 */
export function SocketTerminal({
  url,
  height = 320,
  label = "Terminal",
  onExit,
}: {
  url: string;
  height?: number | string;
  label?: string;
  onExit?: (why: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const exit = useRef(onExit);
  exit.current = onExit;

  useEffect(() => {
    let dead = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      await import("@xterm/xterm/css/xterm.css" as string).catch(() => {});
      if (dead || !host.current) return;
      const t = new Terminal({
        cursorBlink: true,
        fontSize: 12,
        scrollback: 5000,
        theme: { background: "#070a0e", foreground: "#c9d4e3" },
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host.current);
      fit.fit();
      // a full address (an on-prem desk proxy on its own port) or a path on this site
      const abs = /^(ws|http)s?:\/\//.test(url)
        ? url.replace(/^http/, "ws")
        : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${url.startsWith("/") ? "" : "/"}${url}`;
      const ws = new WebSocket(`${abs}${abs.includes("?") ? "&" : "?"}cols=${t.cols}&rows=${t.rows}`);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (m) => {
        if (typeof m.data === "string") {
          try {
            const n = JSON.parse(m.data) as { t: string; d?: string };
            if (n.t === "exit") exit.current?.("exit");
            if (n.t === "error") {
              t.write(`\r\n[${n.d ?? "error"}]\r\n`);
              exit.current?.(n.d ?? "error");
            }
          } catch {}
        } else t.write(new Uint8Array(m.data as ArrayBuffer));
      };
      ws.onclose = () => t.write("\r\n[the terminal closed]\r\n");
      const send = (o: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(o));
      const sub = t.onData((d) => send({ t: "in", d }));
      const rs = t.onResize(({ cols, rows }) => send({ t: "resize", cols, rows }));
      const ro = new ResizeObserver(() => fit.fit());
      ro.observe(host.current);
      t.focus();
      cleanup = () => {
        sub.dispose();
        rs.dispose();
        ro.disconnect();
        ws.close();
        t.dispose();
      };
    })();
    return () => {
      dead = true;
      cleanup();
    };
  }, [url]);

  return (
    <div ref={host} role="application" aria-label={label} style={{ height, width: "100%", background: "#070a0e" }} />
  );
}
