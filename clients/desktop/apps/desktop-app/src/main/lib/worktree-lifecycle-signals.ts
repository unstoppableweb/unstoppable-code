export type WorktreeLifecycleChange =
  | 'projects-loaded'
  | 'projects-saved'
  | 'worktree-list-membership'
  | 'worktree-removal-settled'
  | 'workspace-deleted';

type Listener = (change: WorktreeLifecycleChange) => void;

export interface WorktreeMembershipRow {
  id: string;
  setupPhase?: string;
}

const listeners = new Set<Listener>();
let listChangeSequence = 0;

export function worktreeLifecycleSequence(): number {
  return listChangeSequence;
}

export function subscribeWorktreeLifecycleChanges(
  listener: Listener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function publishWorktreeLifecycleChange(
  change: WorktreeLifecycleChange,
): void {
  if (change !== 'projects-loaded') listChangeSequence += 1;
  listeners.forEach((listener): void => {
    try {
      listener(change);
    } catch {}
  });
}

function membershipKeys(rows: readonly WorktreeMembershipRow[]): Set<string> {
  return new Set(
    rows.map(
      (row) =>
        `${row.id}:${row.setupPhase === 'git-pending' ? 'pending' : 'ready'}`,
    ),
  );
}

export function publishWorktreeListWrite(
  previous: readonly WorktreeMembershipRow[],
  next: readonly WorktreeMembershipRow[],
): void {
  listChangeSequence += 1;
  const before = membershipKeys(previous);
  const after = membershipKeys(next);
  if (
    before.size === after.size &&
    Array.from(after).every((key) => before.has(key))
  )
    return;
  publishWorktreeLifecycleChange('worktree-list-membership');
}
