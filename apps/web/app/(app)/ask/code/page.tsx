import { headers } from "next/headers";
import { Suspense } from "react";
import { chatPanelInitial } from "@/lib/server/ask-initial";
import { workspaceInfo } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { CodeTab } from "../code-tab";
import { type Info, Workspace } from "./workspace";

export const dynamic = "force-dynamic";

/** Ask → Code: the workspace (projects, agent, editor, preview) where it runs here; the code chat otherwise. */
export default async function Page() {
  const ctx = await requireTenant(await headers());
  const info = (await workspaceInfo(ctx)) as Info;
  if (!info.enabled) return <CodeTab initial={await chatPanelInitial(ctx, "code")} />;
  return (
    <Suspense>
      <Workspace info={info} />
    </Suspense>
  );
}
