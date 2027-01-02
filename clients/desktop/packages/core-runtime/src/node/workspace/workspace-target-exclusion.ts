import { notifyScriptActionsTargetClosed } from './script-actions-lifecycle';
import { AsyncLocalStorage } from 'node:async_hooks';
import { classifyError } from '@canopy/protocol/app-errors/classification';

const teardownContext = new AsyncLocalStorage<string>();
const activeTeardowns = new Set<string>();

const autoArchiveLeases = new Set<string>();
const runtimeStartReservations = new Map<string, number>();
const runtimeStartDrainWaiters = new Map<string, Set<() => void>>();
const archiveDrains = new Map<string, number>();
const pendingRemovals = new Map<string, number>();
const removalListeners = new Set<
  (projectId: string, worktreeId: string) => void
>();

export function subscribeWorkspaceTargetRemoval(
  listener: (projectId: string, worktreeId: string) => void,
): () => void {
  removalListeners.add(listener);
  return () => {
    removalListeners.delete(listener);
  };
}

const removalSettledWaiters = new Map<string, Set<() => void>>();
const preparationTokens = new Map<string, { valid: boolean }>();
const preparationContext = new AsyncLocalStorage<{
  key: string;
  token: { valid: boolean };
}>();

export class WorkspaceTargetHoldError extends Error {}

export class WorkspaceTargetAutoArchiveExcludedError extends Error {
  constructor(
    message = 'Workspace target activity changed before Auto Delete',
  ) {
    super(message);
    this.name = 'WorkspaceTargetAutoArchiveExcludedError';
  }
}

function key(projectId: string, worktreeId: string): string {
  return `${projectId}\0${worktreeId}`;
}

export type WorkspaceTargetHold = 'archive' | 'autoDelete' | 'dataCleanup';

export type WorkspaceTargetHoldConfirmer = (
  projectId: string,
  worktreeId: string,
  hold: WorkspaceTargetHold,
) => Promise<() => void>;

let holdConfirmer: WorkspaceTargetHoldConfirmer | undefined;

export function setWorkspaceTargetHoldConfirmer(
  confirmer: WorkspaceTargetHoldConfirmer,
): () => void {
  const previous = holdConfirmer;
  holdConfirmer = confirmer;
  return (): void => {
    if (holdConfirmer === confirmer) holdConfirmer = previous;
  };
}

async function confirmWorkspaceTargetHold(
  projectId: string,
  worktreeId: string,
  hold: WorkspaceTargetHold,
): Promise<(() => void) | undefined> {
  const confirm = holdConfirmer;
  if (!confirm) return undefined;
  try {
    return await confirm(projectId, worktreeId, hold);
  } catch (cause) {
    const error = Object.assign(
      new WorkspaceTargetHoldError(
        "Couldn't archive or delete this worktree because file changes couldn't be paused. Try again.",
      ),
      { cause },
    );
    if (hold !== 'autoDelete') throw error;
    throw Object.assign(new WorkspaceTargetAutoArchiveExcludedError(), {
      cause: error,
    });
  }
}

const RUNTIME_START_DRAIN_TIMEOUT_MS = 30_000;

async function waitForWorkspaceTargetRuntimeStarts(
  targetKey: string,
): Promise<void> {
  if ((runtimeStartReservations.get(targetKey) ?? 0) === 0) return;
  let finishWait: () => void = () => undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      finishWait = resolve;
      let waiters = runtimeStartDrainWaiters.get(targetKey);
      if (!waiters) {
        waiters = new Set();
        runtimeStartDrainWaiters.set(targetKey, waiters);
      }
      waiters.add(finishWait);
      timeout = setTimeout(() => {
        reject(
          new Error(
            'This worktree still has a runtime start in progress. Retry archiving after it finishes.',
          ),
        );
      }, RUNTIME_START_DRAIN_TIMEOUT_MS);
    });
  } finally {
    if (timeout) clearTimeout(timeout);
    const waiters = runtimeStartDrainWaiters.get(targetKey);
    waiters?.delete(finishWait);
    if (waiters?.size === 0) runtimeStartDrainWaiters.delete(targetKey);
  }
}

export function assertWorkspaceTargetRuntimeStartAllowed(
  projectId: string,
  worktreeId: string,
): void {
  const targetKey = key(projectId, worktreeId);
  const preparation = preparationContext.getStore();
  if (preparation?.key === targetKey && !preparation.token.valid) {
    throw new Error('This worktree setup was cancelled by archiving.');
  }
  if (archiveDrains.has(targetKey) && !isOwnedTeardown(targetKey)) {
    throw new Error(
      'This worktree is being archived. Retry after archiving finishes.',
    );
  }
  if (autoArchiveLeases.has(targetKey) && !isOwnedTeardown(targetKey)) {
    throw new Error(
      'This workspace target is being automatically deleted. Retry after deletion finishes.',
    );
  }
}

export function reserveWorkspaceTargetRuntimeStarts(
  targets: ReadonlyArray<{ projectId: string; worktreeId: string }>,
): () => void {
  const targetKeys = Array.from(
    new Set(targets.map((target) => key(target.projectId, target.worktreeId))),
  );
  for (const targetKey of targetKeys) {
    if (archiveDrains.has(targetKey) && !isOwnedTeardown(targetKey)) {
      throw classifyError(
        new Error(
          'This worktree is being archived. Retry after archiving finishes.',
        ),
        'external.state_changed',
      );
    }
    if (autoArchiveLeases.has(targetKey) && !isOwnedTeardown(targetKey)) {
      throw classifyError(
        new Error(
          'This workspace target is being automatically deleted. Retry after deletion finishes.',
        ),
        'external.state_changed',
      );
    }
  }
  for (const targetKey of targetKeys) {
    runtimeStartReservations.set(
      targetKey,
      (runtimeStartReservations.get(targetKey) ?? 0) + 1,
    );
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    for (const targetKey of targetKeys) {
      const remaining = (runtimeStartReservations.get(targetKey) ?? 1) - 1;
      if (remaining === 0) {
        runtimeStartReservations.delete(targetKey);
        const waiters = runtimeStartDrainWaiters.get(targetKey);
        runtimeStartDrainWaiters.delete(targetKey);
        waiters?.forEach((finishWait) => finishWait());
      } else runtimeStartReservations.set(targetKey, remaining);
    }
  };
}

export function isWorkspaceTargetRuntimeStartReserved(
  projectId: string,
  worktreeId: string,
): boolean {
  return (runtimeStartReservations.get(key(projectId, worktreeId)) ?? 0) > 0;
}

export function reserveWorkspaceTargetRuntimeStart(
  projectId: string,
  worktreeId: string,
): () => void {
  return reserveWorkspaceTargetRuntimeStarts([{ projectId, worktreeId }]);
}

export async function withWorkspaceTargetRuntimeStartReservation<T>(
  projectId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const release = reserveWorkspaceTargetRuntimeStart(projectId, worktreeId);
  try {
    return await operation();
  } finally {
    release();
  }
}

export function cancelWorkspaceTargetRuntimePreparation(
  projectId: string,
  worktreeId: string,
): void {
  notifyScriptActionsTargetClosed({ projectId, worktreeId });
  const targetKey = key(projectId, worktreeId);
  const token = preparationTokens.get(targetKey);
  if (token) token.valid = false;
  preparationTokens.delete(targetKey);
}

export async function withWorkspaceTargetArchiveDrain<T>(
  projectId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const targetKey = key(projectId, worktreeId);
  cancelWorkspaceTargetRuntimePreparation(projectId, worktreeId);
  archiveDrains.set(targetKey, (archiveDrains.get(targetKey) ?? 0) + 1);
  let releaseHold: (() => void) | undefined;
  try {
    await waitForWorkspaceTargetRuntimeStarts(targetKey);
    releaseHold = await confirmWorkspaceTargetHold(
      projectId,
      worktreeId,
      'archive',
    );
    return await operation();
  } finally {
    releaseHold?.();
    const remaining = (archiveDrains.get(targetKey) ?? 1) - 1;
    if (remaining === 0) archiveDrains.delete(targetKey);
    else archiveDrains.set(targetKey, remaining);
  }
}

export function markWorkspaceTargetRemovalPending(
  projectId: string,
  worktreeId: string,
): () => void {
  const targetKey = key(projectId, worktreeId);
  pendingRemovals.set(targetKey, (pendingRemovals.get(targetKey) ?? 0) + 1);
  for (const listener of removalListeners) {
    try {
      listener(projectId, worktreeId);
    } catch {}
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const remaining = (pendingRemovals.get(targetKey) ?? 1) - 1;
    if (remaining > 0) {
      pendingRemovals.set(targetKey, remaining);
      return;
    }
    pendingRemovals.delete(targetKey);
    const waiters = removalSettledWaiters.get(targetKey);
    removalSettledWaiters.delete(targetKey);
    waiters?.forEach((finishWait) => finishWait());
  };
}

export async function whenWorkspaceTargetRemovalSettled(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const targetKey = key(projectId, worktreeId);
  while (pendingRemovals.has(targetKey)) {
    await new Promise<void>((resolve) => {
      let waiters = removalSettledWaiters.get(targetKey);
      if (!waiters) {
        waiters = new Set();
        removalSettledWaiters.set(targetKey, waiters);
      }
      waiters.add(resolve);
    });
  }
}

export function isWorkspaceTargetRemovalPending(
  projectId: string,
  worktreeId: string,
): boolean {
  return pendingRemovals.has(key(projectId, worktreeId));
}

export async function withWorkspaceTargetRuntimePreparation<T>(
  projectId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  assertWorkspaceTargetRuntimeStartAllowed(projectId, worktreeId);
  const targetKey = key(projectId, worktreeId);
  let token = preparationTokens.get(targetKey);
  if (!token) {
    token = { valid: true };
    preparationTokens.set(targetKey, token);
  }
  return preparationContext.run({ key: targetKey, token }, operation);
}

export async function withWorkspaceTargetAutoArchiveLease<T>(
  projectId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const targetKey = key(projectId, worktreeId);
  if (
    autoArchiveLeases.has(targetKey) ||
    (runtimeStartReservations.get(targetKey) ?? 0) > 0
  ) {
    throw new WorkspaceTargetAutoArchiveExcludedError();
  }
  autoArchiveLeases.add(targetKey);
  let releaseHold: (() => void) | undefined;
  try {
    releaseHold = await confirmWorkspaceTargetHold(
      projectId,
      worktreeId,
      'autoDelete',
    );
    return await operation();
  } finally {
    releaseHold?.();
    autoArchiveLeases.delete(targetKey);
  }
}

function isOwnedTeardown(targetKey: string): boolean {
  return (
    activeTeardowns.has(targetKey) && teardownContext.getStore() === targetKey
  );
}

export async function withWorkspaceTargetAutoArchiveTeardown<T>(
  projectId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const targetKey = key(projectId, worktreeId);
  if (!autoArchiveLeases.has(targetKey) || activeTeardowns.has(targetKey)) {
    throw new Error(
      'Auto Delete teardown requires its exclusive deletion lease',
    );
  }
  activeTeardowns.add(targetKey);
  try {
    return await teardownContext.run(targetKey, operation);
  } finally {
    activeTeardowns.delete(targetKey);
  }
}

export function isWorkspaceTargetAutoArchiveTeardown(
  targetKey: string,
): boolean {
  return activeTeardowns.has(targetKey);
}

export function resetWorkspaceTargetExclusionsForTests(): void {
  activeTeardowns.clear();
  autoArchiveLeases.clear();
  runtimeStartReservations.clear();
  runtimeStartDrainWaiters.forEach((waiters) =>
    waiters.forEach((finishWait) => finishWait()),
  );
  runtimeStartDrainWaiters.clear();
  archiveDrains.clear();
  pendingRemovals.clear();
  removalSettledWaiters.forEach((waiters) =>
    waiters.forEach((finishWait) => finishWait()),
  );
  removalSettledWaiters.clear();
  preparationTokens.clear();
}

export async function confirmWorktreeDataHold(
  projectId: string,
  worktreeId: string,
): Promise<() => void> {
  const confirm = holdConfirmer;
  if (!confirm) return (): void => undefined;
  return await confirm(projectId, worktreeId, 'dataCleanup');
}
