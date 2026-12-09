export interface WorktreeSetupCancellationRef {
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
}

const cancellationTokens = new Map<string, Set<string>>();
/**
 * The cancelling request's own branch choice, by setup. It outlives the
 * token: an archive consumes the token once its row is removed, before the
 * cancelled setup cleans up and takes the choice.
 */
const deleteBranchChoices = new Map<string, boolean>();
/**
 * A cancelling request that has not committed yet, by setup: its cancelled
 * setup defers branch deletes until the row removal commits, and drops them
 * if the request is abandoned. Committing removes the entry.
 */
const outcomes = new Map<string, 'pending' | 'abandoned'>();
const deferredDeletes = new Map<string, Array<() => Promise<unknown>>>();

function getCancellationKey(ref: WorktreeSetupCancellationRef): string {
  return `${ref.workspaceId}\0${ref.worktreeId}`;
}

function getChoiceKey(ref: WorktreeSetupCancellationRef): string {
  return `${getCancellationKey(ref)}\0${ref.createdAt}`;
}

export function markWorktreeSetupCancellation(
  ref: WorktreeSetupCancellationRef,
  request?: { deleteBranch?: boolean },
): void {
  const key = getCancellationKey(ref);
  const tokens = cancellationTokens.get(key) ?? new Set<string>();
  tokens.add(ref.createdAt);
  cancellationTokens.set(key, tokens);
  outcomes.set(getChoiceKey(ref), 'pending');
  // The latest cancelling request decides, including when it makes no choice.
  if (request?.deleteBranch === undefined) {
    deleteBranchChoices.delete(getChoiceKey(ref));
  } else {
    deleteBranchChoices.set(getChoiceKey(ref), request.deleteBranch);
  }
}

/**
 * A cancelling request that failed before it committed: its token, its
 * branch choice and any deletes its cancelled setup deferred all go. Once
 * the request has committed this only consumes the token.
 */
export function abandonWorktreeSetupCancellation(
  ref: WorktreeSetupCancellationRef,
): void {
  const key = getChoiceKey(ref);
  if (outcomes.get(key) === 'pending') {
    deleteBranchChoices.delete(key);
    // A setup that already deferred its deletes has cleaned up. shortcut:
    // they are dropped for good, so a later archive of the same setup that
    // asks to delete deletes nothing (its branches are kept); hand them to
    // the next attempt if that matters.
    if (deferredDeletes.delete(key)) outcomes.delete(key);
    else outcomes.set(key, 'abandoned');
  }
  consumeWorktreeSetupCancellation(ref);
}

/**
 * The cancelling request has committed (its row removal applied): consumes
 * the token and returns the deletes its cancelled setup deferred, to run now.
 */
export function commitWorktreeSetupCancellation(
  ref: WorktreeSetupCancellationRef,
): Array<() => Promise<unknown>> {
  consumeWorktreeSetupCancellation(ref);
  const key = getChoiceKey(ref);
  outcomes.delete(key);
  const deletes = deferredDeletes.get(key) ?? [];
  deferredDeletes.delete(key);
  return deletes;
}

/**
 * Runs a cancelled setup's branch deletes once its cancelling request has
 * committed: now if it has (or no request cancelled it), later if it is
 * pending, never if it was abandoned.
 */
export async function afterWorktreeSetupCancellationCommits(
  ref: WorktreeSetupCancellationRef,
  deletes: () => Promise<unknown>,
): Promise<void> {
  const key = getChoiceKey(ref);
  const outcome = outcomes.get(key);
  if (outcome === 'pending') {
    // shortcut: the deferred deletes live in memory, so a quit between the
    // commit and the deletes keeps the branches (the safe direction); persist
    // them with the archive's journal if that matters.
    deferredDeletes.set(key, [...(deferredDeletes.get(key) ?? []), deletes]);
    return;
  }
  if (outcome === 'abandoned') {
    outcomes.delete(key);
    return;
  }
  await deletes();
}

/** Takes the branch choice of the request that cancelled this setup, if any. */
export function takeWorktreeSetupCancellationDeleteBranch(
  ref: WorktreeSetupCancellationRef,
): boolean | undefined {
  const key = getChoiceKey(ref);
  const choice = deleteBranchChoices.get(key);
  deleteBranchChoices.delete(key);
  return choice;
}

export function isWorktreeSetupCancellationRequested(
  ref: WorktreeSetupCancellationRef,
): boolean {
  return (
    cancellationTokens.get(getCancellationKey(ref))?.has(ref.createdAt) === true
  );
}

export function consumeWorktreeSetupCancellation(
  ref: WorktreeSetupCancellationRef,
): void {
  const key = getCancellationKey(ref);
  const tokens = cancellationTokens.get(key);
  if (!tokens) {
    return;
  }

  tokens.delete(ref.createdAt);
  if (tokens.size === 0) {
    cancellationTokens.delete(key);
  }
}
