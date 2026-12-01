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

/** Batch rows point to the row menu; they never open a removal dialog. */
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
  /** Sends the same removal again. */
  readonly retry: () => void;
}

/** A removal that failed while the person may be elsewhere. */
export interface RemoteControlWorktreeArchiveFailure {
  readonly message: string;
  /**
   * `refusal`: the desktop answered and declined, which is about the worktree.
   * `command`: the command itself failed, which nothing has classified yet.
   */
  readonly source: 'command' | 'refusal';
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

/** The shell's streamed command answers at one moment. */
export interface RemoteControlWorktreeArchiveAnswers {
  readonly completedCommandIds: readonly string[];
  readonly completedCommandResults: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly failedCommandErrors: Readonly<Record<string, string | undefined>>;
  readonly notify: (failure: RemoteControlWorktreeArchiveFailure) => void;
}

export interface RemoteControlWorktreeArchiveRefusals {
  /** Watches `commandId`'s answer, which may already have streamed in. */
  readonly track: (
    commandId: string,
    target: RemoteControlWorktreeArchiveTarget,
    answers: RemoteControlWorktreeArchiveAnswers,
  ) => void;
  /** Settles every watched command `answers` has an answer for, once. */
  readonly settle: (answers: RemoteControlWorktreeArchiveAnswers) => void;
}

/**
 * CAN-5336: the single-row Portal removal's answer. A typed refusal the
 * desktop can discard offers the shared discard; any other refusal, and a
 * failed command, shows its message (which was silent before) and still
 * offers the journal review it may be (CAN-5335).
 */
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
