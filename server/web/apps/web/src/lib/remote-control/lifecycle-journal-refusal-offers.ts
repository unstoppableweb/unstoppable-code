'use client';

import { useEffect, useRef } from 'react';
import { offerLifecycleJournalQuarantine } from '@canopy/app-state';

type FailedCommandErrors = Readonly<Record<string, string>>;

/**
 * CAN-5335: a Portal deletion or archive the paired desktop refused for an
 * unreadable lifecycle journal entry arrives as a streamed command failure.
 * Each observation offers the shared quarantine review for failures not seen
 * before; those in the first observation belong to an earlier visit.
 */
export function createLifecycleJournalRefusalOffers(): (
  failedCommandErrors: FailedCommandErrors,
) => void {
  let seen: Set<string> | null = null;
  return (failedCommandErrors) => {
    const failures = Object.entries(failedCommandErrors);
    if (seen === null) {
      seen = new Set(failures.map(([commandId]) => commandId));
      return;
    }
    for (const [commandId, message] of failures) {
      if (seen.has(commandId)) continue;
      seen.add(commandId);
      offerLifecycleJournalQuarantine(message);
    }
  };
}

/** Observes the shell's streamed failures for the lifetime of the mount. */
export function useLifecycleJournalRefusalOffers(
  failedCommandErrors: FailedCommandErrors,
): void {
  const observeRef = useRef<ReturnType<
    typeof createLifecycleJournalRefusalOffers
  > | null>(null);
  useEffect(() => {
    observeRef.current ??= createLifecycleJournalRefusalOffers();
    observeRef.current(failedCommandErrors);
  }, [failedCommandErrors]);
}
