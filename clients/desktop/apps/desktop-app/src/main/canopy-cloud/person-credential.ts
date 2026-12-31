import { createHash } from 'node:crypto';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import type { CanopyCloudCredentialContext } from './client';
import { getCanopyCloudBaseUrl } from './config';

/** A signed-in person's credential and the account it speaks for. */
export interface PersonCredential {
  readonly context: CanopyCloudCredentialContext;
  /**
   * The cloud origin and account id, or a digest of the key when the
   * account is not known yet.
   */
  readonly account: string;
}

/**
 * A person's credential, never a guest's (Sergii, 2026-12-07), and its
 * account; null when signed out or signed in as a guest. Both come from one
 * read of the saved account, so a Team or Organization read is checked
 * against the account whose credential made it (CAN-9527 Rule I). The same
 * identity as S3's `credentialIdentity` over a `CanopyCloudCredentialContext`
 * (CAN-9525), which replaces this read when S3 lands here.
 */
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
