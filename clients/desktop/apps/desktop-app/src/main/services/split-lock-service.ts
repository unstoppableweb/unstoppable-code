import { assertWorkspaceTargetRuntimeStartAllowed } from '../lib/workspace-target-exclusion';

export interface SplitLockKeyResolver {
  key(workspaceId: string, worktreeId: string): Promise<string>;
  keySync(workspaceId: string, worktreeId: string): string;
}

let keyResolver: SplitLockKeyResolver | undefined;

export function setSplitLockKeyResolver(
  resolver: SplitLockKeyResolver,
): () => void {
  const previous = keyResolver;
  keyResolver = resolver;
  return (): void => {
    if (keyResolver === resolver) keyResolver = previous;
  };
}

export interface HeldSplitLock {
  workspaceId: string;
  worktreeId: string;
}

export type SplitLockFenceConfirmer = (held: HeldSplitLock) => Promise<void>;

let confirmFence: SplitLockFenceConfirmer | undefined;

export function setSplitLockFenceConfirmer(
  confirmer: SplitLockFenceConfirmer,
): () => void {
  const previous = confirmFence;
  confirmFence = confirmer;
  return (): void => {
    if (confirmFence === confirmer) confirmFence = previous;
  };
}

const lockedWorktrees = new Map<string, HeldSplitLock>();
const workspaceDeletionLeases = new Set<string>();
const workspaceArchiveRetentionLeases = new Set<string>();
const splitDestinationWorktreeClaims = new Set<string>();

export interface SplitLockChangeEvent {
  workspaceId: string;
  worktreeId: string;
  locked: boolean;
}

type SplitLockChangeListener = (event: SplitLockChangeEvent) => void;

const listeners = new Set<SplitLockChangeListener>();

export class SplitLockError extends Error {
  public readonly workspaceId: string;
  public readonly worktreeId: string;
  public readonly operation: string;

  constructor(
    message: string,
    context: { workspaceId: string; worktreeId: string; operation: string },
  ) {
    super(message);
    this.name = 'SplitLockError';
    this.workspaceId = context.workspaceId;
    this.worktreeId = context.worktreeId;
    this.operation = context.operation;
  }
}

export class SplitStartBlockedError extends Error {
  public readonly workspaceId: string;
  public readonly worktreeId: string;
  public readonly blocker:
    | 'active-chat'
    | 'running-pipeline'
    | 'active-git-action';

  constructor(
    message: string,
    context: {
      workspaceId: string;
      worktreeId: string;
      blocker: 'active-chat' | 'running-pipeline' | 'active-git-action';
    },
  ) {
    super(message);
    this.name = 'SplitStartBlockedError';
    this.workspaceId = context.workspaceId;
    this.worktreeId = context.worktreeId;
    this.blocker = context.blocker;
  }
}

function claimKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}:${worktreeId}`;
}

function emitChange(event: SplitLockChangeEvent): void {
  for (const listener of Array.from(listeners)) {
    listener(event);
  }
}

function heldKeyByIds(
  workspaceId: string,
  worktreeId: string,
): string | undefined {
  for (const [key, held] of lockedWorktrees)
    if (held.workspaceId === workspaceId && held.worktreeId === worktreeId)
      return key;
  return undefined;
}

function targetKey(workspaceId: string, worktreeId: string): string | null {
  if (!keyResolver) return null;
  try {
    return keyResolver.keySync(workspaceId, worktreeId);
  } catch {
    return null;
  }
}

const workflowControlHolds = new Set<{
  readonly workspaceId: string;
  readonly worktreeId: string;
}>();

export function holdSplitStartsForWorkflowControl(
  workspaceId: string,
  worktreeId: string,
  operation: string,
): () => void {
  assertNotSplitLocked(workspaceId, worktreeId, operation);
  const hold = { workspaceId, worktreeId };
  workflowControlHolds.add(hold);
  return (): void => {
    workflowControlHolds.delete(hold);
  };
}

function hasWorkflowControlHold(
  workspaceId: string,
  worktreeId: string,
  key?: string,
): boolean {
  for (const hold of workflowControlHolds) {
    if (hold.workspaceId === workspaceId && hold.worktreeId === worktreeId)
      return true;
    if (
      key !== undefined &&
      targetKey(hold.workspaceId, hold.worktreeId) === key
    )
      return true;
  }
  return false;
}

function assertSplitStartAllowed(
  workspaceId: string,
  worktreeId: string,
  key?: string,
): void {
  if (hasWorkflowControlHold(workspaceId, worktreeId, key)) {
    throw new SplitLockError(
      'A workflow in this worktree is resuming or retrying. Try again once it has started.',
      { workspaceId, worktreeId, operation: 'acquire' },
    );
  }
  try {
    assertWorkspaceTargetRuntimeStartAllowed(workspaceId, worktreeId);
  } catch (error) {
    throw new SplitLockError(
      error instanceof Error
        ? error.message
        : 'This worktree cannot start a split while it is being archived.',
      { workspaceId, worktreeId, operation: 'acquire' },
    );
  }
  if (workspaceDeletionLeases.has(workspaceId)) {
    throw new SplitLockError(
      'This project is being deleted and cannot start a split.',
      { workspaceId, worktreeId, operation: 'acquire' },
    );
  }
  if (workspaceArchiveRetentionLeases.has(workspaceId)) {
    throw new SplitLockError(
      'This project is busy with a project split or archive-retention change; try again once it finishes.',
      { workspaceId, worktreeId, operation: 'acquire' },
    );
  }
}

export interface PreparedSplitLock {
  acquire(): Promise<void>;
}

export async function prepareSplitLock(
  workspaceId: string,
  worktreeId: string,
): Promise<PreparedSplitLock> {
  assertSplitStartAllowed(workspaceId, worktreeId);
  let key: string;
  try {
    if (!keyResolver) throw new Error('No split lock key resolver.');
    key = await keyResolver.key(workspaceId, worktreeId);
  } catch {
    throw new SplitLockError(
      "Couldn't find this worktree, so a Split PR can't start.",
      { workspaceId, worktreeId, operation: 'acquire' },
    );
  }
  const take = (): HeldSplitLock => {
    assertSplitStartAllowed(workspaceId, worktreeId, key);
    if (lockedWorktrees.has(key)) {
      throw new SplitLockError(
        'A Split PR workflow is already in progress for this worktree.',
        { workspaceId, worktreeId, operation: 'acquire' },
      );
    }
    const held = { workspaceId, worktreeId };
    lockedWorktrees.set(key, held);
    emitChange({ ...held, locked: true });
    return held;
  };
  return {
    acquire: async (): Promise<void> => {
      const held = take();
      const confirm = confirmFence;
      if (!confirm) return;
      try {
        await confirm(held);
      } catch {
        if (lockedWorktrees.get(key) === held) {
          lockedWorktrees.delete(key);
          emitChange({ ...held, locked: false });
        }
        throw new SplitLockError(
          "Couldn't confirm this worktree is locked, so a Split PR can't start. Try again.",
          { workspaceId, worktreeId, operation: 'acquire' },
        );
      }
    },
  };
}

export async function acquireSplitLock(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  await (await prepareSplitLock(workspaceId, worktreeId)).acquire();
}

export function hasWorkspaceDeletionLease(workspaceId: string): boolean {
  return workspaceDeletionLeases.has(workspaceId);
}

export function acquireWorkspaceDeletionLease(workspaceId: string): () => void {
  if (
    workspaceDeletionLeases.has(workspaceId) ||
    workspaceArchiveRetentionLeases.has(workspaceId) ||
    getSplitLockedWorktrees().some(
      (lock) => lock.workspaceId === workspaceId,
    ) ||
    Array.from(splitDestinationWorktreeClaims).some((key) =>
      key.startsWith(`${workspaceId}:`),
    )
  ) {
    throw new Error(
      'Cannot delete a project while one of its worktrees is being split.',
    );
  }
  workspaceDeletionLeases.add(workspaceId);
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    workspaceDeletionLeases.delete(workspaceId);
  };
}

export function acquireSplitDestinationWorktreeClaim(
  workspaceId: string,
  worktreeId: string,
): void {
  if (workspaceDeletionLeases.has(workspaceId)) {
    throw new SplitLockError(
      'This project is busy with another split or deletion; try again once it finishes.',
      { workspaceId, worktreeId, operation: 'claim split destination' },
    );
  }
  const key = claimKey(workspaceId, worktreeId);
  if (splitDestinationWorktreeClaims.has(key)) {
    throw new SplitLockError(
      'This split destination is already claimed by an active split.',
      { workspaceId, worktreeId, operation: 'claim split destination' },
    );
  }
  splitDestinationWorktreeClaims.add(key);
}

export function releaseSplitDestinationWorktreeClaim(
  workspaceId: string,
  worktreeId: string,
): void {
  splitDestinationWorktreeClaims.delete(claimKey(workspaceId, worktreeId));
}

export function isSplitDestinationWorktreeClaimed(
  workspaceId: string,
  worktreeId: string,
): boolean {
  return splitDestinationWorktreeClaims.has(claimKey(workspaceId, worktreeId));
}

export function assertNotSplitDestinationWorktreeClaimed(
  workspaceId: string,
  worktreeId: string,
  operation: string,
): void {
  if (isSplitDestinationWorktreeClaimed(workspaceId, worktreeId)) {
    throw new SplitLockError(
      `This worktree is reserved by an active project split; ${operation} is unavailable until it finishes.`,
      { workspaceId, worktreeId, operation },
    );
  }
}

export function acquireWorkspaceArchiveRetentionLease(
  workspaceId: string,
): () => void {
  if (
    workspaceDeletionLeases.has(workspaceId) ||
    workspaceArchiveRetentionLeases.has(workspaceId) ||
    getSplitLockedWorktrees().some((lock) => lock.workspaceId === workspaceId)
  ) {
    throw new Error(
      'Cannot change deletion retention while this project is being split or deleted.',
    );
  }
  workspaceArchiveRetentionLeases.add(workspaceId);
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    workspaceArchiveRetentionLeases.delete(workspaceId);
  };
}

export function releaseSplitLock(
  workspaceId: string,
  worktreeId: string,
): void {
  if (lockedWorktrees.size === 0) return;
  let key = heldKeyByIds(workspaceId, worktreeId);
  if (key === undefined) {
    const resolved = targetKey(workspaceId, worktreeId);
    if (resolved !== null && lockedWorktrees.has(resolved)) key = resolved;
  }
  const held = key === undefined ? undefined : lockedWorktrees.get(key);
  if (key === undefined || !held) return;
  lockedWorktrees.delete(key);
  emitChange({ ...held, locked: false });
}

export function isSplitLocked(
  workspaceId: string,
  worktreeId: string,
): boolean {
  if (lockedWorktrees.size === 0) return false;
  if (heldKeyByIds(workspaceId, worktreeId) !== undefined) return true;
  const key = targetKey(workspaceId, worktreeId);
  return key === null || lockedWorktrees.has(key);
}

export function releaseIdleSplitLocks(
  hasInFlight: (workspaceId: string, worktreeId: string) => boolean,
): number {
  let released = 0;
  for (const [key, held] of Array.from(lockedWorktrees)) {
    if (hasInFlight(held.workspaceId, held.worktreeId)) {
      continue;
    }
    lockedWorktrees.delete(key);
    emitChange({ ...held, locked: false });
    released += 1;
  }
  return released;
}

export function getSplitLockedWorktrees(): Array<{
  workspaceId: string;
  worktreeId: string;
}> {
  return Array.from(lockedWorktrees.values(), (held) => ({ ...held }));
}

export function assertNotSplitLocked(
  workspaceId: string,
  worktreeId: string,
  operation: string,
): void {
  if (isSplitLocked(workspaceId, worktreeId)) {
    throw new SplitLockError(
      `This worktree is locked while a Split PR is in progress; ${operation} is unavailable until it finishes.`,
      { workspaceId, worktreeId, operation },
    );
  }
}

export function onSplitLockChange(cb: SplitLockChangeListener): () => void {
  listeners.add(cb);
  return (): void => {
    listeners.delete(cb);
  };
}
