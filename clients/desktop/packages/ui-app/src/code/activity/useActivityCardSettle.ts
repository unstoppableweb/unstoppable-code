import { useEffect, useMemo, useRef, useState } from 'react';
import {
  rememberCardLayout,
  rememberedCardLayout,
} from './activityCardLayoutMemory';

const REMEMBERED_HOLD_MS = 1500;

const FIRST_REVEAL_MS = 400;

const NO_KEYS: ReadonlySet<string> = new Set();
const NO_VALUES: Readonly<Record<string, string>> = {};

export interface ActivityCardSettle {
  readonly pending: ReadonlySet<string>;
  readonly loading: boolean;
  readonly values: Readonly<Record<string, string>>;
  readonly guessed: boolean;
}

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
  readonly renderable: readonly string[];
  readonly contentKeys: readonly string[];
  readonly valueTexts: Readonly<Record<string, string>>;
  readonly hydrating: boolean;
}): ActivityCardSettle {
  const memory = useMemo(
    () => (enabled ? rememberedCardLayout(taskKey, kind) : null),
    [enabled, taskKey, kind],
  );
  const [settledTask, setSettledTask] = useState<string | null>(null);
  const [visitedTask, setVisitedTask] = useState(taskKey);
  if (visitedTask !== taskKey) {
    setVisitedTask(taskKey);
    setSettledTask(null);
  }
  const settled = settledTask === taskKey && visitedTask === taskKey;
  const content = new Set(contentKeys);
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
