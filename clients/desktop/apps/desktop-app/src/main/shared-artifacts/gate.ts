import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';
import {
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { signedInAccountId } from '../ipc/cloud-chats';
import { sharedArtifactFailure } from './hosted-client';

/**
 * Shared artifacts on desktop (CAN-8018): the `canopy-shared-artifacts` flag
 * (bundled configuration in packaged builds, `false` in local-only builds)
 * and a signed-in cloud account. The cloud capability list has no artifact
 * entry, so the flag is the only rollout gate.
 */
export function sharedArtifactsFlagEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopySharedArtifacts.key,
  );
}

/** Whether a shared artifact call may run now. */
export async function sharedArtifactsEnabled(): Promise<boolean> {
  if (!sharedArtifactsFlagEnabled()) return false;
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
 * `capability_unavailable` when the flag is off or nobody is signed in.
 */
export async function requireSharedArtifactAccount(): Promise<SharedArtifactAccount> {
  if (!sharedArtifactsFlagEnabled())
    throw sharedArtifactFailure('capability_unavailable');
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
