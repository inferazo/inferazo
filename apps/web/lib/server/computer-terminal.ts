import { randomUUID } from "node:crypto";
import { logActivity, withTenant } from "@inferazo/db";
import { commandNeedsApproval, commandSummary, TERMINAL_LIMITS, terminalCwd } from "@inferazo/desk/terminal";
import type { CallContext, ConnectorRecord, DeskTerminal, TerminalResult } from "@inferazo/gateway";
import { containerForComputer } from "./computer-files";
import { getComputerSettings } from "./computer-settings";
import { deskRunner } from "./desk";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * The bot terminal (Settings → Bot's computer, and bots that use a computer as a connector): run_command and read_output run
 * one command at a time in the bot's own desktop through the fixed wrapper (desk-run: Landlock, desk user, egress
 * proxy only), only for bots whose Terminal switch an admin turned on (computer-settings.ts), checked at every call.
 *
 * Output is kept in this process for the session's last commands (1 MB each), shown 64 KB at a time; the step log
 * keeps the first 64 KB with the command, and the activity log the command text only (computer.command).
 */
interface Cmd {
  id: string;
  cmd: string;
  cwd: string;
  startedAt: number;
  chunks: Buffer[];
  kept: number;
  total: number;
  exitCode: number | null;
  timedOut: boolean;
}

const g = globalThis as unknown as { __izTerm?: Map<string, Cmd[]> };
if (!g.__izTerm) g.__izTerm = new Map<string, Cmd[]>();
const store = g.__izTerm;
const MAX_KEYS = 50;

function listFor(key: string): Cmd[] {
  let l = store.get(key);
  if (!l) {
    l = [];
    store.set(key, l);
    while (store.size > MAX_KEYS) store.delete(store.keys().next().value as string);
  }
  return l;
}

function slice(c: Cmd, offset: number): TerminalResult {
  const all = Buffer.concat(c.chunks);
  const from = Math.min(Math.max(0, offset), all.length);
  const part = all.subarray(from, from + TERMINAL_LIMITS.shownBytes);
  return {
    id: c.id,
    exitCode: c.exitCode,
    timedOut: c.timedOut,
    output: part.toString("utf8"),
    offset: from,
    total: c.total,
    more: from + part.length < c.total,
  };
}

/** Is the Terminal switch on for this bot (both modes; off by default)? */
export async function terminalOn(tenantId: string, botId: string): Promise<boolean> {
  return (await getComputerSettings(tenantId)).terminalBots.includes(botId);
}

export function deskTerminalFor(record: ConnectorRecord): DeskTerminal {
  const tenantId = record.tenantId;
  const computerId = String((record.config as { computerId?: unknown }).computerId ?? "");
  const botOf = (c: CallContext) => (c.tenantId === tenantId && c.principal.kind === "bot" ? c.principal.id : null);
  return {
    async allowed(c) {
      const bot = botOf(c);
      return !!bot && (await terminalOn(tenantId, bot));
    },
    async approval(_c, cmd) {
      return commandNeedsApproval(cmd, (await getComputerSettings(tenantId)).alwaysAsk);
    },
    async run(c, a) {
      const bot = botOf(c);
      if (!bot || !(await terminalOn(tenantId, bot))) throw new HttpError(403, "The terminal is off for this bot");
      const cmd = a.cmd;
      if (cmd.length > TERMINAL_LIMITS.maxCommandChars || cmd.includes("\0"))
        throw new HttpError(400, `Commands up to ${TERMINAL_LIMITS.maxCommandChars} characters`);
      const cwd = terminalCwd(a.cwd);
      if (!cwd) throw new HttpError(400, "cwd must be the downloads folder (or a folder in it) or /tmp/term");
      const t = a.timeoutS === undefined ? TERMINAL_LIMITS.defaultTimeoutS : Math.floor(Number(a.timeoutS));
      if (!(t >= 1 && t <= TERMINAL_LIMITS.maxTimeoutS))
        throw new HttpError(400, `timeout_s is 1 to ${TERMINAL_LIMITS.maxTimeoutS} seconds`);
      const { containerId, sessionId } = await containerForComputer(tenantId, computerId);
      const list = listFor(sessionId ?? `pc:${computerId}`);
      if (list.some((x) => x.exitCode === null)) throw new HttpError(409, "Another command is still running");
      const entry: Cmd = {
        id: randomUUID().slice(0, 8),
        cmd,
        cwd,
        startedAt: Date.now(),
        chunks: [],
        kept: 0,
        total: 0,
        exitCode: null,
        timedOut: false,
      };
      list.push(entry);
      while (list.length > TERMINAL_LIMITS.keptCommands) list.shift();
      await withTenant(db(), tenantId, (tx) =>
        logActivity(tx, {
          tenantId,
          actorId: null,
          actorEmail: c.principal.label,
          action: "computer.command",
          targetType: "computer_session",
          targetId: sessionId ?? computerId,
          detail: { command: commandSummary(cmd) },
        }),
      );
      try {
        const r = await deskRunner().runCommand(containerId, { cmd, cwd, timeoutS: t }, (b) => {
          entry.total += b.length;
          const room = TERMINAL_LIMITS.keptBytes - entry.kept;
          if (room > 0) {
            const k = b.length > room ? b.subarray(0, room) : b;
            entry.chunks.push(Buffer.from(k));
            entry.kept += k.length;
          }
        });
        entry.exitCode = r.exitCode;
        entry.timedOut = r.timedOut;
      } catch (e) {
        entry.exitCode = -1;
        throw e;
      }
      return slice(entry, 0);
    },
    async read(c, a) {
      if (!botOf(c)) throw new HttpError(403, "The terminal is off for this bot");
      const { sessionId } = await containerForComputer(tenantId, computerId);
      const entry = (store.get(sessionId ?? `pc:${computerId}`) ?? []).find((x) => x.id === a.id);
      if (!entry) throw new HttpError(404, "No command with that id (only this session's last 30 are kept)");
      return slice(entry, a.offset ?? 0);
    },
  };
}

/** The session's terminal as a person sees it: each command after a prompt, then its output (shown part). */
export function terminalLog(sessionId: string): { log: string; running: boolean } | null {
  const list = store.get(sessionId);
  if (!list?.length) return null;
  const parts: string[] = [];
  for (const c of list) {
    const shown = Buffer.concat(c.chunks).subarray(0, TERMINAL_LIMITS.shownBytes).toString("utf8");
    const cut = c.total > TERMINAL_LIMITS.shownBytes ? `\n[output cut: ${c.total} bytes in all]\n` : "";
    const end =
      c.exitCode === null
        ? ""
        : c.exitCode === 0
          ? ""
          : `[exit code ${c.exitCode}${c.timedOut ? ", stopped at the time limit" : ""}]\n`;
    parts.push(`\x1b[1;32m$\x1b[0m ${c.cmd}\n${shown}${shown && !shown.endsWith("\n") ? "\n" : ""}${cut}${end}`);
  }
  return { log: parts.join(""), running: list.some((c) => c.exitCode === null) };
}
