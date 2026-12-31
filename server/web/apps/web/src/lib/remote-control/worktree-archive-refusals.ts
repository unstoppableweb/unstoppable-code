import {
  archiveRefusalOutcome,
  offerLifecycleJournalQuarantine,
  offerWorktreeDiscard,
} from '@canopy/app-state';
import { worktreeRemovalOutcome } from '@canopy/protocol/remote-control/shell/worktree-discard-schemas';
import {
  worktreeDiscardBatchPointer,
  worktreeRecoveryBatchPointer,
  WORKTREE_REMOVAL_UNCONFIRMED,
} from '@canopy/ui-shared/lib/worktree-discard-copy';

export function remoteControlWorktreeBatchRemovalError(
  result: unknown,
  recoverySupported: boolean,
): Error | null {
  const settled = worktreeRemovalOutcome(result);
  if (recoverySupported) {
    if (settled.status === 'completed') return null;
    if (settled.status !== 'refused')
      return new Error(WORKTREE_REMOVAL_UNCONFIRMED);
  }
  const outcome = archiveRefusalOutcome(result, recoverySupported);
  if (!outcome) return null;
  if (outcome.kind === 'journal-review')
    return Object.assign(new Error(outcome.message), {
      recovery: outcome.recovery,
    });
  if (outcome.kind === 'recovery')
    return new Error(worktreeRecoveryBatchPointer(outcome.recovery));
  if (outcome.kind === 'offer' && settled.status === 'refused')
    return new Error(worktreeDiscardBatchPointer(settled.refusal.discard));
  return new Error(outcome.message);
}

export interface RemoteControlWorktreeArchiveTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly worktreeName: string;
  readonly recoverySupported?: boolean;
  readonly retry: () => void;
}

export interface RemoteControlWorktreeArchiveFailure {
  readonly message: string;
  readonly source: 'command' | 'refusal';
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

export interface RemoteControlWorktreeArchiveAnswers {
  readonly completedCommandIds: readonly string[];
  readonly completedCommandResults: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly failedCommandErrors: Readonly<Record<string, string | undefined>>;
  readonly notify: (failure: RemoteControlWorktreeArchiveFailure) => void;
}

export interface RemoteControlWorktreeArchiveRefusals {
  readonly track: (
    commandId: string,
    target: RemoteControlWorktreeArchiveTarget,
    answers: RemoteControlWorktreeArchiveAnswers,
  ) => void;
  readonly settle: (answers: RemoteControlWorktreeArchiveAnswers) => void;
}

export function createRemoteControlWorktreeArchiveRefusals(): RemoteControlWorktreeArchiveRefusals {
  const tracked = new Map<string, RemoteControlWorktreeArchiveTarget>();

  const settle = ({
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    notify,
  }: RemoteControlWorktreeArchiveAnswers): void => {
    for (const [commandId, target] of tracked) {
      const failure = failedCommandErrors[commandId];
      if (failure !== undefined) {
        tracked.delete(commandId);
        notify({
          message: failure,
          source: 'command',
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
        });
        continue;
      }
      if (!completedCommandIds.includes(commandId)) continue;
      tracked.delete(commandId);
      const outcome = archiveRefusalOutcome(
        completedCommandResults[commandId],
        target.recoverySupported === true,
      );
      if (!outcome) continue;
      if (
        outcome.kind === 'journal-review' &&
        outcome.recovery.destination.kind === 'journal-review'
      ) {
        offerLifecycleJournalQuarantine(
          undefined,
          outcome.recovery.destination.reason,
        );
        continue;
      }
      if (outcome.kind === 'offer' || outcome.kind === 'recovery') {
        offerWorktreeDiscard({
          workspaceId: target.workspaceLocalId,
          worktreeId: target.worktreeLocalId,
          worktreeName: target.worktreeName,
          message: outcome.message,
          ...('recovery' in outcome ? { recovery: outcome.recovery } : {}),
          retry: target.retry,
        });
        continue;
      }
      notify({
        message: outcome.message,
        source: 'refusal',
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      });
      offerLifecycleJournalQuarantine(outcome.message);
    }
  };

  return {
    track: (commandId, target, answers): void => {
      tracked.set(commandId, target);
      settle(answers);
    },
    settle,
  };
}
