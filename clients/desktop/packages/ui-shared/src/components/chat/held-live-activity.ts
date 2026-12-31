'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChatToolStepLive } from './live-tool-activity';

const LIVE_WORDS_HOLD_MS = 700;

const LIVE_THINKING_QUIET_MS = 500;

interface HeldLive {
  readonly live: ChatToolStepLive;
  readonly since: number;
}

export function useLiveThinkingDue(idle: boolean): boolean {
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (!idle) {
      setDue(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setDue(true), LIVE_THINKING_QUIET_MS);
    return (): void => window.clearTimeout(timer);
  }, [idle]);
  return idle && due;
}

export function useHeldLiveActivity(
  live: ChatToolStepLive | undefined,
): ChatToolStepLive | undefined {
  const [held, setHeld] = useState<HeldLive | undefined>(undefined);
  const latest = useRef(live);
  useEffect(() => {
    latest.current = live;
  });
  const id = live?.id;
  const present = live !== undefined;
  const waiting = live?.waiting === true;
  useEffect(() => {
    const current = latest.current;
    if (current === undefined || id === undefined) {
      setHeld(undefined);
      return undefined;
    }
    if (held === undefined || waiting) {
      if (held?.live.id !== id || held.live.waiting !== current.waiting)
        setHeld({ live: current, since: performance.now() });
      return undefined;
    }
    if (held.live.id === id) return undefined;
    const now = performance.now();
    const wait =
      held.live.waiting === true
        ? 0
        : Math.max(
            held.since + LIVE_WORDS_HOLD_MS - now,
            current.thinking === true ? LIVE_THINKING_QUIET_MS : 0,
          );
    const follow = (): void => {
      const next = latest.current;
      setHeld(
        next === undefined || next.id === undefined
          ? undefined
          : { live: next, since: performance.now() },
      );
    };
    if (wait <= 0) {
      follow();
      return undefined;
    }
    const timer = window.setTimeout(follow, wait);
    return (): void => window.clearTimeout(timer);
  }, [held, id, present, waiting]);
  if (
    held !== undefined &&
    live !== undefined &&
    id !== undefined &&
    held.live.id === id &&
    held.live !== live
  ) {
    setHeld({ live, since: held.since });
  }
  if (live === undefined || id === undefined || waiting) return live;
  if (held === undefined || held.live.id === id) return live;
  if (held.live.waiting === true) return live;
  return held.live;
}
