import { useCallback, useEffect, useRef, useState } from 'react';

const FOLLOW_THRESHOLD_PX = 48;

export interface FollowLatestRefs {
  readonly scrollerRef: (element: HTMLElement | null) => void;
  readonly contentRef: (element: HTMLElement | null) => void;
}

export function useFollowLatest(): FollowLatestRefs {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [content, setContent] = useState<HTMLElement | null>(null);
  const following = useRef(true);

  useEffect((): (() => void) | void => {
    if (!scroller || !content) return;
    const onScroll = (): void => {
      following.current =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <
        FOLLOW_THRESHOLD_PX;
    };
    const follow = (): void => {
      if (following.current) scroller.scrollTop = scroller.scrollHeight;
    };
    following.current = true;
    follow();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(follow);
    observer?.observe(content);
    return (): void => {
      scroller.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [content, scroller]);

  return {
    scrollerRef: useCallback(
      (element: HTMLElement | null): void => setScroller(element),
      [],
    ),
    contentRef: useCallback(
      (element: HTMLElement | null): void => setContent(element),
      [],
    ),
  };
}
