import {
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { signedInAccountId } from '../ipc/cloud-chats';
import { sharedArtifactFailure } from './hosted-client';

/**
 * Shared artifacts on desktop (CAN-8018) need a signed-in cloud account. A
 * local-only build never has one, so the feature stays off there.
 */
export async function sharedArtifactsEnabled(): Promise<boolean> {
  try {
    return (await signedInAccountId()) !== null;
  } catch {
    return false;
  }
}

/** The account and key one action runs under, captured at its start. */
export interface SharedArtifactAccount {
  readonly accountId: string;
  readonly credentials: CanopyCloudCredentialContext;
}

/**
 * The gate plus the account an action runs under. Rejects with
 * `capability_unavailable` when nobody is signed in.
 */
export async function requireSharedArtifactAccount(): Promise<SharedArtifactAccount> {
  let accountId: string | null;
  let credentials: CanopyCloudCredentialContext;
  try {
    [accountId, credentials] = await Promise.all([
      signedInAccountId(),
      resolveCanopyCloudCredentialContext(),
    ]);
  } catch {
    throw sharedArtifactFailure('capability_unavailable');
  }
  if (accountId === null) throw sharedArtifactFailure('capability_unavailable');
  // The two reads raced an account switch: refuse rather than pair one
  // account's id with another's key.
  if (
    credentials.account?.id !== undefined &&
    credentials.account.id !== accountId
  )
    throw sharedArtifactFailure('unauthenticated');
  return { accountId, credentials };
}

/** True while `account` is still the signed-in account. */
export async function isCurrentSharedArtifactAccount(
  account: SharedArtifactAccount,
): Promise<boolean> {
  try {
    return (await signedInAccountId()) === account.accountId;
  } catch {
    return false;
  }
}
