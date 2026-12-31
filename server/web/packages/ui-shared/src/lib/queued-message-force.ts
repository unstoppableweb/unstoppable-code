import type {
  ChatTurnPhase,
  QueuedMessageRetryBlockedReason,
  QueuedMessageWaitingReason,
} from '@canopy/protocol/remote-control/shell';

interface CreditHeldRow {
  readonly retryable?: boolean;
  readonly retryBlockedReason?: QueuedMessageRetryBlockedReason;
  readonly heldUntilRetry?: boolean;
}

export function waitsForCreditsOnly(row: CreditHeldRow): boolean {
  return (
    row.heldUntilRetry !== true &&
    (row.retryable === true ||
      row.retryBlockedReason === 'insufficient_credits')
  );
}

export function queuedMessageRetryBlock(
  row: CreditHeldRow,
): QueuedMessageRetryBlockedReason | undefined {
  return row.heldUntilRetry === true ? undefined : row.retryBlockedReason;
}

export type QueuedMessageForceKind =
  | 'interrupt'
  | 'retry'
  | 'run-now'
  | 'start-now';

export function queuedMessageForceKind(row: {
  readonly turnPhase?: ChatTurnPhase;
  readonly retryable?: boolean;
  readonly retryBlockedReason?: QueuedMessageRetryBlockedReason;
  readonly heldUntilRetry?: boolean;
  readonly waitingReason?: QueuedMessageWaitingReason;
}): QueuedMessageForceKind {
  if (row.heldUntilRetry === true && row.turnPhase === 'foreground')
    return 'interrupt';
  if (row.retryBlockedReason !== undefined) return 'retry';
  if (row.waitingReason === 'background_work') return 'run-now';
  if (row.retryable === true) return 'retry';
  const noForegroundTurn =
    row.turnPhase === 'idle' || row.turnPhase === 'background';
  if (row.waitingReason === 'remote_held' && noForegroundTurn) return 'run-now';
  if (row.waitingReason === 'memory' && noForegroundTurn) return 'start-now';
  return noForegroundTurn ? 'retry' : 'interrupt';
}
