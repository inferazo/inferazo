"use client";
import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { ApiError } from "@/lib/client";
import { Modal } from "@/lib/modal";

type Source = "chatgpt" | "claude" | "grok" | "grok_bot";
const SOURCES: { id: Source; label: string; help: string; file: boolean }[] = [
  {
    id: "chatgpt",
    label: "ChatGPT",
    help: "In ChatGPT: Settings → Data controls → Export data. Upload the zip from the email. Custom instructions, a custom GPT's instructions and saved memories are not in that zip: paste them below.",
    file: true,
  },
  {
    id: "claude",
    label: "Claude",
    help: "In Claude: Settings → Privacy → Export data. Upload the zip from the email: conversations, projects (their instructions and files) and memory come over.",
    file: true,
  },
  {
    id: "grok",
    label: "Grok",
    help: "At accounts.x.ai: Download account data. Upload the zip; its conversations come over. Paste custom instructions or memories below.",
    file: true,
  },
  {
    id: "grok_bot",
    label: "Grok Bot",
    help: "Grok Bot has no export file. Open the bot's settings there, copy its instructions and what it remembers, and paste them below.",
    file: false,
  },
];

interface Candidate {
  key: string;
  name: string;
  instructions: string;
  from: "pasted" | "project";
  warnings: string[];
}
interface Preview {
  source: Source;
  detected: string | null;
  bots: Candidate[];
  memories: { key: string; text: string; botKey: string | null; warnings: string[] }[];
  chats: { key: string; title: string; createdAt: string | null; messages: number; first: string }[];
  files: { key: string; name: string; chars: number; botKey: string | null; warnings: string[] }[];
  notes: string[];
  truncated: boolean;
  spaces: { id: string; name: string }[];
  currentSpaceId: string | null;
}
interface Done {
  botId: string | null;
  botName: string | null;
  memories: number;
  chats: number;
  files: number;
}

async function post<T>(path: string, form: FormData): Promise<T> {
  const res = await fetch(path, { method: "POST", body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
  return body as T;
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "");

/**
 * Import from another assistant (New Bot → Import, Settings → Bot → Import): ChatGPT, Claude or Grok exports and
 * pasted instructions or memories. Step 1 reads the file on the server and shows what it found; nothing is saved
 * until the person picks, reads the instructions and presses Import (lib/server/assistant-import.ts).
 */
export function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone?: () => void }) {
  const router = useRouter();
  const [source, setSource] = useState<Source>("chatgpt");
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [memText, setMemText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [botKey, setBotKey] = useState<string | null>(null);
  const [botName, setBotName] = useState("");
  const [botText, setBotText] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [mems, setMems] = useState<Set<string>>(new Set());
  const [chatPick, setChatPick] = useState<Set<string>>(new Set());
  const [filePick, setFilePick] = useState<Set<string>>(new Set());
  const [spaceId, setSpaceId] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const src = SOURCES.find((s) => s.id === source)!;

  function form(): FormData {
    const f = new FormData();
    f.set("source", source);
    if (file && src.file) f.set("file", file);
    if (instructions.trim()) f.set("instructions", instructions);
    if (name.trim()) f.set("name", name);
    if (memText.trim()) f.set("memories", memText);
    return f;
  }

  function chooseBot(p: Preview, key: string | null) {
    setBotKey(key);
    const c = p.bots.find((b) => b.key === key);
    setBotName(c?.name ?? "");
    setBotText(c?.instructions ?? "");
    setConfirmed(false);
  }

  async function read(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const p = await post<Preview>("/api/import/assistant", form());
      setPreview(p);
      chooseBot(p, p.bots[0]?.key ?? null);
      setMems(new Set(p.memories.filter((m) => m.warnings.length === 0).map((m) => m.key)));
      setChatPick(new Set(p.chats.length <= 50 ? p.chats.map((c) => c.key) : []));
      setFilePick(new Set(p.files.filter((f) => f.warnings.length === 0).map((f) => f.key)));
      setSpaceId(p.currentSpaceId ?? p.spaces[0]?.id ?? "");
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!preview) return;
    setErr("");
    setBusy(true);
    try {
      const f = form();
      f.set(
        "pick",
        JSON.stringify({
          bot:
            botKey !== null || botText.trim() ? { key: botKey, name: botName, instructions: botText, confirmed } : null,
          memories: [...mems],
          chats: [...chatPick],
          files: [...filePick],
          spaceId,
        }),
      );
      setDone(await post<Done>("/api/import/assistant/save", f));
      onDone?.();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const makingBot = botKey !== null;
  const toggle = (set: Set<string>, key: string, put: (s: Set<string>) => void) => {
    const n = new Set(set);
    if (n.has(key)) n.delete(key);
    else n.add(key);
    put(n);
  };
  const candidate = preview?.bots.find((b) => b.key === botKey) ?? null;
  const canSave = useMemo(() => {
    if (!preview) return false;
    if (makingBot && (!botName.trim() || !botText.trim() || !confirmed)) return false;
    if (!makingBot && mems.size > 0) return false;
    return makingBot || chatPick.size + filePick.size > 0;
  }, [preview, makingBot, botName, botText, confirmed, mems, chatPick, filePick]);

  return (
    <Modal labelledBy="imp-title" className="gm-import" onClose={onClose} busy={busy}>
      <div className="gm-head">
        <h2 id="imp-title">Import from another assistant</h2>
        <button type="button" className="gm-x" aria-label="Close" disabled={busy} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      {done ? (
        <div className="imp-body" data-testid="import-done">
          <p>
            Imported{done.botName ? ` the bot ${done.botName}` : ""}
            {done.memories ? `, ${done.memories} memories` : ""}
            {done.chats ? `, ${done.chats} chats (read-only, under Chat)` : ""}
            {done.files ? `, ${done.files} files (in Documents)` : ""}.
          </p>
          <div className="gm-foot">
            <button type="button" className="gm-btn" onClick={onClose}>
              Close
            </button>
            {done.botId && (
              <button
                type="button"
                className="gm-btn primary"
                onClick={() => {
                  router.push(`/ask/bots/dm/${done.botId}`);
                  onClose();
                }}
              >
                Open {done.botName}
              </button>
            )}
          </div>
        </div>
      ) : !preview ? (
        <form className="imp-body" onSubmit={read}>
          <fieldset className="imp-sources">
            <legend className="sr-only">Import from</legend>
            {SOURCES.map((s) => (
              <label key={s.id} className={source === s.id ? "on" : ""}>
                <input
                  type="radio"
                  name="imp-source"
                  value={s.id}
                  checked={source === s.id}
                  onChange={() => setSource(s.id)}
                />
                {s.label}
              </label>
            ))}
          </fieldset>
          <p className="note">{src.help}</p>
          {src.file && (
            <label className="imp-label">
              Export file (.zip or .json, up to 100 MB)
              <input
                type="file"
                accept=".zip,.json,application/zip,application/json"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </label>
          )}
          <label className="imp-label">
            Bot name
            <input
              className="gm-field"
              value={name}
              maxLength={40}
              placeholder={source === "chatgpt" ? "The custom GPT's name" : "Name for the bot"}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="imp-label">
            {source === "chatgpt" ? "Custom instructions or a custom GPT's instructions" : "Instructions"} (optional)
            <textarea
              className="gm-field imp-area"
              rows={4}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>
          <label className="imp-label">
            Saved memories, one per line (optional)
            <textarea
              className="gm-field imp-area"
              rows={3}
              value={memText}
              onChange={(e) => setMemText(e.target.value)}
            />
          </label>
          <p className="note">
            Read on this server only. Nothing is sent anywhere, and nothing is saved until you pick what to keep.
          </p>
          {err && <p className="err">{err}</p>}
          <div className="gm-foot">
            <button type="button" className="gm-btn" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="gm-btn primary"
              disabled={busy || (!(file && src.file) && !instructions.trim() && !memText.trim())}
            >
              {busy ? "Reading…" : "Read it"}
            </button>
          </div>
        </form>
      ) : (
        <div className="imp-body" data-testid="import-preview">
          {preview.notes.map((n) => (
            <p key={n} className="note">
              {n}
            </p>
          ))}
          <section>
            <h3>Bot</h3>
            <div className="imp-list">
              {preview.bots.map((b) => (
                <label key={b.key}>
                  <input
                    type="radio"
                    name="imp-bot"
                    checked={botKey === b.key}
                    onChange={() => chooseBot(preview, b.key)}
                  />
                  {b.name} <span className="note">{b.from === "project" ? "· project" : "· pasted"}</span>
                </label>
              ))}
              <label>
                <input
                  type="radio"
                  name="imp-bot"
                  checked={botKey === null}
                  onChange={() => chooseBot(preview, null)}
                />
                Don't make a bot
              </label>
            </div>
            {makingBot && (
              <div className="imp-bot">
                <label className="imp-label">
                  Name
                  <input
                    className="gm-field"
                    value={botName}
                    maxLength={40}
                    onChange={(e) => setBotName(e.target.value)}
                  />
                </label>
                <label className="imp-label">
                  Instructions (read them: they become what this bot is told to do)
                  <textarea
                    className="gm-field imp-area"
                    rows={6}
                    value={botText}
                    onChange={(e) => {
                      setBotText(e.target.value);
                      setConfirmed(false);
                    }}
                  />
                </label>
                {candidate && candidate.warnings.length > 0 && (
                  <p className="err" data-testid="import-warning">
                    Check these instructions: they {candidate.warnings.join("; ")}.
                  </p>
                )}
                <label className="imp-check">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />I have
                  read these instructions and they are what this bot should do
                </label>
              </div>
            )}
          </section>
          {preview.memories.length > 0 && (
            <section>
              <h3>
                Memories{" "}
                <span className="note">
                  ({mems.size} of {preview.memories.length})
                  {makingBot ? " · into the bot's memory" : " · make a bot to keep them"}
                </span>
              </h3>
              <ul className="imp-list">
                {preview.memories.map((m) => (
                  <li key={m.key}>
                    <label>
                      <input
                        type="checkbox"
                        checked={mems.has(m.key)}
                        disabled={!makingBot}
                        onChange={() => toggle(mems, m.key, setMems)}
                      />
                      {m.text}
                      {m.warnings.length > 0 && <span className="err"> ({m.warnings.join("; ")})</span>}
                    </label>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {preview.chats.length > 0 && (
            <section>
              <h3>
                Conversations{" "}
                <span className="note">
                  ({chatPick.size} of {preview.chats.length} · read-only history){" "}
                  <button
                    type="button"
                    className="linkb"
                    onClick={() =>
                      setChatPick(
                        chatPick.size === preview.chats.length
                          ? new Set()
                          : new Set(preview.chats.slice(0, 500).map((c) => c.key)),
                      )
                    }
                  >
                    {chatPick.size === preview.chats.length ? "None" : "All"}
                  </button>
                </span>
              </h3>
              <ul className="imp-list imp-chats">
                {preview.chats.map((c) => (
                  <li key={c.key}>
                    <label>
                      <input
                        type="checkbox"
                        checked={chatPick.has(c.key)}
                        onChange={() => toggle(chatPick, c.key, setChatPick)}
                      />
                      <span>
                        {c.title}{" "}
                        <span className="note">
                          · {c.messages} messages{c.createdAt ? ` · ${fmt(c.createdAt)}` : ""}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {preview.files.length > 0 && (
            <section>
              <h3>
                Project files <span className="note">· into Documents in the space below</span>
              </h3>
              <ul className="imp-list">
                {preview.files.map((f) => (
                  <li key={f.key}>
                    <label>
                      <input
                        type="checkbox"
                        checked={filePick.has(f.key)}
                        onChange={() => toggle(filePick, f.key, setFilePick)}
                      />
                      {f.name} <span className="note">· {Math.max(1, Math.round(f.chars / 1000))}k characters</span>
                      {f.warnings.length > 0 && <span className="err"> ({f.warnings.join("; ")})</span>}
                    </label>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {preview.truncated && (
            <p className="note">
              Some items were left out: an import holds at most 2,000 chats, 200 memories and 100 files.
            </p>
          )}
          <label className="imp-label">
            Space
            <select className="gm-field" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
              {preview.spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {err && <p className="err">{err}</p>}
          <div className="gm-foot">
            <button type="button" className="gm-btn" disabled={busy} onClick={() => setPreview(null)}>
              Back
            </button>
            <button type="button" className="gm-btn primary" disabled={busy || !canSave} onClick={save}>
              {busy ? "Importing…" : "Import"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
