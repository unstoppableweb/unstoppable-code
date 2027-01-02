import { useEffect, useState } from 'react';
import { readDisplayAccount } from '@/lib/mountReads';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { PROJECT_IDENTITY_CAPABILITY } from '@canopy/protocol/project-identity';

function hasResolvedCloudCredential(
  account: CanopyCloudAccountPublicState,
): boolean {
  if (!account.account) return false;
  if (account.credentialSource === 'oauth_desktop') return true;
  return (
    account.authMode === 'api_key' ||
    account.credentialSource === 'manual' ||
    isGuestAccount(account) ||
    (account.hasApiKey && !account.authMode && !account.credentialSource)
  );
}

function isConnected(account: CanopyCloudAccountPublicState): boolean {
  if (isGuestAccount(account)) return false;
  return hasResolvedCloudCredential(account);
}

function useCloudAccountPredicate<T extends boolean | string>(
  predicate: (account: CanopyCloudAccountPublicState) => T,
  fallback: T | null,
  keepPrevious = true,
): T | null {
  const [value, setValue] = useState<T | null>(null);

  useEffect(() => {
    let active = true;
    let readGeneration = 0;
    const loadAccount = window.api?.loadCanopyCloudAccount;
    if (typeof loadAccount !== 'function') {
      setValue(fallback);
      return (): void => {
        active = false;
      };
    }

    const unread = (previous: T | null): T | null =>
      keepPrevious ? (previous ?? fallback) : fallback;
    const refresh = (): void => {
      const generation = ++readGeneration;
      if (fallback === null) setValue(null);
      void readDisplayAccount(generation === 1 ? 'mount' : 'refresh')
        .then((account) => {
          if (!active || generation !== readGeneration) return;
          if (!isConclusiveAccountRead(account)) {
            setValue(unread);
            return;
          }
          setValue(predicate(account));
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          if (active && generation === readGeneration) {
            setValue(unread);
          }
        });
    };

    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      active = false;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, [fallback, keepPrevious, predicate]);

  return value;
}

export function useCanopyCloudConnected(): boolean | null {
  return useCloudAccountPredicate(isConnected, false);
}

export type CanopyCloudAccountPresence = 'account' | 'none' | 'unknown';

function accountPresence(
  account: CanopyCloudAccountPublicState,
): CanopyCloudAccountPresence {
  return account.hasApiKey && !isGuestAccount(account) ? 'account' : 'none';
}

export function useCanopyCloudAccountPresence(): CanopyCloudAccountPresence | null {
  return useCloudAccountPredicate<CanopyCloudAccountPresence>(
    accountPresence,
    'unknown',
    false,
  );
}

export function cloudChatsNeedAccount(
  presence: CanopyCloudAccountPresence | null,
  listedCloudProjects: number,
): boolean {
  return (
    (presence === null || presence === 'none') && listedCloudProjects === 0
  );
}

export async function readCanopyCloudAccountPresence(): Promise<CanopyCloudAccountPresence> {
  const account = await readDisplayAccount('refresh');
  return isConclusiveAccountRead(account)
    ? accountPresence(account)
    : 'unknown';
}

export function useCanopyCloudCredentialUsable(): boolean | null {
  return useCloudAccountPredicate(hasResolvedCloudCredential, false);
}

function hasProjectIdentity(account: CanopyCloudAccountPublicState): boolean {
  return (
    isConnected(account) &&
    account.capabilities.includes(PROJECT_IDENTITY_CAPABILITY)
  );
}

export function useCanopyProjectIdentityAvailable(): boolean | null {
  return useCloudAccountPredicate(hasProjectIdentity, false);
}

export function tryItAccountKey(
  account: CanopyCloudAccountPublicState,
): string {
  return isConnected(account) && account.account
    ? `account:${account.account.id}`
    : 'guest';
}

export interface TryItAccountState {
  status: 'loading' | 'guest' | 'signed-in';
  accountId: string | null;
}

export function useTryItAccount(): TryItAccountState {
  const key = useCloudAccountPredicate<string>(tryItAccountKey, null);
  if (key === null) return { status: 'loading', accountId: null };
  return key === 'guest'
    ? { status: 'guest', accountId: 'guest' }
    : { status: 'signed-in', accountId: key };
}

function cloudAccountId(account: CanopyCloudAccountPublicState): string {
  return isConnected(account) && account.account ? account.account.id : '';
}

export function useCanopyCloudAccountId(): string | null {
  return useCloudAccountPredicate<string>(cloudAccountId, '');
}
