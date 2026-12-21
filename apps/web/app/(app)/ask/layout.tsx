/**
 * Ask and its areas (Chat, Bots, Scribe, Voice, Images, Create, Library, Data, Code). There is no tab bar: the Ask
 * sidebar (../ask-rail.tsx) lists the bots and chats, and its launcher opens every other area.
 */
export default function AskLayout({ children }: { children: React.ReactNode }) {
  return <div className="askpage askpanel">{children}</div>;
}
