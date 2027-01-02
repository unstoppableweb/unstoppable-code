import type {
  CoreWorkEntryAutoDeleteDisarmResult,
  CoreWorkEntryAutoDeleteResolveBranchParams,
  CoreWorkEntryAutoDeleteResolveBranchResult,
} from '@canopy/protocol/canopy-core';
import type { WorkEntryAutoDeleteArm } from '@canopy/protocol/work-entry-auto-delete';
import {
  disarmWorkEntryAutoDeleteArmInDaemon,
  listWorkEntryAutoDeleteArmsInDaemon,
  replaceExpectedArmInDaemon,
  resolveWorkEntryAutoDeleteBranchInDaemon,
  upsertWorkEntryAutoDeleteArmInDaemon,
} from '../daemon-work-entry-auto-delete-route';

export async function readArms(
  workspaceId: string,
): Promise<WorkEntryAutoDeleteArm[]> {
  return listWorkEntryAutoDeleteArmsInDaemon(workspaceId);
}

export async function guardArmsFile(workspaceId: string): Promise<void> {
  await listWorkEntryAutoDeleteArmsInDaemon(workspaceId, {
    checkBotStorage: true,
  });
}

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

export async function disarmStoredArm(
  workspaceId: string,
  targetId: string,
  signal?: AbortSignal,
): Promise<CoreWorkEntryAutoDeleteDisarmResult> {
  return disarmWorkEntryAutoDeleteArmInDaemon(workspaceId, targetId, signal);
}

export const replaceEvaluatedArm = replaceExpectedArmInDaemon;

export async function resolveStoredArmBranch(
  request: CoreWorkEntryAutoDeleteResolveBranchParams,
): Promise<CoreWorkEntryAutoDeleteResolveBranchResult> {
  return resolveWorkEntryAutoDeleteBranchInDaemon(request);
}

let tail: Promise<unknown> = Promise.resolve();
export function withArmWriter<T>(run: () => Promise<T>): Promise<T> {
  const next = tail.then(run, run);
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
