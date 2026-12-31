'use client';

import { useEffect, useRef } from 'react';
import { offerLifecycleJournalQuarantine } from '@canopy/app-state';

type FailedCommandErrors = Readonly<Record<string, string>>;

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
