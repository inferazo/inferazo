import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { parseTab, tabHref } from "@/lib/ask-tabs";
import { chatPanelInitial } from "@/lib/server/ask-initial";
import { requireTenant } from "@/lib/server/context";
import { ChatPanel } from "./chat-panel";

/** Ask → Chat (documents, general, documents first). An old /ask?tab=voice link goes to that tab's own address. */
export default async function Ask({ searchParams }: { searchParams: Promise<Record<string, string | string[]>> }) {
  const sp = await searchParams;
  const tab = parseTab(sp.tab);
  if (tab !== "chat") redirect(tabHref(tab));
  // ?chat=<id> opens one of your chats (the Memory page links a memory to the chat it came from).
  const chat = typeof sp.chat === "string" && /^[A-Za-z0-9-]{1,64}$/.test(sp.chat) ? sp.chat : undefined;
  const initial = await chatPanelInitial(await requireTenant(await headers()), "ask");
  // New chat in the sidebar links to /ask?new=<time>: a fresh key starts an empty conversation.
  const fresh = typeof sp.new === "string" ? sp.new : "";
  return <ChatPanel key={chat ?? `new-${fresh}`} kind="chat" initialChat={chat} initial={initial} />;
}
