'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChatToolStepLive } from './live-tool-activity';

/** A live line's words stay at least this long before other words replace them. */
const LIVE_WORDS_HOLD_MS = 700;

/** A call that just ended keeps the line this long before it reads "Thinking". */
const LIVE_THINKING_QUIET_MS = 500;

interface HeldLive {
  readonly live: ChatToolStepLive;
  /** When these words took the line, on the `performance.now()` clock. */
  readonly since: number;
}

/**
 * Whether a running turn has been `idle` (no step of its own on screen) for
 * a quiet moment. A "Thinking" line that stands apart from the steps comes
 * and goes as calls start and finish; shown at once, it would flash in the
 * gap between two quick calls. Hosts show it only once this is true.
 */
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

/**
 * What a live line shows, given what its turn does now (`live`). Calls that
 * follow each other quickly would otherwise swap the line's words faster than
 * they can be read, with "Thinking" flashing between two calls. So the line
 * follows `live` no faster than one change per hold, landing on whatever is
 * current when the hold ends (a call that came and went in between is
 * skipped), and it reads "Thinking" only once nothing has started for a quiet
 * moment.
 *
 * Only a line whose host names its activity (`id`) is held. A call waiting
 * for approval says so at once, and stops saying so at once: a line that
 * showed a waiting call follows the next activity without a hold, so it
 * never reads "waiting" after the approval settled. The first words show at
 * once.
 */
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
    // Still the held activity: nothing to follow. Its newest words are kept
    // as they render (below).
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
  // The held activity is still the current one but drawn anew: its words or
  // state can change under the same id ("Choosing a model…" to "Thinking",
  // a call that stops waiting). Keep its place in the hold and take the new
  // look, so a hold that outlasts it shows what was last on screen, never
  // words already replaced. A state update during render: React re-runs
  // this render at once, before committing.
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
  // The held words were a call waiting for approval: that state is over.
  if (held.live.waiting === true) return live;
  return held.live;
}
