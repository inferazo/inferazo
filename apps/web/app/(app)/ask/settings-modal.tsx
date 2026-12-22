"use client";
import {
  BarChart3,
  Bot as BotIcon,
  Settings as Gear,
  KeyRound,
  Monitor,
  ShieldCheck,
  SlidersHorizontal,
  User,
  UserPlus,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { api, usd } from "@/lib/client";
import { Modal } from "@/lib/modal";
import { useMode } from "@/lib/mode-context";
import { VAULT_TRIAL_PRIVACY, vaultPrivacy } from "@/lib/privacy";
import { GsRow, GsSection, GsSwitch } from "@/lib/settings-ui";
import { PREFS_EVENT } from "../prefs-applier";
import ApprovalSettings from "../settings/approvals/page";
import ComputerSettings from "../settings/computer/page";
import { VaultView } from "../settings/vault/vault-view";
import { BotAvatarIcon } from "./bots/bot/avatar";
import { BOTS_CHANGED, type ListBot } from "./bots/bot/bot-list";
import { BotSettings } from "./bots/bot/bot-settings";
import { ImportDialog } from "./bots/bot/import-dialog";

export const SECTIONS = [
  { id: "general", label: "General", Icon: Gear },
  { id: "account", label: "Account", Icon: User },
  { id: "usage", label: "Usage", Icon: BarChart3 },
  { id: "bot", label: "Bot", Icon: BotIcon },
  { id: "permissions", label: "Permissions", Icon: ShieldCheck },
  { id: "vault", label: "Vault", Icon: KeyRound },
  { id: "computer", label: "Bot's computer", Icon: Monitor },
  { id: "workspace", label: "Workspace", Icon: SlidersHorizontal },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];
const isSection = (s: unknown): s is SectionId => SECTIONS.some((x) => x.id === s);

/**
 * Ask's settings, a 900x700 modal like Grok Bot's (screenshots 18-27): a 215px left nav (General, Account, Usage, Bot,
 * Permissions, Vault, plus our Bot's computer and Workspace), Invite teammates pinned at its foot, and on the right an
 * H1 with grouped cards. The bot gear opens it on Bot for that bot. Permissions, Vault and Bot's computer show the
 * same panels as their /settings pages (which stay, for links and phones); Workspace lists every admin page.
 */
export function SettingsModal(p: {
  admin: boolean;
  email: string;
  tenantName: string;
  role: string;
  mode: string;
  section?: string;
  botId?: string;
  bots: ListBot[];
  onClose: () => void;
}) {
  const [sec, setSec] = useState<SectionId>(isSection(p.section) ? p.section : "general");
  const [botId, setBotId] = useState(p.botId ?? p.bots[0]?.id ?? "");
  const scroller = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const title = SECTIONS.find((s) => s.id === sec)!.label;
  // biome-ignore lint/correctness/useExhaustiveDependencies: back to the top on each section change
  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
    setScrolled(false);
  }, [sec]);
  useEffect(() => {
    if (!botId && p.bots[0]) setBotId(p.bots[0].id);
  }, [p.bots, botId]);

  return (
    <Modal labelledBy="gs-h1" className="gm-settings" onClose={p.onClose}>
      <nav className="gs-nav" aria-label="Settings">
        <ul>
          {SECTIONS.filter((s) => s.id !== "workspace" || p.admin).map(({ id, label, Icon }) => (
            <li key={id}>
              <button
                type="button"
                className={sec === id ? "on" : ""}
                aria-current={sec === id ? "page" : undefined}
                onClick={() => setSec(id)}
              >
                <Icon size={17} aria-hidden="true" />
                {label}
              </button>
            </li>
          ))}
        </ul>
        {p.admin && (
          <Link className="gs-invite" href="/users/new" onClick={p.onClose}>
            <UserPlus size={15} aria-hidden="true" /> Invite teammates
          </Link>
        )}
      </nav>
      <div className="gs-main" ref={scroller} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 40)}>
        <div className={`gs-sticky ${scrolled ? "on" : ""}`} aria-hidden={!scrolled}>
          {title}
        </div>
        <button type="button" className="gm-x gs-close" aria-label="Close settings" onClick={p.onClose}>
          <X size={18} aria-hidden="true" />
        </button>
        <h1 id="gs-h1" className="gs-h1">
          {title}
        </h1>
        {sec === "general" && <General bots={p.bots} />}
        {sec === "account" && <Account {...p} />}
        {sec === "usage" && <Usage admin={p.admin} />}
        {sec === "bot" && p.admin && <ImportRow />}
        {sec === "bot" &&
          (p.bots.length === 0 ? (
            <p className="note">No bots yet. Make one with New Bot.</p>
          ) : (
            <>
              {p.bots.length > 1 && (
                <GsSection>
                  <GsRow title="Settings for" htmlFor="gs-bot">
                    <span className="gs-botpick">
                      {p.bots.find((b) => b.id === botId) && (
                        <BotAvatarIcon bot={p.bots.find((b) => b.id === botId)!} size={22} />
                      )}
                      <select id="gs-bot" className="gs-pill" value={botId} onChange={(e) => setBotId(e.target.value)}>
                        {p.bots.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    </span>
                  </GsRow>
                </GsSection>
              )}
              {botId && <BotSettings key={botId} botId={botId} onDeleted={p.onClose} />}
            </>
          ))}
        {sec === "permissions" && (
          <div className="gs-embed">
            <ApprovalSettings />
          </div>
        )}
        {sec === "vault" && (
          <div className="gs-embed">
            <VaultView
              privacy={vaultPrivacy(p.mode === "saas" ? "saas" : "onprem")}
              available
              trialPrivacy={VAULT_TRIAL_PRIVACY}
            />
          </div>
        )}
        {sec === "computer" && (
          <div className="gs-embed">
            <ComputerSettings />
          </div>
        )}
        {sec === "workspace" && <Workspace onClose={p.onClose} />}
      </div>
    </Modal>
  );
}

type Prefs = {
  theme?: string;
  density?: string;
  accent?: string;
  sendWithMod?: boolean;
  defaultBotId?: string | null;
};

function General({ bots }: { bots: ListBot[] }) {
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api<{ prefs: Prefs }>("/api/me/prefs")
      .then((r) => setPrefs(r.prefs ?? {}))
      .catch((e) => setErr(e.message));
  }, []);
  async function save(patch: Prefs) {
    setErr("");
    const before = prefs;
    setPrefs({ ...prefs, ...patch });
    try {
      const r = await api<{ prefs: Prefs }>("/api/me/prefs", { method: "PATCH", json: patch });
      setPrefs(r.prefs);
      window.dispatchEvent(
        new CustomEvent(PREFS_EVENT, {
          detail: {
            theme: r.prefs.theme,
            density: r.prefs.density,
            accent: r.prefs.accent ?? "bot",
            send: r.prefs.sendWithMod ? "mod" : "enter",
          },
        }),
      );
    } catch (e) {
      setPrefs(before);
      setErr((e as Error).message);
    }
  }
  if (!prefs) return <p className="note">{err || "Loading…"}</p>;
  return (
    <>
      {err && <p className="err">{err}</p>}
      <GsSection label="Appearance">
        <GsRow title="Theme" htmlFor="gs-theme">
          <select
            id="gs-theme"
            className="gs-pill"
            value={prefs.theme ?? "dark"}
            onChange={(e) => save({ theme: e.target.value })}
          >
            <option value="system">Follow system</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </GsRow>
        <GsRow title="Accent" sub="Your bubbles and the voice button in a bot's chat" htmlFor="gs-accent">
          <select
            id="gs-accent"
            className="gs-pill"
            value={prefs.accent ?? "bot"}
            onChange={(e) => save({ accent: e.target.value })}
          >
            <option value="bot">Bot colour</option>
            <option value="blue">Blue</option>
            <option value="amber">Amber</option>
            <option value="grey">Grey</option>
          </select>
        </GsRow>
        <GsRow title="Density" htmlFor="gs-density">
          <select
            id="gs-density"
            className="gs-pill"
            value={prefs.density ?? "comfortable"}
            onChange={(e) => save({ density: e.target.value })}
          >
            <option value="comfortable">Comfortable</option>
            <option value="compact">Compact</option>
          </select>
        </GsRow>
      </GsSection>
      <GsSection label="Input">
        <GsRow title="Send message with ⌘ ↵" sub="Off: Enter sends and Shift+Enter makes a new line">
          <GsSwitch
            on={!!prefs.sendWithMod}
            label="Send message with Cmd+Enter"
            onChange={(v) => save({ sendWithMod: v })}
          />
        </GsRow>
      </GsSection>
      <GsSection label="Bots">
        <GsRow title="Open on" sub="Where Bots opens, and the bot Ask suggests first" htmlFor="gs-default">
          <select
            id="gs-default"
            className="gs-pill"
            value={prefs.defaultBotId ?? ""}
            onChange={(e) => save({ defaultBotId: e.target.value || null })}
          >
            <option value="">The chat room</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </GsRow>
      </GsSection>
    </>
  );
}

function Account(p: { email: string; tenantName: string; role: string; mode: string; onClose: () => void }) {
  const router = useRouter();
  return (
    <>
      <GsSection>
        <GsRow
          title={p.email}
          sub={`${p.tenantName} · ${p.role} · ${p.mode === "saas" ? "app.inferazo.com" : "This server"}`}
        >
          <button
            type="button"
            className="gm-btn"
            onClick={async () => {
              await authClient.signOut();
              router.push("/sign-in");
            }}
          >
            Sign out
          </button>
        </GsRow>
      </GsSection>
      <GsSection label="You">
        <GsRow title="Profile and memory" sub="Your name, what bots remember about you, notifications">
          <Link className="gm-btn" href="/profile" onClick={p.onClose}>
            Open
          </Link>
        </GsRow>
        <GsRow title="Passkeys and sign-in" sub="Passkeys, devices and sessions">
          <Link className="gm-btn" href="/profile#passkeys" onClick={p.onClose}>
            Open
          </Link>
        </GsRow>
        <GsRow title="Spaces" sub="Your team spaces in this workspace">
          <Link className="gm-btn" href="/spaces" onClick={p.onClose}>
            Open
          </Link>
        </GsRow>
      </GsSection>
    </>
  );
}

type UsageReport = {
  scope: "workspace" | "own";
  totals: { calls: number; costUsd: number; runs: number };
  trial: { capUsd: number; spentUsd: number; leftUsd: number; endsAt: string | null } | null;
  byBot: { botId: string | null; name: string; calls: number; costUsd: number }[];
};

function Usage({ admin }: { admin: boolean }) {
  const [u, setU] = useState<UsageReport | null>(null);
  const [err, setErr] = useState("");
  const { mode } = useMode();
  useEffect(() => {
    api<UsageReport>("/api/usage")
      .then(setU)
      .catch((e) => setErr(e.message));
  }, []);
  if (!u) return <p className="note">{err || "Loading…"}</p>;
  const pct = u.trial ? Math.min(100, Math.round((u.trial.spentUsd / Math.max(u.trial.capUsd, 0.000001)) * 100)) : null;
  return (
    <>
      {u.trial && (
        <GsSection label="Trial allowance">
          <GsRow title={`${pct}% used`} sub={`${usd(u.trial.spentUsd)} of ${usd(u.trial.capUsd)}`} stack>
            <meter className="gs-bar" min={0} max={100} value={pct ?? 0} aria-label="Trial allowance used" />
          </GsRow>
        </GsSection>
      )}
      <GsSection label={u.scope === "workspace" ? "This workspace, last 30 days" : "Your use, last 30 days"}>
        <GsRow title="Model calls" sub={`${u.totals.runs} bot runs`}>
          <span className="gs-val">{u.totals.calls}</span>
        </GsRow>
        <GsRow title="Cost" sub="Local models cost nothing per call">
          <span className="gs-val">{usd(u.totals.costUsd)}</span>
        </GsRow>
      </GsSection>
      {u.byBot.length > 0 && (
        <GsSection label="By bot">
          {u.byBot.slice(0, 6).map((b) => (
            <GsRow key={b.botId ?? "none"} title={b.name} sub={`${b.calls} calls`}>
              <span className="gs-val">{usd(b.costUsd)}</span>
            </GsRow>
          ))}
        </GsSection>
      )}
      <GsSection>
        <GsRow title="Usage and costs" sub="By day, bot, person and model, with export">
          <Link className="gm-btn" href="/usage">
            Open
          </Link>
        </GsRow>
        {admin && mode === "saas" && (
          <GsRow title="Plan and billing">
            <Link className="gm-btn" href="/settings/billing">
              Open
            </Link>
          </GsRow>
        )}
      </GsSection>
    </>
  );
}

const WORKSPACE_PAGES = [
  { href: "/settings", title: "Workspace", sub: "Name, time zone, connectors, API keys, search services" },
  { href: "/settings/models", title: "Model sources", sub: "Which models each part of Inferazo uses" },
  { href: "/settings/approvals", title: "Approvals and network", sub: "The full Permissions page" },
  { href: "/settings/activity", title: "Activity log", sub: "Who did what, and forwarding" },
  { href: "/settings/sso", title: "Single sign-on" },
  { href: "/settings/scim", title: "SCIM" },
  { href: "/settings/remote", title: "Remote access" },
  { href: "/users", title: "People", sub: "Invite, roles, remove" },
  { href: "/connectors", title: "Connect apps", sub: "Mail, calendars, files and other apps" },
  { href: "/backups", title: "Backups" },
  { href: "/updates", title: "Updates" },
];

function Workspace({ onClose }: { onClose: () => void }) {
  return (
    <GsSection label="Admin pages">
      {WORKSPACE_PAGES.map((w) => (
        <GsRow key={w.href} title={w.title} sub={w.sub}>
          <Link className="gm-btn" href={w.href} onClick={onClose}>
            Open
          </Link>
        </GsRow>
      ))}
    </GsSection>
  );
}

/** Settings → Bot: "Import from another AI assistant", as in Grok Bot's Settings → Bot (admins: it makes a bot). */
function ImportRow() {
  const [open, setOpen] = useState(false);
  return (
    <GsSection>
      <GsRow
        title="Import from another AI assistant"
        sub="A bot, its memory, chats and files from ChatGPT, Claude or Grok"
      >
        <button type="button" className="gs-pill" onClick={() => setOpen(true)}>
          Import
        </button>
      </GsRow>
      {open && (
        <ImportDialog
          onClose={() => setOpen(false)}
          onDone={() => window.dispatchEvent(new CustomEvent(BOTS_CHANGED))}
        />
      )}
    </GsSection>
  );
}
