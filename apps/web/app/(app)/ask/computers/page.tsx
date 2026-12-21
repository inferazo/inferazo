import { redirect } from "next/navigation";

/**
 * Ask → Computers was removed (18 Dec 2026): a bot uses its computer from the chat, Grok Bot style. The old address
 * opens the bots' chat; the computer's settings and past tasks are in Settings → Bot's computer.
 */
export default function Page() {
  redirect("/ask/bots");
}
