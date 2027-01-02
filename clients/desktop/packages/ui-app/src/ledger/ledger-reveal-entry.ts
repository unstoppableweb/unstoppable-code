import { useCallback, useEffect, useRef } from 'react';

const REVEAL_FRAMES_MAX = 30;

function nextFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(callback);
  } else {
    setTimeout(callback, 16);
  }
}

export function revealLedgerEntryRow(
  container: HTMLElement | null,
  entryId: string,
  fallback: HTMLElement | null,
): () => void {
  let frames = 0;
  let cancelled = false;
  const attempt = (): void => {
    if (cancelled) return;
    const row = container?.querySelector<HTMLElement>(
      `[data-testid="ledger-entry-row"][data-entry-id="${entryId}"]`,
    );
    if (row !== null && row !== undefined) {
      row.scrollIntoView?.({ block: 'start' });
      return;
    }
    frames += 1;
    if (frames < REVEAL_FRAMES_MAX) {
      nextFrame(attempt);
      return;
    }
    fallback?.scrollIntoView?.({ block: 'start' });
  };
  nextFrame(attempt);
  return () => {
    cancelled = true;
  };
}

export type LedgerEntryReveal = (
  container: HTMLElement | null,
  entryId: string,
  fallback: HTMLElement | null,
) => void;

export function useLedgerEntryReveal(): LedgerEntryReveal {
  const cancelRef = useRef<(() => void) | null>(null);
  useEffect(
    () => (): void => {
      cancelRef.current?.();
    },
    [],
  );
  return useCallback((container, entryId, fallback) => {
    cancelRef.current?.();
    cancelRef.current = revealLedgerEntryRow(container, entryId, fallback);
  }, []);
}
