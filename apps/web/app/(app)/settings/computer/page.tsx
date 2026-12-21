"use client";
import Link from "next/link";
import { CloudDesktops } from "./cloud-desktops";
import { ComputerAdmin } from "./computer-admin";
import { ComputerList } from "./computer-list";

/**
 * Settings → Bot's computer. Bots use their computer from the chat (Ask → Bots → a bot, the "Bot's computer" button
 * shows the screen); this page holds what an admin sets up around it, moved here from the old Ask → Computers tab.
 */
export default function Page() {
  return (
    <>
      <h2>Bot's computer</h2>
      <p className="note">
        Ask a bot for something that needs a browser and it uses its own computer, from the chat. Watch it with the{" "}
        <Link href="/ask/bots">Bot's computer</Link> button in the bot's conversation. Here: past tasks and their
        recordings, skills, signed-in sites and the computer's settings.
      </p>
      <CloudDesktops />
      <ComputerAdmin />
      <details style={{ marginTop: 22 }}>
        <summary className="note">Computers for your bots</summary>
        <ComputerList />
      </details>
    </>
  );
}
