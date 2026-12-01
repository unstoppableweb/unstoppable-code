'use client';

import { useEffect, useState, useSyncExternalStore, type JSX } from 'react';
import styles from './unstoppable-code-landing.module.css';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const SITE_BUILDER_PLACEHOLDER_INTERVAL_MS = 5_200;

/**
 * Lazily-created singleton `MediaQueryList`.
 *
 * React calls `getSnapshot` on every render and again after every store
 * notification, so creating a fresh live `MediaQueryList` per call would
 * allocate one on each of those. The list is stateless from our perspective —
 * we only read `.matches` — so one shared instance is safe and lets
 * `subscribeToReducedMotion` attach to the very object the snapshot reads.
 *
 * The cache is keyed on the `matchMedia` function itself so it self-invalidates
 * if that binding is ever swapped (which is exactly what a test double does) —
 * cheaper and less error-prone than exporting a reset hook only tests call.
 */
let cachedMatchMedia: Window['matchMedia'] | null = null;
let cachedReducedMotionQuery: MediaQueryList | null = null;

function reducedMotionQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || !window.matchMedia) return null;
  if (cachedMatchMedia !== window.matchMedia) {
    cachedMatchMedia = window.matchMedia;
    cachedReducedMotionQuery = window.matchMedia(REDUCED_MOTION_QUERY);
  }
  return cachedReducedMotionQuery;
}

function subscribeToReducedMotion(onStoreChange: () => void): () => void {
  const query = reducedMotionQuery();
  if (!query) return () => {};
  query.addEventListener('change', onStoreChange);
  return () => query.removeEventListener('change', onStoreChange);
}

function getReducedMotionSnapshot(): boolean {
  return reducedMotionQuery()?.matches ?? false;
}

function getReducedMotionServerSnapshot(): boolean {
  return false;
}

export function CyclingComposerPlaceholder({
  placeholders,
  testId,
}: {
  placeholders: readonly string[];
  testId?: string;
}): JSX.Element {
  const [placeholderState, setPlaceholderState] = useState<{
    index: number;
    outgoing: string | null;
  }>({ index: 0, outgoing: null });

  // WCAG 2.2.2 (Pause, Stop, Hide): this swaps VISIBLE text on an indefinite
  // 5.2s timer with no pause control. The stylesheet's reduced-motion rule
  // flattens the cross-fade but cannot stop a JS timer, so without this gate a
  // reduced-motion visitor gets an abrupt jump-cut every 5.2s -- strictly worse
  // than the animation they asked to avoid. This composer renders on `/`,
  // `/code`, `/work`, and every composer product page.
  const prefersReducedMotion = useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );

  useEffect(() => {
    if (prefersReducedMotion) return undefined;
    let outgoingTimer: number | undefined;
    const interval = window.setInterval(() => {
      // Retire the previous fade-out before scheduling the next one. Today the
      // 5.2s cadence is far longer than the 360ms fade so only one can ever be
      // pending, but reassigning the handle blind meant any future shortening
      // of the interval would silently strand a timer the cleanup cannot reach.
      if (outgoingTimer !== undefined) window.clearTimeout(outgoingTimer);
      setPlaceholderState((current) => ({
        index: (current.index + 1) % placeholders.length,
        outgoing: placeholders[current.index] ?? null,
      }));
      outgoingTimer = window.setTimeout(() => {
        outgoingTimer = undefined;
        setPlaceholderState((current) => ({ ...current, outgoing: null }));
      }, 360);
    }, SITE_BUILDER_PLACEHOLDER_INTERVAL_MS);

    return () => {
      window.clearInterval(interval);
      if (outgoingTimer !== undefined) window.clearTimeout(outgoingTimer);
    };
  }, [placeholders, prefersReducedMotion]);

  return (
    <span className={styles.websiteBuilderPlaceholder}>
      {placeholderState.outgoing && (
        <span
          aria-hidden="true"
          className={styles.websiteBuilderPlaceholderOutgoing}
        >
          {placeholderState.outgoing}
        </span>
      )}
      <span
        aria-hidden="true"
        className={styles.websiteBuilderPlaceholderIncoming}
        data-testid={testId}
        key={placeholderState.index}
      >
        {placeholders[placeholderState.index]}
      </span>
    </span>
  );
}
