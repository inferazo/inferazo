/** Line icons for a bot's page (24px grid, currentColor), so buttons match the theme without an icon library. */
const PATHS: Record<string, string> = {
  computer: "M4 5h16v10H4z M9 19h6 M12 15v4",
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4z",
  panel: "M4 4h16v16H4z M15 4v16",
  plus: "M12 5v14 M5 12h14",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z M5 11a7 7 0 0 0 14 0 M12 18v3",
  wave: "M4 10v4 M8 7v10 M12 4v16 M16 7v10 M20 10v4",
  share: "M12 3v12 M7 8l5-5 5 5 M5 14v6h14v-6",
  send: "M4 12l16-8-6 16-2-6z",
  stop: "M7 7h10v10H7z",
  play: "M8 5v14l11-7z",
  chevronDown: "M6 9l6 6 6-6",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-4-4",
  filter: "M4 6h16 M7 12h10 M10 18h4",
  page: "M6 3h9l3 3v15H6z M9 10h6 M9 14h6",
  media: "M4 5h16v14H4z M10 9l5 3-5 3z",
  link: "M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1 M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1",
  file: "M6 3h8l4 4v14H6z M14 3v4h4",
  micOff:
    "M3 3l18 18 M9 9v3a3 3 0 0 0 5.1 2.1 M15 9.3V6a3 3 0 0 0-5.7-1.3 M5 11a7 7 0 0 0 11.3 5.5 M19 11a7 7 0 0 1-.6 2.8 M12 18v3",
  hangup:
    "M3 15.5c5-4.7 13-4.7 18 0l-2.3 2.6c-.4.4-1 .5-1.5.2l-2.2-1.4a1 1 0 0 1-.4-1v-1.7a11 11 0 0 0-5.2 0v1.7a1 1 0 0 1-.4 1l-2.2 1.4c-.5.3-1.1.2-1.5-.2z",
  chat: "M4 5h16v11H9l-5 4z M8 9h8 M8 12h5",
  close: "M6 6l12 12 M18 6L6 18",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  hand: "M8 13V5a1.5 1.5 0 0 1 3 0v6 M11 11V4a1.5 1.5 0 0 1 3 0v7 M14 11V5.5a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3 14a1.5 1.5 0 0 1 2.5-1.6L8 15",
  lock: "M6 11h12v9H6z M8 11V8a4 4 0 0 1 8 0v3",
  up: "M7 11v9H4v-9z M7 11l4-7c1.5 0 2.5 1 2.2 2.6L12.6 10H18a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 16.8 20H7",
  down: "M7 13V4H4v9z M7 13l4 7c1.5 0 2.5-1 2.2-2.6L12.6 14H18a2 2 0 0 0 2-2.3l-1.2-6A2 2 0 0 0 16.8 4H7",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
  chevUp: "M6 15l6-6 6 6",
  chevDown: "M6 9l6 6 6-6",
  expand: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
  shrink: "M9 4v5H4 M15 4v5h5 M9 20v-5H4 M15 20v-5h5",
  reply: "M10 8L4 13l6 5 M4 13h10a6 6 0 0 1 6 6",
  copy: "M8 8h11v12H8z M5 16V4h11",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13",
  unread: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  quote: "M6 17h3l2-4V7H5v6h3z M14 17h3l2-4V7h-6v6h3z",
};

export function Icon({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name] ?? ""} />
    </svg>
  );
}
