import { useEffect, useState } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { readCanopyCloudAccountChangeReason } from '@/lib/canopyCloudAccountChange';

export type CanopyCloudSessionExpiry = 'none' | 'hosted' | 'manual';

export function sessionExpiryOf(
  account: CanopyCloudAccountPublicState,
): CanopyCloudSessionExpiry {
  if (
    !account.hasApiKey ||
    account.sessionExpired !== true ||
    isGuestAccount(account)
  )
    return 'none';
  return account.credentialSource === 'manual' || account.authMode === 'api_key'
    ? 'manual'
    : 'hosted';
}

export function useCanopyCloudSessionExpired(): CanopyCloudSessionExpiry {
  const [expiry, setExpiry] = useState<CanopyCloudSessionExpiry>('none');

  useEffect(() => {
    let active = true;
    let readGeneration = 0;
    const api = window.api;

    const refresh = (identityChanged: boolean): void => {
      const generation = ++readGeneration;
      const settleUnread = (): void => {
        if (active && generation === readGeneration && identityChanged) {
          setExpiry('none');
        }
      };
      void api
        .loadCanopyCloudAccount()
        .then((account) => {
          if (!isConclusiveAccountRead(account)) {
            settleUnread();
          } else if (active && generation === readGeneration) {
            setExpiry(sessionExpiryOf(account));
          }
        })
        .catch(settleUnread);
    };
    const onAccountChanged = (event: Event): void => {
      refresh(readCanopyCloudAccountChangeReason(event) === 'identity');
    };

    const unsubscribe = api.onCanopyCloudSessionStatus((): void => {
      refresh(false);
    });
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      onAccountChanged,
    );
    refresh(false);
    return (): void => {
      active = false;
      unsubscribe();
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        onAccountChanged,
      );
    };
  }, []);

  return expiry;
}
