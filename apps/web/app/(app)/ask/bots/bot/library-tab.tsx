"use client";
import { useEffect, useMemo, useState } from "react";
import { AnswerMarkdown } from "@/lib/answer-markdown";
import {
  type BotLibraryItem,
  type DateRange,
  filterBotLibrary,
  groupLibrary,
  LIBRARY_FILTERS,
  type LibraryKind,
} from "@/lib/bot-page";
import { api, fmtDate } from "@/lib/client";
import { Modal } from "@/lib/modal";
import { Icon } from "./icons";

const TYPE_LABEL: Record<string, string> = {
  answer: "Routine results",
  recording: "Screen recordings",
  screenshot: "Screenshots",
  link: "Links it posted",
  site: "Sites it opened",
  document: "Attached documents",
};
const KIND_ICON: Record<LibraryKind, string> = { page: "page", media: "media", link: "link", file: "file" };

/**
 * A bot's Library: everything it made or used that I may see, with search, All / Pages / Media / Links / Files chips
 * and a filter menu (type, date), grouped Today / This week / Older with Show more per group. Rows open a viewer.
 */
export function LibraryTab({ botId, initial }: { botId: string; initial?: BotLibraryItem[] }) {
  const [items, setItems] = useState<BotLibraryItem[] | null>(initial ?? null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | LibraryKind>("all");
  const [type, setType] = useState("all");
  const [range, setRange] = useState<DateRange>("any");
  const [menu, setMenu] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState<BotLibraryItem | null>(null);

  useEffect(() => {
    if (initial) return;
    api<{ items: BotLibraryItem[] }>(`/api/bots/${botId}/library`)
      .then((r) => setItems(r.items))
      .catch((e) => setErr(e.message));
  }, [botId, initial]);

  const shown = useMemo(() => filterBotLibrary(items ?? [], { kind, q, type, range }), [items, kind, q, type, range]);
  const groups = groupLibrary(shown, expanded);
  const types = [...new Set((items ?? []).map((i) => i.type))];
  const filtered = type !== "all" || range !== "any";

  return (
    <div className="bp-lib">
      <div className="bp-lib-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          aria-label="Search the library"
          placeholder="Search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          type="button"
          className={`icon-btn bp-ib ${filtered ? "am" : ""}`}
          aria-label="Filters"
          aria-expanded={menu}
          title="Filter by type and date"
          onClick={() => setMenu(!menu)}
        >
          <Icon name="filter" size={16} />
        </button>
      </div>
      {menu && (
        <div className="bp-lib-menu">
          <label htmlFor="bp-lib-type">Type</label>
          <select id="bp-lib-type" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="all">Any type</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABEL[t] ?? t}
              </option>
            ))}
          </select>
          <label htmlFor="bp-lib-date">Date</label>
          <select id="bp-lib-date" value={range} onChange={(e) => setRange(e.target.value as DateRange)}>
            <option value="any">Any time</option>
            <option value="today">Today</option>
            <option value="week">This week</option>
            <option value="older">Older</option>
          </select>
          {filtered && (
            <button
              type="button"
              className="bp-more"
              onClick={() => {
                setType("all");
                setRange("any");
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      )}
      <fieldset className="bp-chips" aria-label="Show">
        {LIBRARY_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={`bp-chipbtn ${kind === f.key ? "on" : ""}`}
            aria-pressed={kind === f.key}
            onClick={() => setKind(f.key)}
          >
            {f.label}
          </button>
        ))}
      </fieldset>
      {err && <p className="err">{err}</p>}
      {items === null && !err && <p className="note">Loading…</p>}
      {items !== null && !shown.length && (
        <p className="note">
          {items.length ? "Nothing matches." : "Nothing yet. What the bot makes or uses shows here."}
        </p>
      )}
      {groups.map((g) => (
        <section key={g.key} className="bp-sec" aria-label={g.label}>
          <h4>{g.label}</h4>
          <ul className="bp-list">
            {g.items.map((i) => (
              <li key={i.id}>
                <button type="button" className="bp-lib-row" onClick={() => setOpen(i)}>
                  <span className={`bp-lib-ic k-${i.kind}`}>
                    <Icon name={KIND_ICON[i.kind]} size={16} />
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span className="bp-row-name">{i.name}</span>
                    {i.detail && <span className="bp-row-sub">{i.detail}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {g.more > 0 && (
            <button
              type="button"
              className="bp-more"
              onClick={() => setExpanded({ ...expanded, [g.key]: !expanded[g.key] })}
            >
              {expanded[g.key] ? "Show less" : `Show ${g.more} more`}
            </button>
          )}
        </section>
      ))}
      {open && <Viewer item={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Opens one Library item: a page's text, a picture or recording, or a link/file in a new tab. */
function Viewer({ item, onClose }: { item: BotLibraryItem; onClose: () => void }) {
  return (
    <Modal label={item.name} className="gm-libview" onClose={onClose}>
      <div className="bp-modal-head">
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0 }}>{item.name}</h3>
          <span className="note">
            {TYPE_LABEL[item.type] ?? item.type} · {fmtDate(item.createdAt)}
          </span>
        </div>
        <button type="button" className="gm-x" aria-label="Close" onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="gm-body">
        {item.text ? (
          <div className="msg bot" style={{ maxWidth: "100%" }}>
            <AnswerMarkdown text={item.text} citations={[]} />
          </div>
        ) : item.type === "recording" && item.url ? (
          // biome-ignore lint/a11y/useMediaCaption: a screen recording without speech
          <video className="screen" src={item.url} controls preload="metadata" style={{ width: "100%" }} />
        ) : item.type === "screenshot" && item.url ? (
          // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
          <img src={item.url} alt={item.name} style={{ width: "100%", borderRadius: 8 }} />
        ) : item.url ? (
          <p>
            <a href={item.url} target="_blank" rel="noopener noreferrer">
              {item.kind === "file" ? "Open the file" : item.url}
            </a>
          </p>
        ) : null}
        {item.detail && !item.text && <p className="note">{item.detail}</p>}
      </div>
    </Modal>
  );
}
