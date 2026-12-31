import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { WorkerGitScopeError } from '@canopy/core-runtime/node/git';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { getWorktreeTopLevel } from './git';

export const MEMBER_CHECKOUT_UNAVAILABLE_MESSAGE =
  "This repository's checkout is missing from the worktree.";

export async function isInsideAnotherCheckout(
  checkout: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const topLevel = await getWorktreeTopLevel(checkout, {
    ...(signal && { signal }),
  }).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  if (topLevel === null || topLevel === '') return false;
  const real = await realpath(checkout).catch(() => resolve(checkout));
  const realTop = await realpath(topLevel).catch(() => resolve(topLevel));
  return real !== realTop;
}

export async function assertMemberCheckoutIdentity(
  checkout: string,
  repoId: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) return;
  if (await isInsideAnotherCheckout(checkout, signal))
    throw new WorkerGitScopeError(
      'unsupported',
      MEMBER_CHECKOUT_UNAVAILABLE_MESSAGE,
    );
}
