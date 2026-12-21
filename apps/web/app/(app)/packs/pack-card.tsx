"use client";
import Link from "next/link";
import { fmtDate } from "@/lib/client";
import { WhereItRuns } from "@/lib/mode-context";
import { PACK_UI, type PackDef, packById, whatYouGet } from "@/lib/packs";

export interface Pack {
  id: string;
  name: string;
  kind: "core" | "industry";
  version: string;
  description: string;
  offLine: string;
  includes: string[];
  available: boolean;
  unavailable: string | null;
  builtIn: string | null;
  installed: boolean;
  installedAt: string | null;
  installedVersion: string | null;
  check: { ok: boolean; detail: string; at: string } | null;
  includedBy: string | null;
  adds: {
    bots: { name: string; job: string; schedule: string; canReach: string[]; needsApproval: string[] }[];
    prompts: { name: string; text: string }[];
    templates: { name: string; body: string }[];
    settings: {
      emailCategories?: string[];
      invoiceCategories?: string[];
      invoiceAccounts?: Record<string, string>;
      logPromptText?: boolean;
    };
  };
  items: { id: string; kind: string; name: string }[];
}

/** The result of the last switch on/off, shown on the card itself. */
export interface CardResult {
  ok: boolean;
  text: string;
}

/**
 * One pack: what it adds and where, one control that shows its state (Switch on / On + Switch off), the result of
 * the last switch on the card, and the details folded inside the card.
 */
export function PackCard(p: {
  pack: Pack;
  all: Pack[];
  canManage: boolean;
  busy: "on" | "off" | null;
  anyBusy: boolean;
  result: CardResult | null;
  open: boolean;
  onToggle: () => void;
  onSwitch: (on: boolean) => void;
}) {
  const k = p.pack;
  const ui = PACK_UI[k.id];
  const def = packById(k.id) as PackDef | undefined;
  const on = k.installed || !!k.builtIn;
  const by = k.includedBy ? (p.all.find((x) => x.id === k.includedBy)?.name ?? k.includedBy) : null;
  return (
    <div className={`card pack-card${p.open ? " open" : ""}`} id={`pack-${k.id}`} data-state={on ? "on" : "off"}>
      <h3 style={{ margin: 0 }}>{k.name}</h3>
      <p style={{ margin: 0 }}>{ui?.appears ?? k.offLine}</p>
      {k.kind === "industry" && def && (
        <ul className="note" style={{ margin: "2px 0 0", paddingLeft: 18 }}>
          {whatYouGet(def).map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      <div className="row" style={{ marginTop: "auto", alignItems: "center" }}>
        {k.builtIn ? (
          <span className="pill ok">Always on</span>
        ) : !k.available ? (
          <span className="pill">Coming soon</span>
        ) : k.installed ? (
          <>
            <span className="pill ok">On ✓</span>
            {p.canManage && (
              <button
                type="button"
                className="btn g sm"
                disabled={p.anyBusy}
                onClick={() => p.onSwitch(false)}
                data-action="switch-off"
              >
                {p.busy === "off" ? "Switching off…" : "Switch off"}
              </button>
            )}
          </>
        ) : p.canManage ? (
          <button
            type="button"
            className="btn sm"
            disabled={p.anyBusy}
            onClick={() => p.onSwitch(true)}
            data-action="switch-on"
          >
            {p.busy === "on" ? "Testing, then switching on…" : (ui?.setup ?? "Switch on")}
          </button>
        ) : (
          <span className="note">Off. A workspace admin can switch it on.</span>
        )}
        {on && ui?.go && (
          <Link className="btn g sm" href={ui.go[0]}>
            {ui.go[1]}
          </Link>
        )}
        <button
          type="button"
          className="btn g sm"
          onClick={p.onToggle}
          aria-expanded={p.open}
          aria-controls={`pack-${k.id}-details`}
        >
          {p.open ? "Hide details" : "Details"}
        </button>
      </div>
      {by && k.installed && <p className="note">Switched on with {by}.</p>}
      {p.busy === "on" && (
        <p className="note" aria-live="polite">
          Running a quick test with the workspace's model before switching it on…
        </p>
      )}
      {p.result && (
        <p className={p.result.ok ? "ok" : "err"} aria-live="polite">
          {p.result.text}
        </p>
      )}
      {p.open && <PackDetails pack={k} all={p.all} />}
    </div>
  );
}

/** Packs whose work goes to a model: their privacy line comes from lib/privacy.ts, true in both modes. */
const WORK: Record<string, "invoices" | "scribe" | "email" | "ask"> = {
  invoices: "invoices",
  accounting: "invoices",
  scribe: "scribe",
  clinic: "scribe",
  email: "email",
  law: "email",
  docqa: "ask",
};

function PackDetails({ pack: k, all }: { pack: Pack; all: Pack[] }) {
  const s = k.adds.settings;
  return (
    <div
      id={`pack-${k.id}-details`}
      className="pack-details"
      style={{ borderTop: "1px solid var(--ln)", paddingTop: 10 }}
    >
      <p style={{ marginTop: 0 }}>{k.description}</p>
      {WORK[k.id] && <WhereItRuns work={WORK[k.id]!} />}
      {k.unavailable && <p className="am">{k.unavailable}</p>}
      {k.installed && (
        <p className="note">
          On since {fmtDate(k.installedAt)} · version {k.installedVersion ?? k.version}
          {k.check && (
            <>
              {" "}
              · its test: <span className={k.check.ok ? "ok" : "rd"}>{k.check.detail}</span>
            </>
          )}
        </p>
      )}
      {k.includes.length > 0 && (
        <p className="note">
          Also switches on: {k.includes.map((i) => all.find((x) => x.id === i)?.name ?? i).join(", ")}
        </p>
      )}
      {k.adds.bots.length > 0 && (
        <>
          <span className="lbl">Bot presets (added to Bots)</span>
          <ul>
            {k.adds.bots.map((b) => (
              <li key={b.name}>
                <b>{b.name}</b> ({b.schedule}): {b.job}{" "}
                <span className="note">Always asks before: {b.needsApproval.join(", ")}.</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {k.adds.prompts.length > 0 && (
        <>
          <span className="lbl">Saved prompts</span>
          <ul>
            {k.adds.prompts.map((x) => (
              <li key={x.name}>
                <b>{x.name}</b> <span className="note">{x.text}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {k.adds.templates.length > 0 && (
        <>
          <span className="lbl">Document templates</span>
          <ul>
            {k.adds.templates.map((t) => (
              <li key={t.name}>
                <b>{t.name}</b>
              </li>
            ))}
          </ul>
        </>
      )}
      {Object.keys(s).length > 0 && (
        <>
          <span className="lbl">Settings it applies</span>
          <ul>
            {s.emailCategories && <li>Email triage sorts into: {s.emailCategories.join(", ")}</li>}
            {s.invoiceCategories && <li>Invoice categories: {s.invoiceCategories.join(", ")}</li>}
            {s.invoiceAccounts && (
              <li>
                Account codes:{" "}
                {Object.entries(s.invoiceAccounts)
                  .map(([c, a]) => `${c} ${a}`)
                  .join(", ")}
              </li>
            )}
            {s.logPromptText === false && (
              <li>Question text is not kept in the activity log (who asked and when still is)</li>
            )}
          </ul>
        </>
      )}
      {!k.builtIn && (
        <p className="note">
          Switching it off: its saved prompts, templates and bot presets go, its settings go back to what they were, and
          records already stored are kept. You are asked to confirm first.
        </p>
      )}
    </div>
  );
}
