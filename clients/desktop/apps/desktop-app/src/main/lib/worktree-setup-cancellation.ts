export interface WorktreeSetupCancellationRef {
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
}

const cancellationTokens = new Map<string, Set<string>>();
const deleteBranchChoices = new Map<string, boolean>();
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
  if (request?.deleteBranch === undefined) {
    deleteBranchChoices.delete(getChoiceKey(ref));
  } else {
    deleteBranchChoices.set(getChoiceKey(ref), request.deleteBranch);
  }
}

export function abandonWorktreeSetupCancellation(
  ref: WorktreeSetupCancellationRef,
): void {
  const key = getChoiceKey(ref);
  if (outcomes.get(key) === 'pending') {
    deleteBranchChoices.delete(key);
    if (deferredDeletes.delete(key)) outcomes.delete(key);
    else outcomes.set(key, 'abandoned');
  }
  consumeWorktreeSetupCancellation(ref);
}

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

export async function afterWorktreeSetupCancellationCommits(
  ref: WorktreeSetupCancellationRef,
  deletes: () => Promise<unknown>,
): Promise<void> {
  const key = getChoiceKey(ref);
  const outcome = outcomes.get(key);
  if (outcome === 'pending') {
    deferredDeletes.set(key, [...(deferredDeletes.get(key) ?? []), deletes]);
    return;
  }
  if (outcome === 'abandoned') {
    outcomes.delete(key);
    return;
  }
  await deletes();
}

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
