import { useEffect, useMemo, useRef, useState } from 'react';
import {
  rememberCardLayout,
  rememberedCardLayout,
} from './activityCardLayoutMemory';

/**
 * How long a task's own remembered rows hold their places while their
 * sections answer. Past it, a row whose section still has nothing leaves.
 */
const REMEMBERED_HOLD_MS = 1500;

/**
 * How long the card waits on its first answers when all it has is a guess,
 * or nothing: long enough for the usual answers, short enough to feel quick.
 */
const FIRST_REVEAL_MS = 400;

const NO_KEYS: ReadonlySet<string> = new Set();
const NO_VALUES: Readonly<Record<string, string>> = {};

export interface ActivityCardSettle {
  /** Remembered sections still holding their rows while they answer. */
  readonly pending: ReadonlySet<string>;
  /** Nothing remembered and no answers settled yet: show loading. */
  readonly loading: boolean;
  /** The chat's last plain-text values, shown while their sections load. */
  readonly values: Readonly<Record<string, string>>;
  /**
   * The rows are a guess from other chats of this kind, with no values, so
   * a waiting row can't know whether it shows one; this chat's own memory
   * knows, and a row it remembers without a value waits without one.
   */
  readonly guessed: boolean;
}

/**
 * Opens a task's Activity card with the rows it had last time, so its
 * sections don't pop in one by one as each answers whether it has content.
 *
 * Until the card settles, each remembered section keeps its row (pending)
 * and a task with nothing remembered shows loading. The card settles once
 * every remembered section has answered with content (and with a value,
 * where it had one), or the hold runs out. Settled rows are remembered for
 * the chat and for its kind.
 */
export function useActivityCardSettle({
  enabled,
  taskKey,
  kind,
  renderable,
  contentKeys,
  valueTexts,
  hydrating,
}: {
  readonly enabled: boolean;
  readonly taskKey: string;
  readonly kind: string;
  /** Sections this task can show at all, in card order. */
  readonly renderable: readonly string[];
  /** Sections that have content now, in card order. */
  readonly contentKeys: readonly string[];
  /** Plain-text values the sections with content show now. */
  readonly valueTexts: Readonly<Record<string, string>>;
  /** The host is still delivering its data; nothing settles meanwhile. */
  readonly hydrating: boolean;
}): ActivityCardSettle {
  // Read once per task: what this task opens with must not change as the
  // card remembers what it settles on.
  const memory = useMemo(
    () => (enabled ? rememberedCardLayout(taskKey, kind) : null),
    [enabled, taskKey, kind],
  );
  const [settledTask, setSettledTask] = useState<string | null>(null);
  // Settling belongs to one visit: leaving a task forgets it, so coming back
  // waits on its sections again rather than counting the last visit.
  const [visitedTask, setVisitedTask] = useState(taskKey);
  if (visitedTask !== taskKey) {
    setVisitedTask(taskKey);
    setSettledTask(null);
  }
  const settled = settledTask === taskKey && visitedTask === taskKey;
  const content = new Set(contentKeys);
  // A section that had a value hasn't answered until its value is back.
  const missing = memory
    ? memory.keys.filter(
        (key) =>
          renderable.includes(key) &&
          (!content.has(key) ||
            (memory.values[key] !== undefined &&
              valueTexts[key] === undefined)),
      )
    : [];
  const answered = memory !== null && missing.length === 0;
  const holdMs = memory?.exact === true ? REMEMBERED_HOLD_MS : FIRST_REVEAL_MS;

  useEffect(() => {
    if (!enabled || settled || hydrating) return undefined;
    if (answered) {
      setSettledTask(taskKey);
      return undefined;
    }
    const timer = window.setTimeout(() => setSettledTask(taskKey), holdMs);
    return (): void => window.clearTimeout(timer);
  }, [enabled, settled, hydrating, answered, holdMs, taskKey]);

  // Remembered when the rows change, compared as text so a render with the
  // same rows writes nothing; the ref hands the effect those rows.
  const latestRows = useRef({ keys: contentKeys, values: valueTexts });
  latestRows.current = { keys: contentKeys, values: valueTexts };
  const signature = JSON.stringify(latestRows.current);
  useEffect(() => {
    if (!enabled || !settled || hydrating) return;
    rememberCardLayout(taskKey, kind, latestRows.current);
  }, [enabled, settled, hydrating, taskKey, kind, signature]);

  if (!enabled || settled) {
    return {
      pending: NO_KEYS,
      loading: false,
      values: NO_VALUES,
      guessed: false,
    };
  }
  return {
    pending: new Set(missing),
    loading: memory === null,
    values: memory?.values ?? NO_VALUES,
    guessed: memory?.exact !== true,
  };
}
