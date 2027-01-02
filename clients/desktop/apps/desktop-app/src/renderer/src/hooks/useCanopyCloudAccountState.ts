import { useEffect, useState } from 'react';
import { readDisplayAccount } from '@/lib/mountReads';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';

export interface CanopyCloudAccountState {
  readonly account: CanopyCloudAccountPublicState | null;
  readonly readError: boolean;
}

export function useCanopyCloudAccountState(): CanopyCloudAccountState {
  const [account, setAccount] = useState<CanopyCloudAccountPublicState | null>(
    null,
  );
  const [readError, setReadError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let latest = 0;
    const refresh = (): void => {
      const seq = ++latest;
      const stale = (): boolean => cancelled || seq !== latest;
      void readDisplayAccount(seq === 1 ? 'mount' : 'refresh')
        .then((next) => {
          if (stale()) return;
          setReadError(next.read === 'error');
          if (!isConclusiveAccountRead(next)) return;
          setAccount(next);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      cancelled = true;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, []);

  return { account, readError };
}
