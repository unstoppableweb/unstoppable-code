import { useEffect, useState } from 'react';
import type { BrowserSharedProfileState } from '@canopy/protocol/browser-profiles';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

export interface SharedProfileForNewTasks {
  readonly state: BrowserSharedProfileState | null;
  readonly setState: (state: BrowserSharedProfileState) => void;
}

export function useSharedProfileForNewTasks(
  refreshKey: unknown,
): SharedProfileForNewTasks {
  const [state, setState] = useState<BrowserSharedProfileState | null>(null);
  useEffect(() => {
    let canceled = false;
    window.api.browser.profiles
      .sharedState()
      .then((next) => {
        if (!canceled) setState(next);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      canceled = true;
    };
  }, [refreshKey]);
  return { state, setState };
}

export function sharedProfileOnForNewTasks(
  state: BrowserSharedProfileState | null,
  profileId: string,
): boolean {
  return (
    state?.profile?.profileId === profileId &&
    typeof state.preference?.enabledAt === 'string'
  );
}

export function sharedProfileStartsNewTasks(
  state: BrowserSharedProfileState | null,
  profileId: string,
): boolean {
  return (
    sharedProfileOnForNewTasks(state, profileId) &&
    state?.profile?.agentPermissions.allowEnable === true
  );
}
