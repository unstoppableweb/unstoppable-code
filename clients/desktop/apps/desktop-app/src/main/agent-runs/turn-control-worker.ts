import { randomUUID } from 'node:crypto';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  WorkerAgentTurnControlParams,
  WorkerAgentTurnControlResult,
} from '@canopy/protocol/canopy-core';
import {
  controlRevisionStaleError,
  steeringUnavailableError,
  turnRunNotFoundError,
  type TurnControlWorker,
} from '@canopy/core-runtime/node/agent/turns/worker-agent-runs';
import {
  buildSessionKey,
  getSession,
  requestChatTurnCancel,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { chatTurnApprovalRevision } from './turn-approval-revision';
import {
  servedTurnRun,
  servedTurnRunIdForChat,
  stopUntakenTurnRun,
  type ServedTurnRun,
} from './turn-worker-host';

/** The newest approval authority revision applied for each live run. */
const appliedApprovalRevisions = new WeakMap<ServedTurnRun, number>();

/** The tail of each live run's approval-mode changes, applied one at a time. */
const approvalQueues = new WeakMap<ServedTurnRun, Promise<void>>();

/**
 * Runs one approval-mode change after the run's earlier ones settle, so a
 * slower older revision can never commit over a newer one.
 */
function inApprovalOrder<T>(
  run: ServedTurnRun,
  apply: () => Promise<T>,
): Promise<T> {
  const applied = (approvalQueues.get(run) ?? Promise.resolve()).then(apply);
  approvalQueues.set(
    run,
    applied.then(
      () => undefined,
      () => undefined,
    ),
  );
  return applied;
}

function sessionFor(run: ServedTurnRun): AgentSession | undefined {
  return getSession(
    run.scope.workspaceId,
    run.scope.worktreeId,
    run.scope.chatId,
  );
}

/**
 * Applies `worker.agent.turn.control` to the in-process provider session of a
 * run this worker staged or serves (CAN-9115). A stop names its own user
 * message and never stops another turn; it applies now when that message owns
 * the provider turn, or as soon as the provider marks it active.
 */
export const desktopTurnControlWorker: TurnControlWorker = {
  control: async (
    params: WorkerAgentTurnControlParams,
  ): Promise<WorkerAgentTurnControlResult> => {
    const run = servedTurnRun(params.turnRunId);
    if (!run) throw turnRunNotFoundError();
    const { control } = params;
    switch (control.kind) {
      case 'stop': {
        if (control.fence !== undefined)
          return { kind: 'stop', outcome: 'turn_not_active' };
        if (
          control.userMessageId === run.turnId &&
          (await stopUntakenTurnRun(params.turnRunId))
        )
          return { kind: 'stop', outcome: 'stop_requested' };
        requestChatTurnCancel(
          buildSessionKey(
            run.scope.workspaceId,
            run.scope.worktreeId,
            run.scope.chatId,
          ),
          control.userMessageId,
        );
        return { kind: 'stop', outcome: 'stop_requested' };
      }
      case 'interrupt': {
        const session = sessionFor(run);
        if (!session) throw turnRunNotFoundError();
        // As the window Stop does: the pending sweep where the session has
        // one, otherwise its cancel. Never done without a cancel request.
        if (session.interruptWithPendingSweep)
          await session.interruptWithPendingSweep();
        else if (typeof session.cancel === 'function') await session.cancel();
        else throw steeringUnavailableError();
        return { kind: 'interrupt' };
      }
      case 'withdraw':
      // Desktop chats answer their questions in process (CAN-9909 S2).
      case 'answerWait':
        throw steeringUnavailableError();
      case 'approvalMode':
        return inApprovalOrder(
          run,
          async (): Promise<WorkerAgentTurnControlResult> => {
            if (servedTurnRun(params.turnRunId) !== run)
              throw turnRunNotFoundError();
            const applied = appliedApprovalRevisions.get(run);
            if (applied !== undefined && control.authorityRevision < applied)
              throw controlRevisionStaleError();
            const session = sessionFor(run);
            if (!session) throw turnRunNotFoundError();
            await session.setApprovalMode(control.mode);
            appliedApprovalRevisions.set(run, control.authorityRevision);
            return { kind: 'approvalMode', mode: control.mode };
          },
        );
    }
  },
};

/** The newest approval-mode change started for each chat's provider session. */
const startedChanges = new WeakMap<AgentSession, number>();

/** A live approval-mode change for one chat's provider session (CAN-9115). */
export interface ApprovalModeHandle {
  setApprovalMode(mode: ApprovalMode): Promise<void>;
}

/**
 * Defined exactly when the chat has a provider session. While a turn run is
 * live, the change is a `worker.agent.turn.control` recorded on that run;
 * with no run, it applies to the idle session here (a session with no turn
 * run has no address on the worker yet).
 */
export function approvalModeHandle(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ApprovalModeHandle | undefined {
  const session = getSession(projectId, worktreeId, chatId);
  if (!session) return undefined;
  return {
    setApprovalMode: async (mode): Promise<void> => {
      const change = (startedChanges.get(session) ?? 0) + 1;
      startedChanges.set(session, change);
      const turnRunId = servedTurnRunIdForChat({
        workspaceId: projectId,
        worktreeId,
        chatId,
      });
      const control =
        turnRunId === undefined
          ? null
          : (getActiveDesktopRuntimeIfAccepting()?.chatTurnRuns.control(
              turnRunId,
              {
                kind: 'approvalMode',
                mode,
                authorityRevision: chatTurnApprovalRevision({
                  projectId,
                  worktreeId,
                  chatId,
                }),
              },
              randomUUID(),
            ) ?? null);
      if (!control) {
        await session.setApprovalMode(mode);
        return;
      }
      const { operation } = await control;
      // The turn settled before the worker took the change: no run holds the
      // session now, so it applies to the idle session as with no run,
      // unless a newer change has started since: that one wins, so an older
      // mode never lands after it.
      if (operation.error?.code === 'worker.agent.runNotFound') {
        if (startedChanges.get(session) === change)
          await session.setApprovalMode(mode);
        return;
      }
      if (operation.status !== 'completed')
        throw new Error(
          operation.error?.message ??
            'The approval mode change did not reach the chat turn.',
        );
    },
  };
}
