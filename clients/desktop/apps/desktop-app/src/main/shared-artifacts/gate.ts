import {
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { signedInAccountId } from '../ipc/cloud-chats';
import { sharedArtifactFailure } from './hosted-client';

export async function sharedArtifactsEnabled(): Promise<boolean> {
  try {
    return (await signedInAccountId()) !== null;
  } catch {
    return false;
  }
}

export interface SharedArtifactAccount {
  readonly accountId: string;
  readonly credentials: CanopyCloudCredentialContext;
}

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
  if (
    credentials.account?.id !== undefined &&
    credentials.account.id !== accountId
  )
    throw sharedArtifactFailure('unauthenticated');
  return { accountId, credentials };
}

export async function forSharedArtifactAccount<Result>(
  accountId: string,
  read: (account: SharedArtifactAccount) => Result,
): Promise<Result | null> {
  const account = await requireSharedArtifactAccount();
  return account.accountId === accountId ? read(account) : null;
}

export async function isCurrentSharedArtifactAccount(
  account: SharedArtifactAccount,
): Promise<boolean> {
  try {
    return (await signedInAccountId()) === account.accountId;
  } catch {
    return false;
  }
}
