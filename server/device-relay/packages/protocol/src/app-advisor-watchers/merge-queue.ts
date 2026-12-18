import {
  isRemoteControlPrMergeQueuePhase,
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES,
  type RemoteControlPrMergeQueuePhase,
} from '../remote-control/shell';

/**
 * GitHub's `MergeQueueEntryState`, normalized; the Portal wire contract owns
 * the values. `unknown` is a value this build does not recognize; the PR is
 * still queued.
 */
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

/** Maps a GitHub `MergeQueueEntryState` value; anything else is `unknown`. */
export function toPrMergeQueuePhase(state: unknown): PrMergeQueuePhase {
  if (typeof state !== 'string') return 'unknown';
  return PR_MERGE_QUEUE_PHASE_BY_GITHUB_STATE[state.toUpperCase()] ?? 'unknown';
}

/** A phase a watcher can filter on; `unknown` never matches a filter. */
export type PrMergeQueueKnownPhase = Exclude<PrMergeQueuePhase, 'unknown'>;

/** Merge queue membership read from one pull request sample. */
export interface PrMergeQueueMembership {
  inQueue: boolean;
  /** GitHub `MergeQueueEntry.id`; a new entry is created on every enqueue. */
  entryId: string | null;
  /** Absent when the PR is not queued. */
  phase?: PrMergeQueuePhase;
  enqueuedAt: string | null;
  position: number | null;
}

/** One `AddedToMergeQueueEvent` / `RemovedFromMergeQueueEvent` timeline item. */
export interface PrMergeQueueTimelineEvent {
  type: 'added' | 'removed';
  id: string;
  createdAt: string;
  /** GitHub's removal reason (for example `merged`, `failed_checks`). */
  reason?: string | null;
}

/**
 * The PR's merge queue timeline as read in one sample. `events` holds the
 * filtered timeline indices `[firstIndex, filteredCount)` in order.
 * `unavailable` means the timeline could not be read reliably this sample.
 */
export type PrMergeQueueHistory =
  | {
      status: 'complete';
      filteredCount: number;
      firstIndex: number;
      events: PrMergeQueueTimelineEvent[];
    }
  | { status: 'unavailable' };

/** Durable position in a PR's merge queue timeline. */
export interface PrMergeQueueCursor {
  /** Filtered timeline count already interpreted. */
  count: number;
  /** Id of the newest interpreted timeline event, used to verify continuity. */
  lastEventId: string | null;
}

/**
 * A queue exit not yet reported: a `merged` removal is held because GitHub
 * records it about a second before the merge, and a membership-only exit
 * waits for one confirming sample.
 */
export interface PrMergeQueuePendingExit {
  heldFor: 'merged_reason' | 'confirm';
  /** Entry that was left. */
  entryId: string | null;
  /** Sample that first saw the exit. */
  observedAt: string;
  /** Open samples seen since; a held `merged` removal is released after 2. */
  samples: number;
  /** Removal details to report if the hold is released. */
  removedAt: string | null;
  reason: string | null;
  /** Timeline removals folded into a held `merged` removal; absent means 1. */
  removals?: number;
}

function isKnownPhase(
  phase: PrMergeQueuePhase,
): phase is PrMergeQueueKnownPhase {
  return phase !== 'unknown';
}

/** Phases a watcher can select, in GitHub's lifecycle order. */
export const PR_MERGE_QUEUE_KNOWN_PHASES: readonly PrMergeQueueKnownPhase[] =
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES.filter(isKnownPhase);

export function isPrMergeQueueKnownPhase(
  value: unknown,
): value is PrMergeQueueKnownPhase {
  return PR_MERGE_QUEUE_KNOWN_PHASES.some((phase) => phase === value);
}
