import type {
  ChatWaitLifecycle,
  ChatWaitStatus,
} from '@canopy/core-runtime/node/agent/waits';
import type { WorkerAgentTurnWaitResolution } from '@canopy/protocol/canopy-core';
import { emitChatTurnWait } from '../agent-runs/turn-runs';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  setApprovalTurnPauseReporter,
  setApprovalTurnWaitReporter,
} from './prompt-bridge';

const installed = new WeakMap<ChatWaitLifecycle, () => void>();

/** CAN-4128 D12: a failed wait ended without an answer, as a cancellation. */
function resolutionOf(status: ChatWaitStatus): WorkerAgentTurnWaitResolution {
  switch (status) {
    case 'answered':
      return 'answered';
    case 'expired':
      return 'expired';
    case 'cancelled':
    case 'failed':
      return 'cancelled';
  }
}

/** Records a pause on a chat's canonical turn. */
export type CommitApprovalTurnPause = (pause: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  type: 'PauseOpened' | 'PauseClosed';
  ownerKind: 'approval';
  ownerId: string;
}) => Promise<void>;

/**
 * Report every approval wait on the chat's live turn run (CAN-4129, through
 * CAN-4128's emitChatTurnWait): wait_opened with waitKind 'approval', then
 * wait_resolved. Questions report their own (CAN-4128). Installs once per
 * lifecycle. A card outside the approval service also pauses its chat's turn
 * through `commitTurnPause` (CAN-9963).
 */
export function installApprovalTurnWaits(
  lifecycle: ChatWaitLifecycle,
  commitTurnPause: CommitApprovalTurnPause,
): () => void {
  // Approvals held by the pending approval broker (core-daemon, or in process
  // on Windows) report from prompt-bridge, which main runs for each one.
  setApprovalTurnWaitReporter(emitChatTurnWait);
  setApprovalTurnPauseReporter(async (scope, type, ownerId) => {
    try {
      await commitTurnPause({ ...scope, type, ownerKind: 'approval', ownerId });
    } catch (error) {
      // The reducer ends an open pause with its turn.
      logMainProcessWarn('[approvals] turn pause not recorded', error);
    }
  });
  const existing = installed.get(lifecycle);
  if (existing) return existing;
  const unsubscribe = lifecycle.observe({
    opened: ({ waitId, kind, scope }): void => {
      if (kind !== 'approval' || !scope) return;
      emitChatTurnWait(scope, {
        kind: 'wait_opened',
        waitId,
        waitKind: 'approval',
      });
    },
    settled: ({ waitId, kind, scope, status }): void => {
      if (kind !== 'approval' || !scope) return;
      emitChatTurnWait(scope, {
        kind: 'wait_resolved',
        waitId,
        resolution: resolutionOf(status),
      });
    },
  });
  installed.set(lifecycle, unsubscribe);
  return unsubscribe;
}
