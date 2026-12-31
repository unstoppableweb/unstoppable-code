import { createHash } from 'node:crypto';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import type { CanopyCloudCredentialContext } from './client';
import { getCanopyCloudBaseUrl } from './config';

export interface PersonCredential {
  readonly context: CanopyCloudCredentialContext;
  readonly account: string;
}

export async function readPersonCredential(): Promise<PersonCredential | null> {
  const entry = await loadCanopyCloudAccount();
  if (entry === null || isGuestAccount(entry)) return null;
  const apiKey = entry.apiKey.trim();
  if (apiKey.length === 0) return null;
  let baseUrl: string;
  try {
    baseUrl = getCanopyCloudBaseUrl();
  } catch {
    return null;
  }
  const accountId = entry.account?.id.trim() ?? '';
  return {
    context: { baseUrl, apiKey: entry.apiKey },
    account: `${baseUrl}\u0000${
      accountId === ''
        ? `key:${createHash('sha256').update(apiKey).digest('hex')}`
        : `account:${accountId}`
    }`,
  };
}
