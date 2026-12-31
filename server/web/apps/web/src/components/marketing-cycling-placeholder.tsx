'use client';

import { useEffect, useState, useSyncExternalStore, type JSX } from 'react';
import styles from './unstoppable-code-landing.module.css';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const SITE_BUILDER_PLACEHOLDER_INTERVAL_MS = 5_200;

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

  const prefersReducedMotion = useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );

  useEffect(() => {
    if (prefersReducedMotion) return undefined;
    let outgoingTimer: number | undefined;
    const interval = window.setInterval(() => {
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
