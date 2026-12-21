/** The bots' pages (chat room, bots, routines, skills, bot email, chat apps, approvals) have no tab bar above them,
 * as in Grok Bot: they are reached from the rail's Apps-and-tools launcher, the ⌘K palette and Settings. */
export default function BotsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
