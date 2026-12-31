import type {
  CoreWorkEntryAutoDeleteDisarmResult,
  CoreWorkEntryAutoDeleteResolveBranchParams,
  CoreWorkEntryAutoDeleteResolveBranchResult,
} from '@canopy/protocol/canopy-core';
import type { WorkEntryAutoDeleteArm } from '@canopy/protocol/work-entry-auto-delete';
import {
  disarmWorkEntryAutoDeleteArmInDaemon,
  listWorkEntryAutoDeleteArmsInDaemon,
  resolveWorkEntryAutoDeleteBranchInDaemon,
  setWorkEntryAutoDeleteArmsInDaemon,
  upsertWorkEntryAutoDeleteArmInDaemon,
} from '../daemon-work-entry-auto-delete-route';

/** Reads the workspace's persisted arms through core-daemon, their sole writer. */
export async function readArms(
  workspaceId: string,
): Promise<WorkEntryAutoDeleteArm[]> {
  return listWorkEntryAutoDeleteArmsInDaemon(workspaceId);
}

/**
 * Checks the Bot storage guard in core-daemon before evaluating or writing a
 * custom Bot's arms (CAN-7448). Throws when the Bot is unavailable or linked.
 */
export async function guardArmsFile(workspaceId: string): Promise<void> {
  await listWorkEntryAutoDeleteArmsInDaemon(workspaceId, {
    checkBotStorage: true,
  });
}

/**
 * Replaces the workspace's stored arms through core-daemon. A cancelled
 * `signal` stops the daemon write right before its atomic rename, leaving the
 * stored arms unchanged.
 */
export async function writeArms(
  workspaceId: string,
  arms: readonly WorkEntryAutoDeleteArm[],
  signal?: AbortSignal,
): Promise<void> {
  await setWorkEntryAutoDeleteArmsInDaemon(workspaceId, arms, signal);
}

/** Atomically upserts one arm in core-daemon, honoring `signal` before rename. */
export async function upsertStoredArm(
  workspaceId: string,
  targetId: string,
  arm: WorkEntryAutoDeleteArm,
  signal?: AbortSignal,
): Promise<void> {
  await upsertWorkEntryAutoDeleteArmInDaemon(
    workspaceId,
    targetId,
    arm,
    signal,
  );
}

/** Atomically removes `targetId`'s arm in core-daemon, returning what was removed. */
export async function disarmStoredArm(
  workspaceId: string,
  targetId: string,
  signal?: AbortSignal,
): Promise<CoreWorkEntryAutoDeleteDisarmResult> {
  return disarmWorkEntryAutoDeleteArmInDaemon(workspaceId, targetId, signal);
}

/** Atomically resolves or disarms a branch-confirmation arm in core-daemon. */
export async function resolveStoredArmBranch(
  request: CoreWorkEntryAutoDeleteResolveBranchParams,
  signal?: AbortSignal,
): Promise<CoreWorkEntryAutoDeleteResolveBranchResult> {
  return resolveWorkEntryAutoDeleteBranchInDaemon(request, signal);
}

let tail: Promise<unknown> = Promise.resolve();
/** All mutations and evaluations share this writer, including removal admission. */
export function withArmWriter<T>(run: () => Promise<T>): Promise<T> {
  const next = tail.then(run, run);
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
