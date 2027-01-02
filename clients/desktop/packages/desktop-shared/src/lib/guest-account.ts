import type {
  CanopyCloudAuthMode,
  CanopyCloudCredentialSource,
} from '../types';

export function isGuestAccount(
  account:
    | {
        authMode?: CanopyCloudAuthMode | null;
        credentialSource?: CanopyCloudCredentialSource | null;
      }
    | null
    | undefined,
): boolean {
  return account?.credentialSource === 'guest' || account?.authMode === 'guest';
}

export function cloudAccountIdentityKey(
  account:
    | {
        authMode?: CanopyCloudAuthMode | null;
        credentialSource?: CanopyCloudCredentialSource | null;
        serverApiKeyId?: string;
        account?: { id: string };
      }
    | null
    | undefined,
): string | null {
  if (!account) return null;
  const id = account.account?.id ?? account.serverApiKeyId;
  if (!id) return null;
  return `${isGuestAccount(account) ? 'guest' : 'account'}:${id}`;
}

export function signedOutBecameGuest(
  previous: string | null | undefined,
  next: string | null | undefined,
): boolean {
  return previous === 'signed-out' && next?.startsWith('guest:') === true;
}

export function messageOwnerOf(
  account: Parameters<typeof cloudAccountIdentityKey>[0],
  signedIn: boolean,
): string | undefined {
  return (
    cloudAccountIdentityKey(account) ?? (signedIn ? undefined : 'signed-out')
  );
}
