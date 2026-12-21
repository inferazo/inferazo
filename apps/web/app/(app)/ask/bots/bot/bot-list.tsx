"use client";
import "./bot-page.css";
import { X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { type BotAvatar, CHARACTERS } from "@/lib/bot-avatar";
import { api } from "@/lib/client";
import { Modal } from "@/lib/modal";
import { BotAvatarIcon } from "./avatar";
import { type AvatarChoice, AvatarPicker, choiceColor } from "./avatar-picker";
import { ImportDialog } from "./import-dialog";
import { ModelSelect, modelHint, useBotModels } from "./model-picker";

export interface ListBot {
  id: string;
  name: string;
  enabled: boolean;
  avatar?: Partial<BotAvatar> | null;
}
export interface DmSummary {
  botId: string;
  last: { text: string; fromBot: boolean; at: string } | null;
  unread: boolean;
}

/** My conversation summaries (last message, unread), refreshed every 15 s while shown. */
export function useDms(): DmSummary[] {
  const [dms, setDms] = useState<DmSummary[]>([]);
  useEffect(() => {
    let stop = false;
    const load = () =>
      api<{ dms: DmSummary[] }>("/api/bots/dms")
        .then((r) => !stop && setDms(r.dms ?? []))
        .catch(() => {});
    load();
    const t = setInterval(load, 15_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);
  return dms;
}

/** One bot in a list: picture, name, my last message with it and an unread dot; opens its page. */
export function BotListItem({ bot, dm, active }: { bot: ListBot; dm?: DmSummary; active?: boolean }) {
  return (
    <Link
      href={`/ask/bots/dm/${bot.id}`}
      className={`bp-li ${active ? "on" : ""} ${bot.enabled ? "" : "off"}`}
      aria-current={active ? "page" : undefined}
    >
      <BotAvatarIcon bot={bot} size={32} />
      <span className="bp-li-text">
        <span className="bp-li-name">
          <b>{bot.name}</b>
          {!bot.enabled && <span className="note"> · off</span>}
        </span>
        <span className="bp-li-sub">
          {dm?.last ? `${dm.last.fromBot ? "" : "You: "}${dm.last.text}` : "Start a conversation"}
        </span>
      </span>
      {dm?.unread && <span className="bp-unread" role="img" aria-label="New message" />}
    </Link>
  );
}

/** The bots as a list of conversations (the chat room's side column); loads the roster itself when not given. */
export function BotList({ bots: given, activeId }: { bots?: ListBot[]; activeId?: string }) {
  const dms = useDms();
  const [loaded, setLoaded] = useState<ListBot[]>([]);
  useEffect(() => {
    if (given) return;
    api<{ bots: ListBot[] }>("/api/bots")
      .then((r) => setLoaded(r.bots ?? []))
      .catch(() => {});
  }, [given]);
  const bots = given ?? loaded;
  if (!bots.length) return null;
  return (
    <ul className="bp-bots">
      {bots.map((b) => (
        <li key={b.id}>
          <BotListItem bot={b} dm={dms.find((d) => d.botId === b.id)} active={b.id === activeId} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The bots rail beside a bot's chat (Grok Bot style): one conversation per bot, then New Bot and Connect apps. The
 * app's own sidebar stays; this rail is inside the Bots tab and hidden on narrow screens (the bot list is one click
 * away under Bots).
 */
export function BotRail({ activeId }: { activeId?: string }) {
  const [creating, setCreating] = useState(false);
  const canCreate = useCanCreateBots();
  return (
    <nav className="bp-rail" aria-label="Your bots">
      <BotList activeId={activeId} />
      <div className="bp-rail-links">
        {canCreate && (
          <button type="button" className="bp-li bp-li-btn" onClick={() => setCreating(true)}>
            <span className="bp-rail-ic" aria-hidden="true">
              +
            </span>
            <span className="bp-li-name">New Bot</span>
          </button>
        )}
        <Link className="bp-li" href="/connectors">
          <span className="bp-rail-ic" aria-hidden="true">
            ⇄
          </span>
          <span className="bp-li-name">Connect apps</span>
        </Link>
      </div>
      {creating && <NewBotDialog onClose={() => setCreating(false)} />}
    </nav>
  );
}

/** What a bot made from New Bot is told until an admin writes its job (bot settings). */
export const NEW_BOT_INSTRUCTIONS =
  "A helpful assistant. Answer questions, and when a task needs a web browser, do it on your computer.";

/**
 * New Bot, Grok Bot style (a 440x560 modal): a live preview of the picture on top, "Name your bot", the grid of our
 * drawn characters (plus Upload and the name's letters) and the twelve colour swatches; Create stays off until there
 * is a name, then opens the bot's chat. Its job, tools, approvals and sharing are set afterwards in its settings (the
 * gear in its details panel), as Grok Bot does.
 */
export function NewBotDialog({ onClose }: { onClose: () => void }) {
  const [importing, setImporting] = useState(false);
  if (importing)
    return <ImportDialog onClose={onClose} onDone={() => window.dispatchEvent(new CustomEvent(BOTS_CHANGED))} />;
  return <NewBotForm onClose={onClose} onImport={() => setImporting(true)} />;
}

function NewBotForm({ onClose, onImport }: { onClose: () => void; onImport: () => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [pic, setPic] = useState<AvatarChoice>({ character: "blob", color: CHARACTERS.blob.color });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [model, setModel] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const models = useBotModels();
  // Members may make bots when the workspace allows it, but importing is for admins (and can be switched off).
  const [canImport, setCanImport] = useState(false);
  useEffect(() => {
    api<{ role: string; allowAssistantImport?: boolean }>("/api/me")
      .then((m) => setCanImport(m.role !== "member" && m.allowAssistantImport !== false))
      .catch(() => {});
  }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ bot: { id: string } }>("/api/bots", {
        method: "POST",
        json: { name: name.trim(), instructions: NEW_BOT_INSTRUCTIONS, ...(model ? { modelOption: model } : {}) },
      });
      await api(`/api/bots/${r.bot.id}/avatar`, { method: "PUT", json: { avatar: pic } });
      window.dispatchEvent(new CustomEvent(BOTS_CHANGED));
      router.push(`/ask/bots/dm/${r.bot.id}`);
      onClose();
    } catch (x) {
      setErr((x as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal labelledBy="nb-title" className="gm-newbot" onClose={onClose} busy={busy} initial="#nb-name">
      <div className="gm-head">
        <h2 id="nb-title">New Bot</h2>
        <button type="button" className="gm-x" aria-label="Close" disabled={busy} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <form onSubmit={create} className="gm-newbot-form">
        <div className="bp-newbot-preview">
          <BotAvatarIcon bot={{ id: "new", name: name.trim(), avatar: pic }} size={90} color={choiceColor(pic)} />
        </div>
        <label className="sr-only" htmlFor="nb-name">
          Name
        </label>
        <input
          id="nb-name"
          className="gm-field gm-center"
          value={name}
          maxLength={40}
          placeholder="Name your bot"
          autoComplete="off"
          onChange={(e) => setName(e.target.value)}
        />
        <AvatarPicker name={name.trim()} value={pic} onChange={setPic} />
        <details className="gm-advanced" open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary>Advanced</summary>
          <label className="gm-adv-label" htmlFor="nb-model">
            Model
          </label>
          <ModelSelect id="nb-model" models={models} value={model} emptyLabel="Workspace default" onChange={setModel} />
          <p className="note">
            {modelHint(models, model, models?.defaultLabel ? `Workspace default: ${models.defaultLabel}` : "")}
          </p>
        </details>
        {canImport && (
          <button type="button" className="linkb gm-import-link" disabled={busy} onClick={onImport}>
            Import from ChatGPT, Claude or Grok
          </button>
        )}
        {err && <p className="err">{err}</p>}
        <div className="gm-foot">
          <button type="button" className="gm-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="gm-btn primary" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Whether this person may make bots (admins; members when the workspace lets everyone). */
export function useCanCreateBots(): boolean {
  const [can, setCan] = useState(false);
  useEffect(() => {
    let stop = false;
    api<{ canCreate?: boolean }>("/api/bots/settings")
      .then((r) => !stop && setCan(!!r.canCreate))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, []);
  return can;
}

/** Sent after a bot is made or changed, so the Ask sidebar's tiles follow. */
export const BOTS_CHANGED = "inferazo:bots-changed";
