"use client";
import { describeOnce, describeSchedule, specToCron } from "@inferazo/bots/schedule";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { NEED_LABELS, type RoutineNeed, type RoutineTemplate } from "@/lib/routine-templates";

interface GalleryTemplate extends RoutineTemplate {
  packName: string | null;
  availability: { ok: boolean; met: RoutineNeed[]; missing: RoutineNeed[]; reason?: string };
}

const TRIGGER_WORDS: Record<string, string> = {
  "email.new": "When a new email arrives",
  "email.bot": "When an email arrives at the bot's address",
  "document.new": "When a document is added",
  "watch.folder": "When a file is added to a watched folder",
  "watch.url": "When the page changes",
};

const zone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** "Weekdays at 07:30 (Africa/Nairobi)" for a template, in the browser's zone. */
export function templateWhen(t: Pick<RoutineTemplate, "trigger" | "schedule" | "config">): string {
  if (t.trigger !== "schedule" || !t.schedule) {
    const base = TRIGGER_WORDS[t.trigger] ?? t.trigger;
    const every = Number(t.config?.everyMinutes);
    return every ? `${base} (checked every ${every >= 60 ? `${every / 60} h` : `${every} min`})` : base;
  }
  if (t.schedule.kind === "once") return describeOnce(new Date(t.schedule.at), zone());
  return describeSchedule(specToCron(t.schedule), zone());
}

/**
 * The template gallery: ~20 ready routines (plus those of packs), each with what it does, what it needs, when it
 * runs and what it may do. Using one adds a PAUSED routine to a new or existing bot.
 */
export function TemplateGallery(p: { onClose: () => void; onUsed: (msg: string, routineId: string) => void }) {
  const [list, setList] = useState<GalleryTemplate[]>([]);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [canUse, setCanUse] = useState(false);
  const [cat, setCat] = useState("All");
  const [open, setOpen] = useState<string | null>(null);
  const [botId, setBotId] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("/api/bots/routines/templates")
      .then((r) => {
        setList(r.templates);
        setBots(r.bots);
        setCanUse(r.canUse);
      })
      .catch((e) => setErr(e.message));
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && p.onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.onClose]);

  const cats = ["All", ...Array.from(new Set(list.map((t) => t.category)))];
  const shown = cat === "All" ? list : list.filter((t) => t.category === cat);

  async function use(t: GalleryTemplate) {
    setErr("");
    setBusy(true);
    try {
      const r = await api(`/api/bots/routines/templates/${t.id}`, {
        method: "POST",
        json: { botId: botId || null, answers, timezone: zone() },
      });
      p.onUsed(
        r.bot
          ? `Made the bot ${r.bot.name} and the routine "${t.title}". It is paused: read it, then switch it on.`
          : `Added "${t.title}". It is paused: read it, then switch it on.`,
        r.routine.id,
      );
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rt-overlay" role="dialog" aria-modal="true" aria-label="Routine templates">
      <div className="rt-sheet">
        <header>
          <h2>Start from a template</h2>
          <button type="button" className="btn g" onClick={p.onClose}>
            Close
          </button>
        </header>
        <p className="note">
          Every template starts <b>paused</b>: nothing runs until you switch it on. Bots only read and draft; sending,
          submitting, buying and deleting always wait for a person.
        </p>
        <fieldset className="rt-seg" aria-label="Category">
          {cats.map((c) => (
            <button key={c} type="button" aria-pressed={c === cat} onClick={() => setCat(c)}>
              {c}
            </button>
          ))}
        </fieldset>
        {err && <p className="err">{err}</p>}
        <div className="cards rt-gallery">
          {shown.map((t) => (
            <div key={t.id} className="card" data-template={t.id}>
              <h4>{t.title}</h4>
              <span className="note" style={{ margin: 0 }}>
                {t.summary}
              </span>
              <span style={{ fontSize: 13 }}>
                <b>When:</b> {templateWhen(t)}
              </span>
              <span style={{ fontSize: 13 }}>
                <b>Needs:</b>
              </span>
              <ul>
                {t.needs.map((n) => (
                  <li key={n} className={t.availability.missing.includes(n) ? "am" : undefined}>
                    {NEED_LABELS[n]}
                    {t.availability.missing.includes(n) ? " (not connected)" : ""}
                  </li>
                ))}
              </ul>
              <span>
                <span className="rt-tag">{t.mode}</span>{" "}
                {t.packName && <span className="rt-tag">{t.packName} pack</span>}
              </span>
              <div className="rt-actions">
                {!t.availability.ok ? (
                  <span className="note am">{t.availability.reason}</span>
                ) : !canUse ? (
                  <span className="note">An admin can add it.</span>
                ) : open === t.id ? (
                  <div>
                    <label className="lbl" style={{ marginTop: 0 }}>
                      Bot
                      <select value={botId} onChange={(e) => setBotId(e.target.value)} style={{ width: "100%" }}>
                        <option value="">New bot: {t.bot.name}</option>
                        {bots.map((b) => (
                          <option key={b.id} value={b.id}>
                            Add to {b.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {(t.ask ?? []).map((q) => (
                      <label key={q.key} className="lbl">
                        {q.label}
                        <input
                          value={answers[q.key] ?? ""}
                          placeholder={q.placeholder}
                          onChange={(e) => setAnswers({ ...answers, [q.key]: e.target.value })}
                          style={{ width: "100%" }}
                        />
                      </label>
                    ))}
                    <div className="row" style={{ marginTop: 8 }}>
                      <button type="button" className="btn" disabled={busy} onClick={() => use(t)}>
                        Add (paused)
                      </button>
                      <button type="button" className="btn g" onClick={() => setOpen(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn g"
                    onClick={() => {
                      setOpen(t.id);
                      setBotId("");
                      setAnswers({});
                      setErr("");
                    }}
                  >
                    Use this template
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
