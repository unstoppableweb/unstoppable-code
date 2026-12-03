import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { WorkerGitScopeError } from '@canopy/core-runtime/node/git';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { getWorktreeTopLevel } from './git';

/** What a member-scoped Git write says when its checkout is refused. */
export const MEMBER_CHECKOUT_UNAVAILABLE_MESSAGE =
  "This repository's checkout is missing from the worktree.";

/**
 * Whether Git's top level for a member's `checkout` is some other folder: a
 * member folder that lost its Git metadata, where Git would find the
 * enclosing workspace checkout.
 */
export async function isInsideAnotherCheckout(
  checkout: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Probe failure falls through: the guard refuses only a proven wrong
  // checkout, never what develop completes. A missing folder fails in Git.
  // A cancelled request stops instead.
  const topLevel = await getWorktreeTopLevel(checkout, {
    ...(signal && { signal }),
  }).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  if (topLevel === null || topLevel === '') return false;
  // Paths only: any Git root passes, including another repository's (a
  // symlink to its root, say). Checking repository identity is CAN-8525.
  const real = await realpath(checkout).catch(() => resolve(checkout));
  const realTop = await realpath(topLevel).catch(() => resolve(topLevel));
  return real !== realTop;
}

/**
 * Refuses a member-scoped Git write whose `checkout` Git resolves to another
 * checkout, before any Git runs there. Every worker Git write resolves its
 * checkout through `resolveWriteCheckout` (`worker-git-adapter.ts`), which
 * calls this, as does the in-process branch-list host for a list redirected
 * to another member's folder.
 */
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
