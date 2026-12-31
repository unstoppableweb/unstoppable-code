import {
  isRemoteControlPrMergeQueuePhase,
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES,
  type RemoteControlPrMergeQueuePhase,
} from '../remote-control/shell';

export type PrMergeQueuePhase = RemoteControlPrMergeQueuePhase;

const PR_MERGE_QUEUE_PHASE_BY_GITHUB_STATE: Readonly<
  Record<string, PrMergeQueuePhase>
> = {
  QUEUED: 'queued',
  AWAITING_CHECKS: 'awaiting_checks',
  MERGEABLE: 'mergeable',
  LOCKED: 'locked',
  UNMERGEABLE: 'unmergeable',
};

export function isPrMergeQueuePhase(
  value: unknown,
): value is PrMergeQueuePhase {
  return typeof value === 'string' && isRemoteControlPrMergeQueuePhase(value);
}

export function toPrMergeQueuePhase(state: unknown): PrMergeQueuePhase {
  if (typeof state !== 'string') return 'unknown';
  return PR_MERGE_QUEUE_PHASE_BY_GITHUB_STATE[state.toUpperCase()] ?? 'unknown';
}

export type PrMergeQueueKnownPhase = Exclude<PrMergeQueuePhase, 'unknown'>;

export interface PrMergeQueueMembership {
  inQueue: boolean;
  entryId: string | null;
  phase?: PrMergeQueuePhase;
  enqueuedAt: string | null;
  position: number | null;
}

export interface PrMergeQueueTimelineEvent {
  type: 'added' | 'removed';
  id: string;
  createdAt: string;
  reason?: string | null;
}

export type PrMergeQueueHistory =
  | {
      status: 'complete';
      filteredCount: number;
      firstIndex: number;
      events: PrMergeQueueTimelineEvent[];
    }
  | { status: 'unavailable' };

export interface PrMergeQueueCursor {
  count: number;
  lastEventId: string | null;
}

export interface PrMergeQueuePendingExit {
  heldFor: 'merged_reason' | 'confirm';
  entryId: string | null;
  observedAt: string;
  samples: number;
  removedAt: string | null;
  reason: string | null;
  removals?: number;
}

function isKnownPhase(
  phase: PrMergeQueuePhase,
): phase is PrMergeQueueKnownPhase {
  return phase !== 'unknown';
}

export const PR_MERGE_QUEUE_KNOWN_PHASES: readonly PrMergeQueueKnownPhase[] =
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES.filter(isKnownPhase);

export function isPrMergeQueueKnownPhase(
  value: unknown,
): value is PrMergeQueueKnownPhase {
  return PR_MERGE_QUEUE_KNOWN_PHASES.some((phase) => phase === value);
}
