import { useEffect, useState } from 'react';
import { readDisplayAccount } from '@/lib/mountReads';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';

export { isGuestAccount };

export function useIsGuestCredential(): boolean {
  const resolved = useGuestCredentialState();
  const [lastKnownGuest, setLastKnownGuest] = useState(false);
  useEffect(() => {
    if (resolved !== undefined) setLastKnownGuest(resolved);
  }, [resolved]);
  return resolved ?? lastKnownGuest;
}

export function useGuestCredentialState(): boolean | undefined {
  const [isGuest, setIsGuest] = useState<boolean | undefined>(undefined);

  useEffect(() => {
    const loadAccount = window.api?.loadCanopyCloudAccount;
    if (typeof loadAccount !== 'function') {
      return;
    }
    let revision = 0;
    const refresh = (): void => {
      const current = ++revision;
      setIsGuest(undefined);
      void readDisplayAccount(current === 1 ? 'mount' : 'refresh')
        .then((account) => {
          if (current === revision) {
            setIsGuest(
              account.read && account.read !== 'ok'
                ? undefined
                : isGuestAccount(account),
            );
          }
        })
        .catch(() => {
          if (current === revision) setIsGuest(undefined);
        });
    };
    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      revision++;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, []);

  return isGuest;
}
