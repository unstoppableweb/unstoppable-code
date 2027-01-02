import { WORKTREE_REMOVAL_UNCONFIRMED } from '@canopy/ui-shared/lib/worktree-discard-copy';
import {
  archiveRefusalOutcome,
  type WorktreeDiscardOffer,
} from '@canopy/app-state';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { WorktreeRecoveryDescription } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import type {
  ArchiveWorktreeResponse,
  WorktreeDiscardDescription,
} from '@canopy/desktop-shared/types';

export class WorktreeRemovalRefusedError extends Error {
  constructor(
    readonly worktreeId: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeRemovalRefusedError';
  }
}

export class WorktreeArchiveRefusalError extends Error {
  constructor(
    message: string,
    readonly discard: WorktreeDiscardDescription,
    readonly recovery?: WorktreeRecoveryDescription,
    readonly removal?: WorktreeDiscardOffer['removal'],
  ) {
    super(message);
    this.name = 'WorktreeArchiveRefusalError';
  }
}

export function throwIfArchiveRefused(
  response: ArchiveWorktreeResponse,
  removal?: WorktreeDiscardOffer['removal'],
): void {
  const outcome = archiveRefusalOutcome(response);
  if (!outcome) {
    if (response.success !== true)
      throw new Error(WORKTREE_REMOVAL_UNCONFIRMED);
    return;
  }
  if (response.refusal)
    throw new WorktreeArchiveRefusalError(
      outcome.message,
      response.refusal.discard,
      'recovery' in outcome ? outcome.recovery : undefined,
      removal,
    );
  throw new Error(outcome.message);
}

const CHECK_FAILED_MESSAGE =
  "Couldn't check this worktree's sources. Try again.";

export async function findWorktreeRemovalRefusal(
  workspaceId: string,
  worktreeIds: readonly string[],
  expectedKind?: 'single-repo' | 'multi-repo',
): Promise<WorktreeRemovalRefusedError | undefined> {
  if (worktreeIds.length === 0) return undefined;
  const result: unknown = await window.api.checkWorktreeRemovalAdmission({
    workspaceId,
    worktreeIds: [...worktreeIds],
    ...(expectedKind === undefined ? {} : { expectedKind }),
  });
  if (typeof result === 'object' && result !== null && 'status' in result) {
    if (result.status === 'admitted' || result.status === 'unchecked') {
      return undefined;
    }
    if (
      result.status === 'refused' &&
      'worktreeId' in result &&
      typeof result.worktreeId === 'string' &&
      'message' in result &&
      typeof result.message === 'string' &&
      result.message.trim() !== ''
    ) {
      return new WorktreeRemovalRefusedError(result.worktreeId, result.message);
    }
  }
  throw new Error(CHECK_FAILED_MESSAGE);
}

export async function isFinishedByProjectDeletion(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  try {
    const { status, refusal } = await window.api.describeWorktreeDiscard({
      projectId: workspaceId,
      worktreeId,
    });
    return status === 'refused' && refusal?.retry === 'delete-project';
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

export async function assertWorktreeRemovalAdmitted(
  workspaceId: string,
  worktreeId: string,
  expectedKind: 'single-repo' | 'multi-repo',
): Promise<void> {
  const refusal = await findWorktreeRemovalRefusal(
    workspaceId,
    [worktreeId],
    expectedKind,
  );
  if (refusal) throw refusal;
}
