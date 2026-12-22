/**
 * "What's new" on the Updates page: a short, plain list for the release people are running. Newest first; keep
 * each line one sentence a staff member understands. The detailed per-bundle list stays in each update's manifest.
 */
export interface Release {
  version: string;
  date: string;
  items: string[];
}

export const WHATS_NEW: Release[] = [
  {
    version: "Release 3",
    date: "December 2026",
    items: [
      "Ask can remember short things about you between chats, if you turn it on; see, edit or delete them on Profile → Memory.",
      "Ask can search the web privately (our own search service) and answer with links, or run a Deep research that reads several pages and writes a report with sources.",
      "Pages: publish an answer or a bot's report as a page you can print, or have one built for you (a dashboard, a calculator, a checklist); share it in the workspace or by a link with a password and expiry. A routine can publish and email a report on a schedule.",
    ],
  },
  {
    version: "Release 2",
    date: "December 2026",
    items: [
      "Ask has tabs for chat, Scribe, voice, images and code, and can chat without your documents when an admin allows it.",
      "On app.inferazo.com you can make real pictures, short clips and speech with open-weight models.",
      "Works on phones: the menu folds away and wide tables scroll on their own.",
      "Chats can be renamed and deleted.",
      "Bots can search and quote the workspace's documents.",
      "Invoice exports for Xero and QuickBooks carry real quantities, tax types, account codes and the right date format.",
      "Routines show their schedule in plain words and your own time zone.",
      "Clearer wording about where your data goes, on app.inferazo.com and on your own server.",
    ],
  },
];
