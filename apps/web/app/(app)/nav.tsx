"use client";
import {
  Activity,
  Archive,
  BellRing,
  Bot,
  CalendarDays,
  ClipboardCheck,
  Code,
  Contact,
  FileText,
  Gauge,
  Image,
  Inbox,
  Layers,
  LayoutTemplate,
  Library,
  LogIn,
  type LucideIcon,
  Mail,
  Menu,
  MessageSquare,
  Mic,
  Monitor,
  Package,
  Plug,
  Receipt,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  SquareKanban,
  Stethoscope,
  Users,
  WandSparkles,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { api } from "@/lib/client";
import { pageTitle } from "@/lib/page-title";
import { GROUPS, type Group, isBuilt, PAGES, type PageDef } from "@/lib/pages";
import { AskRail } from "./ask-rail";
import { type SpaceItem, SpaceSwitcher } from "./space-switcher";

/** Sidebar icon per page key (lucide-react, ISC). Sub-pages use their parent's. */
const ICONS: Record<string, LucideIcon> = {
  login: LogIn,
  status: Activity,
  ask: MessageSquare,
  documents: FileText,
  pages: LayoutTemplate,
  voice: Mic,
  media: Image,
  code: Code,
  packs: Package,
  invoice: Receipt,
  scribe: Stethoscope,
  email: Mail,
  bots: Bot,
  approvals: BellRing,
  tasks: SquareKanban,
  attention: Inbox,
  search: Search,
  contacts: Contact,
  mail: Mail,
  calendar: CalendarDays,
  computers: Monitor,
  connectors: Plug,
  marketplace: Library,
  users: Users,
  spaces: Layers,
  activity: ScrollText,
  usage: Gauge,
  updates: RefreshCw,
  report: ClipboardCheck,
  backups: Archive,
  settings: Settings,
  setup: WandSparkles,
};

function PageIcon({ k }: { k: string }) {
  const Icon = ICONS[k] ?? FileText;
  return <Icon size={16} strokeWidth={1.75} aria-hidden="true" />;
}

/**
 * Grouped, collapsible sidebar as in the product plan's mock-ups: Workspace, Workflows, Admin. Below 768px it is a
 * drawer behind the menu button in a top bar (Escape, the backdrop or a navigation closes it). It also sets the
 * browser tab title for every page from lib/pages.ts.
 */
export function Nav(p: {
  admin: boolean;
  tenantName: string;
  email: string;
  role: string;
  mode: string;
  /** The space switcher's list, read on the server with the page. */
  spaces?: { current: string; mine: SpaceItem[] } | null;
}) {
  const path = usePathname();
  const router = useRouter();
  const [narrow, setNarrow] = useState(false);
  const [closed, setClosed] = useState<Group[]>([]);
  const [drawer, setDrawer] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const sideRef = useRef<HTMLElement>(null);

  // Tab title per page; pages that know a better one (a chat's name) may set it after this runs.
  // Next.js writes the root layout's metadata title after hydration and on each navigation, so keep ours: set it,
  // and set it again whenever the <title> changes to something else.
  useEffect(() => {
    const want = pageTitle(path);
    const apply = () => {
      if (document.title !== want) document.title = want;
    };
    apply();
    const obs = new MutationObserver(apply);
    obs.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => obs.disconnect();
  }, [path]);
  // A navigation closes the drawer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on path change only
  useEffect(() => {
    setDrawer(false);
  }, [path]);
  useEffect(() => {
    if (!drawer) return;
    sideRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrawer(false);
        menuBtn.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    document.body.classList.add("drawer-open");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("drawer-open");
    };
  }, [drawer]);

  useEffect(() => {
    try {
      setNarrow(localStorage.getItem("iz.nav.narrow") === "1");
      setClosed(JSON.parse(localStorage.getItem("iz.nav.closed") ?? "[]"));
    } catch {}
  }, []);
  // Ask (/ask and every page under it) has its own Grok Bot-style sidebar instead of this one (ask-rail.tsx).
  const ask = path === "/ask" || path.startsWith("/ask/");
  useEffect(() => {
    document.querySelector(".app")?.classList.toggle("navc", narrow && !ask);
    document.querySelector(".app")?.classList.toggle("askmode", ask);
  }, [narrow, ask]);

  // Needs attention: the count beside its name, refreshed every minute and on each navigation.
  const [attention, setAttention] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: path is the refresh signal
  useEffect(() => {
    let stop = false;
    const load = () =>
      api("/api/attention?count=1")
        .then((r) => !stop && setAttention(Number(r.count) || 0))
        .catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [path]);

  const visible = (pg: PageDef) => !pg.adminOnly || p.admin;
  const activeKey = (() => {
    const exact = PAGES.find((pg) => pg.href === path);
    const hit =
      exact ?? [...PAGES].sort((a, b) => b.href.length - a.href.length).find((pg) => path.startsWith(`${pg.href}/`));
    return hit?.parent ?? hit?.key;
  })();

  function toggleGroup(g: Group) {
    const next = closed.includes(g) ? closed.filter((x) => x !== g) : [...closed, g];
    setClosed(next);
    try {
      localStorage.setItem("iz.nav.closed", JSON.stringify(next));
    } catch {}
  }

  if (ask) return <AskRail {...p} />;
  return (
    <>
      <header className="topbar">
        <span className="lw">
          <s />
          <span>Inferazo</span>
        </span>
        <button
          ref={menuBtn}
          type="button"
          className="menub"
          aria-label={drawer ? "Close menu" : "Open menu"}
          aria-expanded={drawer}
          aria-controls="main-nav"
          onClick={() => setDrawer(!drawer)}
        >
          <Menu size={20} aria-hidden="true" />
        </button>
      </header>
      {drawer && <div className="scrim" aria-hidden="true" onClick={() => setDrawer(false)} />}
      <nav id="main-nav" ref={sideRef} className={`side${drawer ? " open" : ""}`} aria-label="Main">
        <div className="logo">
          <span className="lw">
            <s />
            <span>Inferazo</span>
          </span>
          <button
            type="button"
            className="drawerx"
            aria-label="Close menu"
            onClick={() => {
              setDrawer(false);
              menuBtn.current?.focus();
            }}
          >
            <X size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="navt"
            aria-label={narrow ? "Expand sidebar" : "Collapse sidebar"}
            title={narrow ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => {
              setNarrow(!narrow);
              try {
                localStorage.setItem("iz.nav.narrow", narrow ? "0" : "1");
              } catch {}
            }}
          >
            {narrow ? "»" : "«"}
          </button>
        </div>
        {!narrow && <SpaceSwitcher initial={p.spaces} />}
        {GROUPS.map((g) => {
          const items = PAGES.filter((pg) => pg.group === g && visible(pg));
          if (items.length === 0) return null;
          const open = narrow || !closed.includes(g) || items.some((i) => i.key === activeKey);
          return (
            <div key={g}>
              <button type="button" className="gh" aria-expanded={open} onClick={() => toggleGroup(g)}>
                <span>{g}</span>
                <b>{open ? "−" : "+"}</b>
              </button>
              {open &&
                items.map((pg) => (
                  <Link
                    key={pg.key}
                    href={pg.href}
                    title={pg.title}
                    aria-current={pg.key === activeKey ? "page" : undefined}
                  >
                    <i>
                      <PageIcon k={pg.key} />
                    </i>
                    <span>
                      {pg.title}
                      {pg.key === "attention" && attention > 0 && (
                        <small className="nav-count" role="status" aria-label={`${attention} need attention`}>
                          {attention > 99 ? "99+" : attention}
                        </small>
                      )}
                      {!isBuilt(pg) && <small className="soon"> {pg.milestone}</small>}
                      {pg.beta && <small className="beta">Beta</small>}
                    </span>
                  </Link>
                ))}
            </div>
          );
        })}
        <div className="who">
          <div>{p.tenantName}</div>
          <div>
            <Link href="/profile" title="Profile and memory">
              {p.email}
            </Link>{" "}
            · {p.role}
          </div>
          <div>{p.mode === "saas" ? "app.inferazo.com" : "This server"}</div>
          <div>
            <Link href="/help" title="How to use and run Inferazo">
              Help
            </Link>
          </div>
          <button
            type="button"
            className="btn g"
            style={{ marginTop: 8, minHeight: 32, padding: "4px 10px" }}
            onClick={async () => {
              await authClient.signOut();
              router.push("/sign-in");
            }}
          >
            Sign out
          </button>
        </div>
      </nav>
    </>
  );
}
