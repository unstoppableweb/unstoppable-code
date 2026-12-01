'use client';

import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';

/**
 * Which panel layouts have a Share in the app's top row (CAN-8222). The top
 * row's Share acts on the focused file or browser tab; a file viewer or
 * browser bar in a hosted layout leaves its in-panel Share to it. A layout
 * with no top row (a pop-out window's aux layout, the App Advisor window, a
 * repoless target on the web) or one whose Share tier is shed keeps its
 * in-panel Share. Shared by desktop and web; nothing here branches on host.
 *
 * Reference counted, so StrictMode's double effect or two bars on one key
 * can't leave a stale entry.
 */
const hostedCounts = new Map<string, number>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** Registers a top-row Share for `layoutKey`; returns its release. */
function registerTopRowShare(layoutKey: string): () => void {
  hostedCounts.set(layoutKey, (hostedCounts.get(layoutKey) ?? 0) + 1);
  notify();
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const next = (hostedCounts.get(layoutKey) ?? 1) - 1;
    if (next <= 0) hostedCounts.delete(layoutKey);
    else hostedCounts.set(layoutKey, next);
    notify();
  };
}

/**
 * Hosts `layoutKey`'s Share in the top row while `hosting`. Registered in a
 * layout effect, so there is no painted frame with two Shares or none.
 */
export function useTopRowShareRegistration(
  layoutKey: string,
  hosting: boolean,
): void {
  useLayoutEffect(() => {
    if (!hosting) return undefined;
    return registerTopRowShare(layoutKey);
  }, [hosting, layoutKey]);
}

/** Whether a top-row Share hosts this layout; false with no layout. */
export function useTopRowShareHosted(layoutKey: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => layoutKey !== null && (hostedCounts.get(layoutKey) ?? 0) > 0,
    () => false,
  );
}

/**
 * A box-less wrapper for the top row's Share button that reports whether
 * the bar's slot around it is shed (a narrow bar), so the host can stop
 * hosting the layout and the in-panel Share comes back. Shed is a fact about
 * the bar's width, not the button: a slot with nothing to show (a page that
 * can't be shared) still reports it, and an unmounted slot leaves the host's
 * last value in place, so a target change in a narrow bar never hands Share
 * to the top row while it can't show one. A bar that isn't rendered (a
 * hidden keep-alive bar) reports nothing.
 *
 * `onRemove` runs before the wrapper's nodes leave the document, with the
 * wrapper, so a host can close a share panel anchored inside it.
 */
export function TopRowShareSlot({
  onShedChange,
  onRemove,
  children,
}: {
  readonly onShedChange: (shed: boolean) => void;
  readonly onRemove?: (contents: HTMLElement) => void;
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const onRemoveRef = useRef(onRemove);
  onRemoveRef.current = onRemove;
  useLayoutEffect(() => {
    const slot = ref.current?.parentElement ?? null;
    if (slot === null || typeof ResizeObserver === 'undefined')
      return undefined;
    const measure = (): void => {
      // A bar that isn't rendered (a hidden keep-alive bar) measures
      // nothing, so its layout keeps what it last had.
      const bar = slot.parentElement;
      if (bar === null || bar.getClientRects().length === 0) return;
      if (ref.current?.querySelector('button') == null) {
        // The bars hide a slot that holds no button, so it has no width to
        // read; its tier is still `invisible` while shed, and with no box
        // there is no transition in flight. Hidden, it gets no resize
        // callbacks either: a bar that crosses the tier while no button is
        // showing is read again when a button returns.
        onShedChange(getComputedStyle(slot).visibility === 'hidden');
        return;
      }
      // With a button, the width once the tier's transition ends: a shed
      // tier is 0 wide.
      onShedChange(slot.getBoundingClientRect().width === 0);
    };
    measure();
    // The slot resizes when its tier sheds or returns; a button that
    // appears inside a shed slot changes no size, so its arrival is watched
    // too.
    const resize = new ResizeObserver(measure);
    resize.observe(slot);
    const mutations = new MutationObserver(measure);
    if (ref.current !== null)
      mutations.observe(ref.current, { childList: true, subtree: true });
    return (): void => {
      resize.disconnect();
      mutations.disconnect();
    };
  }, [onShedChange]);
  useLayoutEffect(
    () => (): void => {
      const contents = ref.current;
      if (contents !== null) onRemoveRef.current?.(contents);
    },
    [],
  );
  return (
    <span ref={ref} className="contents">
      {children}
    </span>
  );
}
