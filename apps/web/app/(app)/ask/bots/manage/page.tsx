"use client";
import { Settings } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { openSettings } from "@/lib/ask-events";
import { api, fmtDate } from "@/lib/client";
import { WhereItRuns } from "@/lib/mode-context";
import { BOTS_CHANGED, BotListItem, NewBotDialog, useDms } from "../bot/bot-list";
import { ALWAYS, reachText, type SettingsBot } from "../bot/bot-settings";
import { optionLine, useBotModels } from "../bot/model-picker";

type Effect = SettingsBot["approvalEffects"][number];
interface Approval {
  id: string;
  runId: string;
  botName: string;
  tool: string;
  effect: Effect;
  args: Record<string, unknown>;
  summary?: string | null;
  expiresAt: string;
  createdAt: string;
}
const scheduleText = (b: SettingsBot) => (b.routines.length ? b.routines.map((r) => r.when).join("; ") : "When asked");

/**
 * All bots: what each does, when it runs, what it can reach and what waits for you. New Bot is the 440x560 dialog
 * (name, picture, colour); everything else about a bot is in its settings (the gear here, or in its details panel),
 * which open in the settings modal. ?bot=<id> opens that bot's settings, ?new=1 New Bot.
 */
export default function Bots() {
  const [bots, setBots] = useState<SettingsBot[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState("");
  const [dmAccess, setDmAccess] = useState<{ adminsReadBotDms: boolean; canChange: boolean } | null>(null);
  const dms = useDms();

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const b = q.get("bot");
    // After the Ask sidebar (which hosts the modal) has started listening.
    if (b) setTimeout(() => openSettings("bot", b), 0);
    if (q.get("new") === "1") setCreating(true);
    api("/api/bots/dm-access")
      .then((r) => typeof r.adminsReadBotDms === "boolean" && setDmAccess(r))
      .catch(() => {});
  }, []);

  // Only the newest list request may write the list (a slow refresh must not put back an older list).
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const [b, a] = await Promise.all([api("/api/bots"), api("/api/bots/approvals")]);
    if (seq !== loadSeq.current) return;
    setBots(b.bots);
    setCanEdit(b.canEdit);
    setCanCreate(!!b.canCreate);
    setApprovals(a.approvals);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 10_000);
    // New Bot, a saved or deleted bot (settings modal) reload the table at once.
    const changed = () => load().catch(() => {});
    window.addEventListener(BOTS_CHANGED, changed);
    return () => {
      clearInterval(t);
      window.removeEventListener(BOTS_CHANGED, changed);
    };
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  const decide = (id: string, decision: "approve" | "reject") =>
    act(async () => {
      await api(`/api/bots/approvals/${id}`, { method: "POST", json: { decision } });
      await load();
    });

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <h2>Bots</h2>
        {canCreate && (
          <button type="button" className="gm-btn primary" onClick={() => setCreating(true)}>
            New Bot
          </button>
        )}
      </div>
      <p className="note">
        Named bots with a job. Each run happens in a locked box: no internet, only the model and the tools you allow in
        the bot's settings. Sending, submitting, buying and deleting always wait for a person.
      </p>
      <WhereItRuns work="bots" />
      {err && <p className="err">{err}</p>}

      {approvals.length > 0 && (
        <div className="card" id="approvals" style={{ borderColor: "var(--am)" }}>
          <h3>Waiting for you</h3>
          <table>
            <tbody>
              {approvals.map((a) => (
                <tr key={a.id}>
                  <td>
                    <b>{a.botName}</b> wants to <b>{a.tool}</b> <span className="pill am">{a.effect}</span>
                    {a.summary ? (
                      <p>{a.summary}</p>
                    ) : (
                      <pre className="log">{JSON.stringify(a.args, null, 1).slice(0, 600)}</pre>
                    )}
                    <span className="note">
                      Asked {fmtDate(a.createdAt)} · lapses {fmtDate(a.expiresAt)}
                    </span>
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button type="button" className="btn" onClick={() => decide(a.id, "approve")}>
                      Approve
                    </button>{" "}
                    <button type="button" className="btn g" onClick={() => decide(a.id, "reject")}>
                      Not now
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <table>
        <thead>
          <tr>
            <th>Bot</th>
            <th>Job</th>
            <th>Schedule</th>
            <th>Can reach</th>
            <th>Made by</th>
            <th>Waiting for you</th>
            <th>
              <span className="sr-only">Settings</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {bots.map((b) => (
            <tr key={b.id} style={{ opacity: b.enabled ? 1 : 0.55 }}>
              <td style={{ minWidth: 200 }}>
                <BotListItem bot={b} dm={dms.find((d) => d.botId === b.id)} />
              </td>
              <td>{b.instructions.slice(0, 110)}</td>
              <td style={{ minWidth: 96 }}>{scheduleText(b)}</td>
              <td>{reachText(b)}</td>
              <td style={{ maxWidth: 170, overflowWrap: "anywhere" }}>
                {b.ownerName ?? "Someone who left"}
                {b.access?.mode === "selected" && b.access.userIds?.length === 1 && !b.access.groupIds?.length && (
                  <span className="note"> · private</span>
                )}
              </td>
              <td>
                {b.waiting ? <span className="am">{b.waiting} to decide</span> : "None"}
                <span className="note">
                  {" "}
                  · approval for {[...new Set([...b.approvalEffects, ...ALWAYS])].join(", ")}
                </span>
              </td>
              <td>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`${b.name} settings`}
                  title="Settings"
                  onClick={() => openSettings("bot", b.id)}
                >
                  <Settings size={16} aria-hidden="true" />
                </button>
              </td>
            </tr>
          ))}
          {!bots.length && (
            <tr>
              <td colSpan={7} className="note">
                No bots yet.{canCreate ? " Make one with New Bot." : " An admin can make one."}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {canEdit && <MembersBots />}
      {dmAccess && canEdit && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>Conversations with bots</h3>
          <p className="note">
            Each person's conversation with a bot is private to them. The workspace owner can let owners and admins open
            them (for example to check what a bot told someone); each opening is in the activity log.
          </p>
          <label>
            <input
              type="checkbox"
              style={{ width: "auto", minHeight: 0, marginRight: 8 }}
              checked={dmAccess.adminsReadBotDms}
              disabled={!dmAccess.canChange}
              onChange={(e) =>
                act(async () =>
                  setDmAccess({
                    ...dmAccess,
                    ...(await api("/api/bots/dm-access", {
                      method: "PUT",
                      json: { adminsReadBotDms: e.target.checked },
                    })),
                  }),
                )
              }
            />
            Owners and admins may open people's conversations with bots
            {!dmAccess.canChange && <span className="note"> (only the owner can change this)</span>}
          </label>
        </div>
      )}
      {creating && <NewBotDialog onClose={() => setCreating(false)} />}
    </>
  );
}

/**
 * Members' bots (admins): who can make bots, and the models members may pick for their own bots. Members' bots get no
 * more than the member has (docs/guides/bots.md, "Members' own bots").
 */
function MembersBots() {
  const models = useBotModels();
  const [s, setS] = useState<{ botCreators: "everyone" | "admins"; memberBotModels: string[] | null } | null>(null);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState("");
  useEffect(() => {
    api("/api/bots/settings")
      .then((r) => setS({ botCreators: r.botCreators, memberBotModels: r.memberBotModels ?? null }))
      .catch((e) => setErr(e.message));
  }, []);
  if (!s) return err ? <p className="err">{err}</p> : null;
  const all = models?.all ?? [];
  const save = async (patch: Partial<NonNullable<typeof s>>) => {
    setErr("");
    setSaved("");
    try {
      await api("/api/bots/settings", { method: "PATCH", json: patch });
      setS({ ...s, ...patch });
      setSaved("Saved.");
      window.dispatchEvent(new CustomEvent(BOTS_CHANGED));
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  const list = s.memberBotModels;
  return (
    <div className="card" style={{ marginTop: 14 }} data-testid="members-bots">
      <h3>Members' bots</h3>
      <p className="note">
        Members can make their own bots, private to them until they share them. A member's bot can't reach more than the
        member can, and its limits stay at the defaults unless you raise them. You see and can change every bot.
      </p>
      <label htmlFor="bot-creators">Who can make bots</label>
      <select
        id="bot-creators"
        value={s.botCreators}
        style={{ maxWidth: 260 }}
        onChange={(e) => save({ botCreators: e.target.value as "everyone" | "admins" })}
      >
        <option value="everyone">Everyone</option>
        <option value="admins">Admins only</option>
      </select>
      {all.length > 0 && (
        <>
          <label style={{ marginTop: 12 }}>Models members may pick</label>
          <p className="note">
            {list === null
              ? "Every model allowed for bots. Untick a model to keep it for admins' bots."
              : "Only the ticked models. A member's bot on a model you untick moves to the workspace default."}
          </p>
          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
            {all.map((o) => {
              const on = list === null || list.includes(o.id);
              return (
                <button
                  key={o.id}
                  type="button"
                  className={`opt ${on ? "on" : ""}`}
                  aria-pressed={on}
                  onClick={() => {
                    const cur = list ?? all.map((x) => x.id);
                    const next = on ? cur.filter((x) => x !== o.id) : [...cur, o.id];
                    save({ memberBotModels: next.length === all.length ? null : next });
                  }}
                >
                  {optionLine(o)}
                </button>
              );
            })}
          </div>
        </>
      )}
      {err && <p className="err">{err}</p>}
      {saved && <p className="note">{saved}</p>}
    </div>
  );
}
