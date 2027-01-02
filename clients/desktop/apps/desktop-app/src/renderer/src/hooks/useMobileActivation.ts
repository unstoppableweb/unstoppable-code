import { useEffect, useState } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { getBrandMobileApps } from '@/lib/brand';

export interface UseMobileActivationResult {
  activated: boolean;
  resolved: boolean;
}

export interface UseMobileActivationOptions {
  enabled?: boolean;
}

export function useMobileActivation({
  enabled = true,
}: UseMobileActivationOptions = {}): UseMobileActivationResult {
  const [activated, setActivated] = useState(false);
  const [resolved, setResolved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (getBrandMobileApps() === null) {
      setResolved(true);
      return;
    }
    if (!enabled) {
      return;
    }
    let latest = 0;
    let confirmedActivated = false;
    const refresh = (forceRefresh = false): void => {
      const seq = ++latest;
      const stale = (): boolean => cancelled || seq !== latest;
      const load = window.api?.loadCanopyCloudMobileActivation;
      if (typeof load !== 'function') {
        setResolved(true);
        return;
      }
      const request = forceRefresh ? load({ forceRefresh: true }) : load();
      void request
        .then((state) => {
          if (stale()) return;
          if (!state.resolved) {
            return;
          }
          confirmedActivated = state.hasMobileActivation;
          setActivated(state.hasMobileActivation);
          setResolved(true);
        })
        .catch(() => {
          if (stale()) return;
          setResolved(true);
        });
    };

    const refreshOnVisible = (): void => {
      if (confirmedActivated) return;
      if (document.visibilityState === 'visible') {
        refresh(true);
      }
    };
    const refreshOnFocus = (): void => {
      if (confirmedActivated) return;
      refresh(true);
    };
    const refreshOnAccountChange = (): void => {
      confirmedActivated = false;
      setResolved(false);
      refresh(true);
    };

    refresh();
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshOnVisible);
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      refreshOnAccountChange,
    );
    return (): void => {
      cancelled = true;
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', refreshOnVisible);
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        refreshOnAccountChange,
      );
    };
  }, [enabled]);

  return { activated, resolved };
}
