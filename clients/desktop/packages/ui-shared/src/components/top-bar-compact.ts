import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';

/**
 * The worktree top bar's compact copy tier: below this bar width the Launch
 * button folds to its icon and Create PR to "PR" (`MorphLabel` at
 * `topbar-640`). The same width as the `@container topbar` rule in
 * `canopy-tokens-core.css` those labels fall back to before the bar has
 * measured itself.
 */
const TOP_BAR_COMPACT_BELOW_PX = 640;

/**
 * Once compact, the bar has to grow this much past
 * {@link TOP_BAR_COMPACT_BELOW_PX} before the copy comes back. A plain
 * threshold flipped on every pixel of jitter while a window edge or the
 * sidebar was dragged across it, so Launch blinked between its label and its
 * icon and moved the controls beside it each time.
 */
const TOP_BAR_EXPAND_MARGIN_PX = 24;

/**
 * The next compact state for a bar `width` px wide. The first measurement
 * uses the plain threshold, matching the container-query fallback; after
 * that, collapsing happens below the threshold and expanding only once the
 * bar clears it by {@link TOP_BAR_EXPAND_MARGIN_PX}.
 */
function nextTopBarCompact(previous: boolean | null, width: number): boolean {
  if (previous === true) {
    return width < TOP_BAR_COMPACT_BELOW_PX + TOP_BAR_EXPAND_MARGIN_PX;
  }
  return width < TOP_BAR_COMPACT_BELOW_PX;
}

/**
 * The measured compact state of the enclosing worktree top bar, or `null`
 * outside one (and before it measures), where labels keep the container
 * query.
 */
const TopBarCompactContext = createContext<boolean | null>(null);

export const TopBarCompactProvider = TopBarCompactContext.Provider;

export function useTopBarCompact(): boolean | null {
  return useContext(TopBarCompactContext);
}

/**
 * Measures the element the returned ref lands on and latches its compact
 * state with {@link nextTopBarCompact}. The bar's own width never depends on
 * the controls inside it (it is an inline-size container that fills its
 * row), so collapsing a control cannot feed back into the measurement.
 * Without `ResizeObserver` the state stays `null` and the container query
 * decides.
 */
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
      // A detached or hidden bar reports 0; keep the last state for it.
      if (width <= 0) return;
      const next = nextTopBarCompact(latest.current, width);
      if (next === latest.current) return;
      latest.current = next;
      commit(() => setCompact(next));
    };
    // A state set in a layout effect renders before the first paint.
    apply(element.getBoundingClientRect().width, (run) => run());
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      // Observations arrive after layout and before paint; rendering the
      // switch synchronously lands it in the same frame as the new width,
      // as the container query did, instead of one frame late.
      if (entry !== undefined) apply(entry.contentRect.width, flushSync);
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, []);

  return [compact, ref] as const;
}
