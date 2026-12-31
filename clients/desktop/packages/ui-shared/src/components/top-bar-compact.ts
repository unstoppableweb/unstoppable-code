import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';

const TOP_BAR_COMPACT_BELOW_PX = 640;

const TOP_BAR_EXPAND_MARGIN_PX = 24;

function nextTopBarCompact(previous: boolean | null, width: number): boolean {
  if (previous === true) {
    return width < TOP_BAR_COMPACT_BELOW_PX + TOP_BAR_EXPAND_MARGIN_PX;
  }
  return width < TOP_BAR_COMPACT_BELOW_PX;
}

const TopBarCompactContext = createContext<boolean | null>(null);

export const TopBarCompactProvider = TopBarCompactContext.Provider;

export function useTopBarCompact(): boolean | null {
  return useContext(TopBarCompactContext);
}

export function useTopBarCompactMeasurement(): readonly [
  boolean | null,
  RefObject<HTMLDivElement | null>,
] {
  const [compact, setCompact] = useState<boolean | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  const latest = useRef<boolean | null>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const apply = (width: number, commit: (run: () => void) => void): void => {
      if (width <= 0) return;
      const next = nextTopBarCompact(latest.current, width);
      if (next === latest.current) return;
      latest.current = next;
      commit(() => setCompact(next));
    };
    apply(element.getBoundingClientRect().width, (run) => run());
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) apply(entry.contentRect.width, flushSync);
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, []);

  return [compact, ref] as const;
}
