import type { CanopyCloudAccountPublicState } from '../types';
import { isGuestAccount } from './guest-account';

export function isConclusiveAccountRead(
  account: Pick<CanopyCloudAccountPublicState, 'read'>,
): boolean {
  return account.read == null || account.read === 'ok';
}

export function canopyCloudAccountIdentity(
  account: Pick<
    CanopyCloudAccountPublicState,
    'hasApiKey' | 'account' | 'serverApiKeyId' | 'authMode' | 'credentialSource'
  >,
): string | null {
  return account.hasApiKey
    ? JSON.stringify([
        account.account?.id ?? account.serverApiKeyId ?? account.authMode,
        isGuestAccount(account),
      ])
    : null;
}
