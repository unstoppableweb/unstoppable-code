import { useEffect, useMemo, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isDefaultCoworkWorkspaceId } from '@canopy/desktop-shared/types';
import { useProjectsStore } from '@/stores/projectsStore';

interface EligibilityRead {
  reread: unknown;
  settled: boolean;
  notify?: (next: boolean) => void;
}

/**
 * New installs only: no onboarding marker and no projects of their own.
 * Once first run shows, it stays until `dismiss`: its own import adds
 * projects, and only finishing may take it away.
 */
export function useFirstRunEligibility(
  /** Read the saved marker again whenever this changes. */
  reread?: unknown,
): [
  boolean,
  () => void,
  { read: EligibilityRead; eligible: boolean | 'shown' },
] {
  const hasOwnProjects = useProjectsStore(
    (s) =>
      !s.hasHydratedProjects ||
      s.projects.some((item) => !isDefaultCoworkWorkspaceId(item.id)),
  );
  // Not eligible until preferences say so. A separate "not loaded yet" value
  // showed the same Home, and then rendered all of it a second time on every
  // visit when the reply changed that value to `false`.
  const [eligible, setEligible] = useState<boolean | 'shown'>(false);
  const read = useMemo<EligibilityRead>(
    () => ({ reread, settled: false }),
    [reread],
  );
  useEffect(() => {
    let cancelled = false;
    const settle = (next: boolean): void => {
      if (cancelled) return;
      read.settled = true;
      setEligible(next);
      read.notify?.(next);
    };
    window.api
      .loadPreferences()
      .then((prefs) => {
        settle(
          !Array.isArray(prefs.onboardingCompleted) ||
            prefs.onboardingCompleted.length === 0,
        );
      })
      .catch((error: unknown): void => {
        // Unreadable preferences: fall back to Home, and record why.
        reportClientAppError(error);
        settle(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [read]);
  const show = eligible === 'shown' || (eligible === true && !hasOwnProjects);
  useEffect(() => {
    if (show && eligible === true) setEligible('shown');
  }, [show, eligible]);
  const dismiss = (): void => setEligible(false);
  return [show, dismiss, { read, eligible }];
}
