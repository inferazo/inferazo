"use client";

import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** How close to the end (px) still counts as "at the newest message". */
export const NEAR_BOTTOM = 48;

/** The window's scroller: the whole document scrolls on a bot's page (there is no inner scroll pane). */
function scroller(): HTMLElement {
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** Distance (px) from the bottom of the viewport to the end of the document. */
export function gapToBottom(el: HTMLElement = scroller()): number {
  const view = window.innerHeight || el.clientHeight;
  return Math.max(0, el.scrollHeight - el.scrollTop - view);
}

/**
 * Keep a conversation at its newest message, as Grok Bot does: open at the bottom and stay there while messages,
 * link chips, recordings and pictures load and grow after the first paint, until the person scrolls up themselves.
 * Scrolling back down to the end (or `toBottom`) pins it again. `away` is true while they are reading further up, for
 * a "Jump to latest" button. `content` is the element whose growth should be followed; `startPinned` false (a ?m=
 * link to an older message) leaves the scroll where that link puts it.
 */
export function useStickToBottom(content: RefObject<HTMLElement | null>, ready: boolean, startPinned = true) {
  const pinned = useRef(startPinned);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);

  const stick = useCallback(() => {
    if (!pinned.current) return;
    const el = scroller();
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  const toBottom = useCallback(() => {
    pinned.current = true;
    setAway(false);
    stick();
  }, [stick]);

  // The person's own scrolling decides: moving up and away from the end unpins; reaching the end pins again. Content
  // growing never moves scrollTop up, so it can't unpin by itself.
  useEffect(() => {
    const onScroll = () => {
      const el = scroller();
      const top = el.scrollTop;
      const gap = gapToBottom(el);
      // Shrinking content clamps scrollTop downwards but leaves it at the end (gap 0): that is not the person.
      if (top < lastTop.current - 1 && gap > 1) pinned.current = false;
      else if (gap <= NEAR_BOTTOM) pinned.current = true;
      lastTop.current = top;
      setAway(!pinned.current && gap > NEAR_BOTTOM);
    };
    // A wheel or trackpad flick upwards unpins at once, before the scroll it causes lands.
    const onWheel = (e: WheelEvent) => {
      const el = scroller();
      if (e.deltaY < 0 && el.scrollHeight > (window.innerHeight || el.clientHeight)) pinned.current = false;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", onWheel);
    };
  }, []);

  // Follow every change in size of the conversation (and of the page: the composer growing, the window resizing).
  useEffect(() => {
    if (!ready) return;
    stick();
    const raf = requestAnimationFrame(stick);
    if (typeof ResizeObserver === "undefined") return () => cancelAnimationFrame(raf);
    const ro = new ResizeObserver(() => stick());
    if (content.current) ro.observe(content.current);
    ro.observe(document.body);
    window.addEventListener("resize", stick);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", stick);
    };
  }, [ready, content, stick]);

  return { away, toBottom, stick, isPinned: () => pinned.current };
}
