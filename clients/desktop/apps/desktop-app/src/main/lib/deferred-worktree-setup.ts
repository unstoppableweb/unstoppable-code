import type { WorktreeData } from '@canopy/desktop-shared/types';
import { subscribeWorktreeLifecycleChanges } from './worktree-lifecycle-signals';

export const DEFERRED_WORKTREE_SETUP_RECHECK_MS = 2_000;

export interface DeferredWorktreeSetupTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

export interface DeferredWorktreeSetupRead {
  readonly authority: 'ok' | 'absent' | 'partial' | 'unreadable';
  readonly worktrees: readonly WorktreeData[];
}

export type DeferredWorktreeSetupSettlement =
  | { readonly state: 'ready'; readonly row: WorktreeData }
  | { readonly state: 'failed'; readonly row: WorktreeData }
  | { readonly state: 'cancelled' }
  | { readonly state: 'stopped' };

export interface DeferredWorktreeSetupFollowOptions {
  readonly target: DeferredWorktreeSetupTarget;
  readonly read: () => Promise<DeferredWorktreeSetupRead>;
  readonly signal: AbortSignal;
  readonly recheckMs?: number;
  readonly onSettled: (
    settlement: DeferredWorktreeSetupSettlement,
  ) => void | Promise<void>;
}

export const ASK_AGAIN_MIN_MS = 2_000;
export const ASK_AGAIN_MAX_MS = 30_000;

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

export function deferredWorktreeSetupSettlement(
  target: DeferredWorktreeSetupTarget,
  read: DeferredWorktreeSetupRead,
): DeferredWorktreeSetupSettlement | null {
  if (read.authority !== 'ok' && read.authority !== 'absent') return null;
  const row = read.worktrees.find(
    (entry) =>
      entry.uuid === target.worktreeId && entry.createdAt === target.createdAt,
  );
  if (!row) return { state: 'cancelled' };
  if (row.creation?.state === 'recovery-required')
    return { state: 'failed', row };
  return row.setupPhase === 'git-pending' ? null : { state: 'ready', row };
}

function nextRecheck(
  signal: AbortSignal,
  recheckMs: number,
): { readonly due: Promise<void>; readonly cancel: () => void } {
  let finish: () => void = () => undefined;
  const due = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const timer = setTimeout(finish, recheckMs);
  timer.unref?.();
  const unsubscribe = subscribeWorktreeLifecycleChanges(finish);
  signal.addEventListener('abort', finish, { once: true });
  const cancel = (): void => {
    clearTimeout(timer);
    unsubscribe();
    signal.removeEventListener('abort', finish);
  };
  void due.then(cancel);
  return { due, cancel };
}

export async function followDeferredWorktreeSetup(
  options: DeferredWorktreeSetupFollowOptions,
): Promise<void> {
  const { target, signal } = options;
  const recheckMs = options.recheckMs ?? DEFERRED_WORKTREE_SETUP_RECHECK_MS;
  while (!signal.aborted) {
    const recheck = nextRecheck(signal, recheckMs);
    const settlement = await options.read().then(
      (read) => deferredWorktreeSetupSettlement(target, read),
      () => null,
    );
    if (settlement !== null && !signal.aborted) {
      recheck.cancel();
      await options.onSettled(settlement);
      return;
    }
    await recheck.due;
  }
  await options.onSettled({ state: 'stopped' });
}
