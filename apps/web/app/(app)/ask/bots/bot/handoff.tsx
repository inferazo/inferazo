"use client";
import type { StoredAvatar } from "@/lib/bot-avatar";
import { BotAvatarIcon } from "./avatar";

/**
 * Bots asking bots and web sources in a conversation (18 Dec 2026). Grok Bot's reference shows no bot-to-bot hand-off,
 * so these follow its other conversation parts: the hand-off is a centred event line like "Created routine ⏱ Name"
 * ("Asked" then a chip with the other bot's picture and name), the other bot's answer is a bubble with its picture and
 * name above it, and web sources are the same link chips as the pages a computer visited.
 */

export type HandoffAttachment = { type: "handoff"; botId: string; botName: string };
export type SourcesAttachment = { type: "sources"; items: { url: string; site: string; title: string }[] };

type Bot = { id: string; name: string; avatar?: StoredAvatar | null };

/** "Asked [picture] Computer helper": the event line of a hand-off. */
export function HandoffLine({ a, bots, id }: { a: HandoffAttachment; bots: Bot[]; id: string }) {
  const bot = bots.find((b) => b.id === a.botId) ?? { id: a.botId, name: a.botName };
  return (
    <div id={id} className="msg system bp-handoff" data-testid="handoff-line">
      Asked{" "}
      <span className="bp-handoff-chip" title={`${bot.name} answers below`}>
        <BotAvatarIcon bot={bot} size={14} />
        {bot.name}
      </span>
    </div>
  );
}

/** The picture and name over an answer from a bot other than this conversation's own. */
export function OtherBotName({ bot }: { bot: Bot }) {
  return (
    <span className="bp-otherbot" data-testid="other-bot-name">
      <BotAvatarIcon bot={bot} size={18} />
      {bot.name}
    </span>
  );
}

/** Web pages a bot read or linked for this answer. */
export function SourceChips({ a }: { a: SourcesAttachment }) {
  if (!a.items.length) return null;
  return (
    <ul className="bp-chips bp-sources" aria-label="Sources" data-testid="web-sources">
      {a.items.map((p) => (
        <li key={p.url}>
          <a className="bp-chip" href={p.url} target="_blank" rel="noopener noreferrer nofollow" title={p.url}>
            {/* a letter badge, not the site's favicon: nothing is fetched from the site for the chat */}
            <span className="bp-chip-ico" aria-hidden="true">
              {p.site.charAt(0).toUpperCase()}
            </span>
            <span className="bp-chip-t">{p.title}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
