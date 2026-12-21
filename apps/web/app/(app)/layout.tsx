import { loadConfig } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ModeProvider } from "@/lib/mode-context";
import { shellPrefs } from "@/lib/prefs";
import { requireTenant } from "@/lib/server/context";
import { planBanner } from "@/lib/server/entitlements";
import { HttpError } from "@/lib/server/http";
import { saasModels } from "@/lib/server/models";
import { getStarted, readPrefs } from "@/lib/server/personal";
import { db } from "@/lib/server/services";
import { mySpaces } from "@/lib/server/spaces";
import { getSettings } from "@/lib/server/tenants";
import { CallProvider } from "./ask/bots/bot/call";
import { DesktopBridge } from "./desktop-bridge";
import { GetStarted } from "./get-started";
import { Nav } from "./nav";
import { PrefsApplier } from "./prefs-applier";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  let ctx: Awaited<ReturnType<typeof requireTenant>>;
  try {
    ctx = await requireTenant(await headers());
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) redirect("/sign-in");
    if (e instanceof HttpError && e.status === 403) redirect("/onboarding");
    throw e;
  }
  const admin = ctx.role === "owner" || ctx.role === "admin";
  const cfg = loadConfig();
  let model: string | null = null;
  let banner: { text: string; urgent: boolean } | null = null;
  if (cfg.mode === "saas") {
    const s = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId)).catch(() => null);
    model = s?.askModel && saasModels().includes(s.askModel) ? s.askModel : cfg.openrouter.defaultModel;
    banner = s ? planBanner(s) : null;
  }
  // Read with the page, not fetched by the browser after it loads, so the sidebar's space switcher and the Get started
  // card are there from the first paint instead of appearing seconds later and pushing the page about.
  const [prefs, spaces, started] = await Promise.all([
    withTenant(db(), ctx.tenantId, (tx) => readPrefs(tx, ctx.tenantId, ctx.userId)).catch(() => null),
    mySpaces(ctx).catch(() => null),
    getStarted(ctx).catch(() => null),
  ]);
  const shell = shellPrefs(prefs);
  const spaceList = spaces?.map((x) => ({ id: x.id, name: x.name, kind: x.kind, color: x.color })) ?? null;
  return (
    <ModeProvider mode={cfg.mode} model={model}>
      <PrefsApplier theme={shell.theme} density={shell.density} accent={shell.accent} send={shell.send} />
      <DesktopBridge />
      <div className="app">
        <Nav
          admin={admin}
          tenantName={ctx.tenantName}
          email={ctx.email}
          role={ctx.role}
          mode={cfg.mode}
          spaces={spaceList ? { current: ctx.spaceId ?? "", mine: spaceList } : null}
        />
        <main className="main">
          {banner && (
            <p className={banner.urgent ? "err" : "note warn"} role="status">
              {banner.text} <Link href="/settings/billing">{admin ? "Plan & billing" : "Ask an admin"}</Link>
            </p>
          )}
          <GetStarted admin={admin} initial={started} />
          <CallProvider>{children}</CallProvider>
        </main>
      </div>
    </ModeProvider>
  );
}
