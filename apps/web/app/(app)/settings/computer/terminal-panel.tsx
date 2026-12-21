"use client";
import { SocketTerminal, TerminalView } from "@inferazo/terminal/react";
import { useState } from "react";
import { api } from "@/lib/client";

export interface SessionTerminalInfo {
  on: boolean;
  log: string;
  running: boolean;
  canOpen: boolean;
}

/**
 * The bot's terminal beside its screen: every command it ran and the output it saw (64 KB a command), live. After
 * Take over an admin may open the terminal themselves (same limits as the bot's: the desk user, the allow-list,
 * no browser profile), through the desk proxy.
 */
export function TerminalPanel(p: {
  sessionId: string;
  info: SessionTerminalInfo;
  busy: string;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [socket, setSocket] = useState<string | null>(null);
  const { info } = p;
  return (
    <div style={{ marginTop: 10 }} data-testid="terminal-panel">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
        <b>Terminal{info.running ? " (running…)" : ""}</b>
        {info.canOpen &&
          (socket ? (
            <button type="button" className="btn g small" onClick={() => setSocket(null)}>
              Close my terminal
            </button>
          ) : (
            <button
              type="button"
              className="btn g small"
              disabled={p.busy !== ""}
              onClick={() =>
                p.act("terminal", async () => {
                  const r = await api<{ path: string }>(`/api/computer-sessions/${p.sessionId}/terminal`, {
                    method: "POST",
                  });
                  setSocket(r.path);
                })
              }
            >
              Open the terminal
            </button>
          ))}
      </div>
      {socket && info.canOpen ? (
        <SocketTerminal url={socket} height={300} label="Your terminal on the bot's computer" onExit={() => {}} />
      ) : info.log ? (
        <TerminalView content={info.log} height={220} label="The bot's terminal" />
      ) : (
        <p className="note" style={{ margin: 0 }}>
          {info.on
            ? "The bot can run commands here (unzip, pdftotext, grep, python3…); they show as it runs them."
            : "The terminal is off for this bot."}
        </p>
      )}
      <p className="note" style={{ marginTop: 4 }}>
        Commands run as an unprivileged user with the same site allow-list as the browser. Installs, recursive deletes
        and anything that sends data out wait for approval.
      </p>
    </div>
  );
}
