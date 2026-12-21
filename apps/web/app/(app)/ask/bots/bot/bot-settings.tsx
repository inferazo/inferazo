"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { type BotAvatar, botAvatar } from "@/lib/bot-avatar";
import { statusPill, upsertBot } from "@/lib/bots-ui";
import { api, fmtDate, plural, usd } from "@/lib/client";
import { askConfirm, showToast } from "@/lib/in-page-dialog";
import { useMode } from "@/lib/mode-context";
import { GsRow, GsSection, GsSwitch } from "@/lib/settings-ui";
import { BotAvatarIcon } from "./avatar";
import { type AvatarChoice, AvatarPicker, choiceColor, choiceOf } from "./avatar-picker";
import { BOTS_CHANGED } from "./bot-list";
import { CloudComputerCard } from "./cloud-computer";
import { KnowledgePanel } from "./knowledge";
import { ModelSelect, modelHint, optionLine, useBotModels } from "./model-picker";

export type Effect = "read" | "write" | "send" | "submit" | "buy" | "delete";
interface Tool {
  name: string;
  description: string;
  effect: Effect;
}
type BotAccess = { mode: "everyone" | "selected"; userIds?: string[]; groupIds?: string[] };
export interface SettingsBot {
  id: string;
  name: string;
  instructions: string;
  model: string | null;
  modelSourceId?: string | null;
  /** This bot's own backup model (an option id); null = only the workspace's backups. */
  backupModel?: string | null;
  scopes: Record<string, "read" | "read_write">;
  approvalEffects: Effect[];
  sendCapPerDay: number;
  maxMinutes: number;
  maxToolCalls: number;
  enabled: boolean;
  approvalMode: "ask" | "auto" | "never" | null;
  checkerModel?: string | null;
  access?: BotAccess;
  conversations?: "private" | "shared";
  thinking?: "off" | "low" | "high" | null;
  profile?: string;
  department?: string | null;
  teamRole?: string;
  leadBotId?: string | null;
  coordinator?: boolean;
  webSearch?: boolean;
  avatar: Partial<BotAvatar> | null;
  /** Its owner (who made it), the people who can edit it, and this person's role on it (GET /api/bots). */
  createdBy?: string;
  ownerName?: string | null;
  editors?: { userIds?: string[]; groupIds?: string[] };
  myRole?: "admin" | "owner" | "editor" | "user";
  waiting: number;
  routines: { name: string; when: string }[];
  lastRun: { status: string; createdAt: string } | null;
}
interface Run {
  id: string;
  trigger: string;
  status: string;
  input: string;
  result: string | null;
  error: string | null;
  toolCalls: number;
  modelCalls: number;
  costUsd: number;
  createdAt: string;
}
type ShareWith = {
  people: { id: string; email: string; name: string; role: string }[];
  groups: { id: string; name: string }[];
};

const TRIGGER_WORDS: Record<string, string> = {
  manual: "Run by hand",
  schedule: "Routine",
  mention: "Mentioned in a room",
  dm: "Direct conversation",
  delegate: "Asked by another bot",
  computer: "A computer task ended",
  "email.new": "New email",
  "email.bot": "Email to the bot",
  "document.new": "New document",
};
export const ALWAYS: Effect[] = ["send", "submit", "buy", "delete"];
const EFFECTS: Effect[] = ["write", ...ALWAYS];
/** Display names for built-in tool groups; connectors show their own handle. */
const SERVER_LABEL: Record<string, string> = {
  workspace: "Workspace documents",
  routines: "Routines (new ones wait for an admin)",
  docs: "Docs and files (Word, Excel, PowerPoint, PDF)",
  create: "Create (carousels and videos)",
  tasks: "Task board",
  vault: "Vault items (names only, never values)",
  contacts: "Contacts (changes wait for a person)",
  this_computer: "This computer (files and commands in the desktop app; the person allows each one)",
};
export const serverLabel = (s: string) => SERVER_LABEL[s] ?? s;
const servers = (tools: Tool[]) => [...new Set(tools.map((t) => t.name.split(".")[0]!))];
const toolWords = (n: string) => n.replace(/[_-]+/g, " ");
export const reachText = (b: Pick<SettingsBot, "scopes">) => {
  const s = Object.entries(b.scopes);
  return s.length
    ? s.map(([k, v]) => `${serverLabel(k)} (${v === "read" ? "read only" : "read and act"})`).join(", ")
    : "Nothing: this bot has no tools";
};
const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

type Draft = Omit<
  SettingsBot,
  "avatar" | "waiting" | "routines" | "lastRun" | "model" | "modelSourceId" | "createdBy" | "ownerName" | "myRole"
> & {
  access: BotAccess;
  conversations: "private" | "shared";
  /** The model as an option id ("<source>::<model>"); null = the workspace default. */
  modelOption: string | null;
  editors: { userIds?: string[]; groupIds?: string[] };
};
const optionOf = (b: Pick<SettingsBot, "model" | "modelSourceId">) =>
  b.model ? `${b.modelSourceId ?? "builtin"}::${b.model}` : null;
const draftOf = (b: SettingsBot): Draft => ({
  id: b.id,
  name: b.name,
  instructions: b.instructions,
  scopes: b.scopes,
  approvalEffects: b.approvalEffects,
  sendCapPerDay: b.sendCapPerDay,
  maxMinutes: b.maxMinutes,
  maxToolCalls: b.maxToolCalls,
  enabled: b.enabled,
  approvalMode: b.approvalMode,
  checkerModel: b.checkerModel ?? null,
  modelOption: optionOf(b),
  backupModel: b.backupModel ?? null,
  editors: b.editors ?? {},
  access: b.access ?? { mode: "everyone" },
  conversations: b.conversations ?? "private",
  thinking: b.thinking ?? null,
  profile: b.profile ?? "",
  department: b.department ?? "",
  teamRole: b.teamRole ?? "",
  leadBotId: b.leadBotId ?? null,
  coordinator: !!b.coordinator,
  webSearch: b.webSearch !== false,
});

/**
 * One bot's settings inside the settings modal (the gear in its details panel opens it here). Grok Bot keeps only
 * connectors and skills behind its gear; ours also holds what New Bot no longer asks for: the job, what it can
 * reach, approvals, sharing, team and limits, then Knowledge, its cloud computer, a one-off run with the recent runs,
 * and Message / Memory / Pages / template / file / Delete. Members see the same cards read-only.
 */
export function BotSettings({ botId, onDeleted }: { botId: string; onDeleted?: () => void }) {
  const [bot, setBot] = useState<SettingsBot | null>(null);
  const [all, setAll] = useState<SettingsBot[]>([]);
  const [tools, setTools] = useState<Tool[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [pic, setPic] = useState<AvatarChoice | null>(null);
  const models = useBotModels();
  const [shareWith, setShareWith] = useState<ShareWith>({ people: [], groups: [] });
  const [runs, setRuns] = useState<Run[]>([]);
  const [ask, setAsk] = useState("");
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const { mode } = useMode();

  const load = useCallback(async () => {
    const b = await api("/api/bots");
    const me = (b.bots as SettingsBot[]).find((x) => x.id === botId) ?? null;
    setAll(b.bots);
    setTools(b.tools);
    setCanEdit(b.canEdit);
    setBot(me);
    if (me) setEdit((cur) => cur ?? draftOf(me));
  }, [botId]);
  const loadRuns = useCallback(async () => setRuns((await api(`/api/bots/${botId}`)).runs ?? []), [botId]);

  useEffect(() => {
    setEdit(null);
    setPic(null);
    load().catch((e) => setErr(e.message));
    loadRuns().catch(() => {});
    api("/api/bots/sharing-options")
      .then((r) => setShareWith({ people: r.people ?? [], groups: r.groups ?? [] }))
      .catch(() => {});
  }, [load, loadRuns]);

  async function act(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  if (!bot || !edit) return <p className="note">{err || "Loading…"}</p>;
  // Admins change every bot; a member changes the bots they own or may edit (bot-ownership.ts).
  const role = bot.myRole ?? (canEdit ? "admin" : "user");
  const ro = role === "user";
  const isAdmin = role === "admin";
  const canShareEdit = role === "admin" || role === "owner";
  const checkers = (models?.options ?? []).map((o) => ({ id: o.id, label: optionLine(o) }));
  const dirty = JSON.stringify(edit) !== JSON.stringify(draftOf(bot)) || pic !== null;
  const set = (patch: Partial<Draft>) => {
    setSaved(false);
    setEdit({ ...edit, ...patch });
  };
  const shown = botAvatar({ id: bot.id, name: edit.name, avatar: bot.avatar });
  const curPic = pic ?? choiceOf(bot.avatar, shown.color);

  const save = () =>
    act(async () => {
      const { id, modelOption, editors, ...rest } = edit;
      const was = draftOf(bot);
      // The model and who can edit it are sent only when changed (an older API-set model stays as it was).
      const body = {
        ...rest,
        ...(modelOption !== was.modelOption ? { modelOption } : {}),
        ...(canShareEdit && JSON.stringify(editors) !== JSON.stringify(was.editors) ? { editors } : {}),
      };
      const r = await api(`/api/bots/${id}`, { method: "PATCH", json: body });
      if (pic) await api(`/api/bots/${id}/avatar`, { method: "PUT", json: { avatar: pic } });
      setPic(null);
      setAll((cur) => upsertBot(cur, r.bot));
      setEdit(null);
      await load();
      setSaved(true);
      window.dispatchEvent(new CustomEvent(BOTS_CHANGED));
    });
  const remove = async () => {
    if (
      !(await askConfirm({
        message: `Delete ${bot.name}, its routines and its run history?`,
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    await act(async () => {
      await api(`/api/bots/${bot.id}`, { method: "DELETE" });
      window.dispatchEvent(new CustomEvent(BOTS_CHANGED));
      onDeleted?.();
    });
  };
  const runNow = () =>
    act(async () => {
      if (!ask.trim()) return;
      await api(`/api/bots/${bot.id}/run`, { method: "POST", json: { input: ask } });
      setAsk("");
      await loadRuns();
    });
  const stop = (runId: string) =>
    act(async () => {
      await api(`/api/bots/runs/${runId}/stop`, { method: "POST" });
      await loadRuns();
    });

  return (
    <div className="bs" data-testid="bot-settings">
      <div className="bs-hero">
        <BotAvatarIcon bot={{ id: bot.id, name: edit.name, avatar: curPic }} size={56} color={choiceColor(curPic)} />
        <div>
          <p className="bs-name">{edit.name || bot.name}</p>
          <p className="gs-sub">
            {bot.access?.mode === "selected" ? "Shared with selected people" : "Everyone in the workspace can use it"}
            {" · "}
            {bot.conversations === "shared" ? "one shared conversation" : "a private conversation each"}
            {bot.ownerName ? ` · Made by ${bot.ownerName}` : ""}
          </p>
        </div>
      </div>
      {err && <p className="err">{err}</p>}

      <GsSection label="Profile">
        <GsRow title="Name" sub="People @mention this" htmlFor="bs-name">
          <input
            id="bs-name"
            name="name"
            className="gs-input"
            value={edit.name}
            maxLength={60}
            disabled={ro}
            onChange={(e) => set({ name: e.target.value })}
          />
        </GsRow>
        <GsRow title="Description" sub="One line other bots read, so they can send people here" htmlFor="profile" stack>
          <input
            id="profile"
            name="profile"
            className="gs-input wide"
            maxLength={300}
            disabled={ro}
            placeholder="Add a one-line description"
            value={edit.profile ?? ""}
            onChange={(e) => set({ profile: e.target.value })}
          />
        </GsRow>
        {!ro && (
          <GsRow title="Picture" sub="A character in a colour, your own picture, or the name's letters" stack>
            <AvatarPicker
              name={edit.name.trim()}
              value={curPic}
              onChange={(c) => {
                setSaved(false);
                setPic(c);
              }}
            />
          </GsRow>
        )}
        <GsRow title="Switched on" sub={edit.enabled ? "It answers and runs its routines" : "Off: it does nothing"}>
          <GsSwitch on={edit.enabled} label="Switched on" disabled={ro} onChange={(v) => set({ enabled: v })} />
        </GsRow>
      </GsSection>

      <GsSection label="Job and instructions">
        <GsRow title="What it does" htmlFor="bi" stack>
          <textarea
            id="bi"
            name="instructions"
            className="gs-input wide"
            rows={4}
            disabled={ro}
            value={edit.instructions}
            onChange={(e) => set({ instructions: e.target.value })}
          />
        </GsRow>
        <GsRow
          title="Model"
          sub={modelHint(
            models,
            edit.modelOption,
            models?.defaultLabel ? `Workspace default: ${models.defaultLabel}` : "The workspace's model",
          )}
          htmlFor="bot-model"
        >
          <ModelSelect
            id="bot-model"
            models={models}
            value={edit.modelOption}
            disabled={ro}
            emptyLabel="Workspace default"
            onChange={(v) => set({ modelOption: v })}
          />
        </GsRow>
        <GsRow
          title="Backup model"
          sub="Tried when its model can't answer, before the workspace's backups"
          htmlFor="bot-backup"
        >
          <ModelSelect
            id="bot-backup"
            models={models}
            value={edit.backupModel ?? null}
            disabled={ro}
            emptyLabel="Workspace backups only"
            exclude={edit.modelOption}
            onChange={(v) => set({ backupModel: v })}
          />
        </GsRow>
        <GsRow title="Thinking" sub="Only models that can reason follow this" htmlFor="thinking">
          <select
            id="thinking"
            name="thinking"
            className="gs-pill"
            disabled={ro}
            value={edit.thinking ?? ""}
            onChange={(e) => set({ thinking: (e.target.value || null) as Draft["thinking"] })}
          >
            <option value="">Model's default</option>
            <option value="off">Off (fastest)</option>
            <option value="low">Low</option>
            <option value="high">High (slower)</option>
          </select>
        </GsRow>
        {models?.restricted && !ro && (
          <GsRow title="Models" sub="Your admin chose which models members' bots may use." />
        )}
      </GsSection>

      <GsSection label="Can reach">
        <GsRow
          title="Search the web"
          sub="Searches the web and reads public pages, with the workspace's search services (Settings → Allow web search). Off: it says an admin switched it off."
        >
          <GsSwitch
            on={edit.webSearch !== false}
            label="Search the web"
            disabled={ro}
            onChange={(v) => set({ webSearch: v })}
          />
        </GsRow>
        {servers(tools).map((s) => (
          <GsRow
            key={s}
            title={serverLabel(s)}
            sub={
              tools
                .filter((t) => t.name.startsWith(`${s}.`))
                .map((t) => toolWords(t.name.split(".")[1] ?? ""))
                .join(", ") + (s === "workspace" ? " (read only; the same files Ask answers from)" : "")
            }
            htmlFor={`reach-${s}`}
          >
            <select
              id={`reach-${s}`}
              className="gs-pill"
              disabled={ro}
              value={edit.scopes[s] ?? "off"}
              onChange={(e) => {
                const scopes = { ...edit.scopes };
                if (e.target.value === "off") delete scopes[s];
                else scopes[s] = e.target.value as "read" | "read_write";
                set({ scopes });
              }}
            >
              <option value="off">No access</option>
              <option value="read">Read</option>
              <option value="read_write">Read + act</option>
            </select>
          </GsRow>
        ))}
        {!Object.keys(edit.scopes).length && (
          <GsRow
            title="Nothing to reach"
            sub="It can only answer from its instructions. Give it at least Workspace documents (Read) so it can look things up."
          />
        )}
      </GsSection>

      <GsSection label="Approvals">
        <GsRow title="Who approves" htmlFor="approval-mode">
          <select
            id="approval-mode"
            name="approvalMode"
            className="gs-pill"
            disabled={ro}
            value={edit.approvalMode ?? ""}
            onChange={(e) => set({ approvalMode: (e.target.value || null) as Draft["approvalMode"] })}
          >
            <option value="">Workspace setting</option>
            <option value="ask">Ask: a person approves each</option>
            <option value="auto">Auto-review</option>
            {mode !== "saas" && <option value="never">Never ask</option>}
          </select>
        </GsRow>
        <GsRow title="Needs approval" sub="Sending, submitting, buying and deleting always wait for a person" stack>
          <div className="gs-chips">
            {EFFECTS.map((e) => {
              const locked = ALWAYS.includes(e);
              const on = locked || edit.approvalEffects.includes(e);
              return (
                <button
                  key={e}
                  type="button"
                  className={`gs-chip ${on ? "on" : ""}`}
                  aria-pressed={on}
                  disabled={locked || ro}
                  title={locked ? "Always needs a person" : undefined}
                  onClick={() => set({ approvalEffects: toggle(edit.approvalEffects, e) })}
                >
                  {e[0]!.toUpperCase() + e.slice(1)}
                  {locked ? " · always" : ""}
                </button>
              );
            })}
          </div>
        </GsRow>
        {checkers.length > 0 && (
          <GsRow
            title="Second opinion on replies"
            sub="A second model reviews its replies and lists possible issues under them"
            htmlFor="checker-model"
          >
            <select
              id="checker-model"
              name="checkerModel"
              className="gs-pill"
              disabled={ro}
              value={edit.checkerModel ?? ""}
              onChange={(e) => set({ checkerModel: e.target.value || null })}
            >
              <option value="">Workspace setting</option>
              {checkers.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </GsRow>
        )}
      </GsSection>

      <GsSection label="Sharing">
        <GsRow title="Who can use it" htmlFor="access-mode">
          <select
            id="access-mode"
            name="accessMode"
            className="gs-pill"
            disabled={ro}
            value={edit.access.mode}
            onChange={(e) =>
              set({
                access:
                  e.target.value === "selected"
                    ? { mode: "selected", userIds: edit.access.userIds ?? [], groupIds: edit.access.groupIds ?? [] }
                    : { mode: "everyone" },
              })
            }
          >
            <option value="everyone">Everyone</option>
            <option value="selected">Selected people</option>
          </select>
        </GsRow>
        {edit.access.mode === "selected" && (
          <GsRow
            title="People and groups"
            sub="Its owner, the people who can edit it, and workspace owners and admins can always use it. Groups come from your identity provider (SCIM)."
            stack
          >
            <div className="gs-chips" data-testid="share-people">
              {shareWith.people
                .filter((p) => p.role !== "owner" && p.role !== "admin" && p.id !== bot.createdBy)
                .map((p) => {
                  const on = edit.access.userIds?.includes(p.id) ?? false;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`gs-chip ${on ? "on" : ""}`}
                      aria-pressed={on}
                      disabled={ro}
                      onClick={() =>
                        set({ access: { ...edit.access, userIds: toggle(edit.access.userIds ?? [], p.id) } })
                      }
                    >
                      {p.name || p.email}
                    </button>
                  );
                })}
              {shareWith.groups.map((g) => {
                const on = edit.access.groupIds?.includes(g.id) ?? false;
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`gs-chip ${on ? "on" : ""}`}
                    aria-pressed={on}
                    disabled={ro}
                    onClick={() =>
                      set({ access: { ...edit.access, groupIds: toggle(edit.access.groupIds ?? [], g.id) } })
                    }
                  >
                    Group: {g.name}
                  </button>
                );
              })}
            </div>
          </GsRow>
        )}
        <GsRow title="Conversations" htmlFor="conversations">
          <select
            id="conversations"
            name="conversations"
            className="gs-pill"
            disabled={ro}
            value={edit.conversations}
            onChange={(e) => set({ conversations: e.target.value as Draft["conversations"] })}
          >
            <option value="private">Private: one each</option>
            <option value="shared">Shared: one for all</option>
          </select>
        </GsRow>
        {canShareEdit && (
          <GsRow
            title="Who can edit it"
            sub="They can change it and use it, but not delete it. Admins can always change every bot."
            stack
          >
            <div className="gs-chips" data-testid="share-editors">
              {shareWith.people
                .filter((p) => p.role !== "owner" && p.role !== "admin" && p.id !== bot.createdBy)
                .map((p) => {
                  const on = edit.editors.userIds?.includes(p.id) ?? false;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`gs-chip ${on ? "on" : ""}`}
                      aria-pressed={on}
                      onClick={() =>
                        set({ editors: { ...edit.editors, userIds: toggle(edit.editors.userIds ?? [], p.id) } })
                      }
                    >
                      {p.name || p.email}
                    </button>
                  );
                })}
              {shareWith.groups.map((g) => {
                const on = edit.editors.groupIds?.includes(g.id) ?? false;
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`gs-chip ${on ? "on" : ""}`}
                    aria-pressed={on}
                    onClick={() =>
                      set({ editors: { ...edit.editors, groupIds: toggle(edit.editors.groupIds ?? [], g.id) } })
                    }
                  >
                    Group: {g.name}
                  </button>
                );
              })}
            </div>
          </GsRow>
        )}
      </GsSection>

      <GsSection label="Team">
        <GsRow title="Department" htmlFor="department">
          <input
            id="department"
            className="gs-input"
            maxLength={40}
            disabled={ro}
            placeholder="e.g. Finance"
            value={edit.department ?? ""}
            onChange={(e) => set({ department: e.target.value })}
          />
        </GsRow>
        <GsRow title="Role" htmlFor="teamRole">
          <input
            id="teamRole"
            className="gs-input"
            maxLength={60}
            disabled={ro}
            placeholder="e.g. Researcher"
            value={edit.teamRole ?? ""}
            onChange={(e) => set({ teamRole: e.target.value })}
          />
        </GsRow>
        <GsRow title="Reports to" htmlFor="leadBotId">
          <select
            id="leadBotId"
            className="gs-pill"
            disabled={ro}
            value={edit.leadBotId ?? ""}
            onChange={(e) => set({ leadBotId: e.target.value || null })}
          >
            <option value="">Nobody</option>
            {all
              .filter((b) => b.id !== edit.id)
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
        </GsRow>
        <GsRow
          title="Coordinator"
          sub={
            <>
              May split a request and hand the pieces to its team. See the <Link href="/ask/bots/team">team map</Link>.
            </>
          }
        >
          <GsSwitch
            on={!!edit.coordinator}
            label="Coordinator"
            disabled={ro || (!isAdmin && !edit.coordinator)}
            onChange={(v) => set({ coordinator: v })}
          />
        </GsRow>
      </GsSection>

      <GsSection label="Limits">
        {(
          [
            ["sendCapPerDay", "Sends per day", 0, 500],
            ["maxMinutes", "Minutes per run", 1, 60],
            ["maxToolCalls", "Tool calls per run", 1, 200],
          ] as const
        ).map(([k, l, min, max]) => (
          <GsRow key={k} title={l} htmlFor={k}>
            <input
              id={k}
              name={k}
              type="number"
              className="gs-input num"
              min={min}
              max={max}
              disabled={ro}
              value={edit[k]}
              onChange={(e) => set({ [k]: Number(e.target.value) } as Partial<Draft>)}
            />
          </GsRow>
        ))}
        <GsRow
          title="Where it runs"
          sub={
            mode === "saas"
              ? "A locked box on our server: no internet, read-only, no access to other files"
              : "A locked box on your office's server: no internet, read-only, no access to other files"
          }
        />
      </GsSection>

      {!ro && !isAdmin && (
        <p className="note bs-member-note">
          You can give it at most what you can reach yourself. Higher limits and some settings stay with your admin.
        </p>
      )}
      {!ro && (
        <div className="bs-save" data-dirty={dirty}>
          <span className="gs-sub">{dirty ? "Unsaved changes" : saved ? "Saved" : ""}</span>
          {dirty && (
            <button
              type="button"
              className="gm-btn"
              onClick={() => {
                setEdit(draftOf(bot));
                setPic(null);
              }}
            >
              Discard
            </button>
          )}
          <button type="button" className="gm-btn primary" disabled={!dirty} onClick={save}>
            Save bot
          </button>
        </div>
      )}

      <h3 className="gs-label">Knowledge</h3>
      <div className="bs-embed">
        <KnowledgePanel key={bot.id} botId={bot.id} botName={bot.name} />
      </div>

      <div className="bs-embed">
        <CloudComputerCard botId={bot.id} botName={bot.name} />
      </div>

      <GsSection label="Run once now">
        <GsRow title="Ask it to do something now" htmlFor="ask" stack>
          <div className="gs-inline">
            <input
              id="ask"
              name="ask"
              className="gs-input wide"
              value={ask}
              placeholder={`What should ${bot.name} do?`}
              onChange={(e) => setAsk(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && runNow()}
            />
            <button type="button" className="gm-btn" onClick={runNow} disabled={!ask.trim() || !bot.enabled}>
              Run
            </button>
          </div>
        </GsRow>
      </GsSection>

      <GsSection label="Recent runs">
        {runs.length === 0 && <GsRow title="No runs yet." />}
        {runs.slice(0, 20).map((r) => (
          <GsRow
            key={r.id}
            title={
              <>
                {statusPill(r.status)} {r.input.slice(0, 120)}
              </>
            }
            sub={
              <>
                {fmtDate(r.createdAt)} · {TRIGGER_WORDS[r.trigger] ?? r.trigger} · {plural(r.toolCalls, "lookup")} ·{" "}
                {usd(r.costUsd)}
                {(r.result || r.error) && (
                  <span className="bs-result">{(r.result ?? r.error ?? "").slice(0, 300)}</span>
                )}
                {r.toolCalls > 0 && <RunSteps runId={r.id} />}
              </>
            }
            stack
          >
            {["queued", "running", "waiting_approval"].includes(r.status) && (
              <button type="button" className="gm-btn" onClick={() => stop(r.id)}>
                Stop
              </button>
            )}
          </GsRow>
        ))}
      </GsSection>

      <GsSection label="More">
        <div className="gs-actions">
          <Link className="gm-btn" href={`/ask/bots/dm/${bot.id}`}>
            Message
          </Link>
          {isAdmin && (
            <>
              <Link className="gm-btn" href={`/ask/bots/memory/${bot.id}`}>
                Memory
              </Link>
              <Link className="gm-btn" href={`/pages?bot=${bot.id}`}>
                Pages
              </Link>
              <button
                type="button"
                className="gm-btn"
                onClick={() =>
                  act(async () => {
                    await api("/api/marketplace/items", { method: "POST", json: { botId: bot.id } });
                    showToast("Shared as a template. It appears in the Library once an admin approves it.");
                  })
                }
              >
                Share as template
              </button>
              <a className="gm-btn" href={`/api/bots/${bot.id}/export`} download>
                Download bot file
              </a>
            </>
          )}
          {(isAdmin || role === "owner") && (
            <button type="button" className="gm-btn danger" onClick={remove}>
              Delete bot
            </button>
          )}
        </div>
      </GsSection>
    </div>
  );
}

interface Step {
  id: string;
  kind: string;
  tool: string | null;
  status: string;
  detail: string | null;
  reviewedBy: string | null;
  reviewReason: string | null;
}
const REVIEWED_BY: Record<string, string> = {
  person: "a person",
  rule: "a rule",
  reviewer: "the approval model",
  safety: "a safety check",
  mode: "Never ask",
};

/** A run's tool steps, with who let each risky one go ahead or made it wait, and why. Loaded when opened. */
function RunSteps({ runId }: { runId: string }) {
  const [steps, setSteps] = useState<Step[] | null>(null);
  return (
    <details
      onToggle={(e) => {
        if ((e.target as HTMLDetailsElement).open && !steps)
          api(`/api/bots/runs/${runId}`)
            .then((r) => setSteps(r.steps))
            .catch(() => setSteps([]));
      }}
    >
      <summary className="note">Steps</summary>
      {steps === null ? (
        <p className="note">Loading…</p>
      ) : (
        <ul className="run-steps">
          {steps
            .filter((s) => s.kind === "tool" || s.kind === "approval")
            .map((s) => (
              <li key={s.id}>
                {s.tool} · {s.kind === "approval" ? "waited for a person" : s.status}
                {s.reviewReason && (
                  <span className="note">
                    {" "}
                    · {REVIEWED_BY[s.reviewedBy ?? ""] ?? s.reviewedBy}: {s.reviewReason}
                  </span>
                )}
              </li>
            ))}
        </ul>
      )}
    </details>
  );
}
