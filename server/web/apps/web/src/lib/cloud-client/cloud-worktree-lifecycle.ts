// ---------------------------------------------------------------------------
// A repository worktree's archive, recovery and setup on the client
// (REG-3022 C7). Browser-safe and pure.
//
// The lifecycle and recover routes (C6) answer `{ worktree, pending }`; the
// read-only `GET /cloud/worktrees/<id>` answers `{ worktree, creation }`.
// Every decision the page makes about a worktree it reads off that DTO:
//
// - whether an archive the page started has finished, is blocked on a choice,
//   is still running, or stopped without archiving;
// - whether the row needs a background read (setup, archive or rebuild still
//   running) so a reload picks the job back up;
// - which notice, if any, the worktree's chats show, and what it offers.
//
// Request bodies are typed by the C6 contracts the routes parse. A lifecycle
// change is always fenced by the `lifecycleRevision` the page last read, and
// an archive choice by the `archive.attempt` it saw.
// ---------------------------------------------------------------------------

import {
  readOriginUpstreamBranch,
  type CloudWorktreeArchiveBlockDto,
  type CloudWorktreeErrorCode,
  type CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import type {
  CloudWorktreeArchiveChoiceName,
  CloudWorktreeLifecycleBody,
  CloudWorktreeRecoverBody,
  CloudWorktreeRecoverSourceName,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import { readWorktreeSummary } from './cloud-worktree-summaries';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** One worktree's resource path, backend-relative (the path after `/api`). */
export function cloudWorktreePath(worktreeExternalId: string): string {
  return `/cloud/worktrees/${encodeURIComponent(worktreeExternalId)}`;
}

/**
 * `DELETE ?mode=archive|delete&expectedRevision=`: the archive (or delete)
 * of a worktree, fenced by the `lifecycleRevision` the page read.
 */
export function cloudWorktreeRemovalUrl(
  worktreeExternalId: string,
  mode: 'archive' | 'delete',
  expectedRevision: number,
): string {
  const query = new URLSearchParams({
    mode,
    expectedRevision: String(expectedRevision),
  });
  return `${cloudWorktreePath(worktreeExternalId)}?${query.toString()}`;
}

/** The lifecycle route's body, typed by the contract the route parses. */
export function cloudWorktreeLifecycleBody(
  body: CloudWorktreeLifecycleBody,
): string {
  return JSON.stringify(body);
}

/** The recover route's body, typed by the contract the route parses. */
export function cloudWorktreeRecoverBody(
  body: CloudWorktreeRecoverBody,
): string {
  return JSON.stringify(body);
}

/** What a lifecycle, recover or read answer says about the worktree. */
export interface CloudWorktreeActionAnswer {
  /** `null` when the row could not be read, or once it is purged. */
  readonly worktree: CloudWorktreeSummaryDto | null;
  /** The job the answer started or found is still running (`202`). */
  readonly pending: boolean;
}

/**
 * Reads `{ worktree, pending }` (lifecycle and recover) or
 * `{ worktree, creation }` (the read-only GET, whose own `pending` is the
 * first chat's, not a lifecycle job's). `null` when the answer is neither.
 */
export function readCloudWorktreeActionAnswer(
  value: unknown,
): CloudWorktreeActionAnswer | null {
  if (!isRecord(value) || !('worktree' in value)) return null;
  return {
    worktree: readWorktreeSummary(value.worktree),
    pending: value.pending === true,
  };
}

/**
 * Where an archive the page started stands:
 * - `archived`: the worktree left the active lifecycle (archived or deleted);
 * - `blocked`: the job waits on the user's choice (`archive.block`);
 * - `running`: the job is still fencing, saving, tearing down or stopping;
 * - `stopped`: no archive runs any more and the worktree is still active
 *   (cancelled or superseded elsewhere).
 */
export type CloudWorktreeArchiveStanding =
  | 'archived'
  | 'blocked'
  | 'running'
  | 'stopped';

export function cloudWorktreeArchiveStanding(
  worktree: CloudWorktreeSummaryDto,
): CloudWorktreeArchiveStanding {
  if (worktree.lifecycle !== 'active') return 'archived';
  if (worktree.archive?.block != null) return 'blocked';
  return worktree.state === 'ARCHIVING' ? 'running' : 'stopped';
}

/**
 * The archive attempt that archived a worktree, read off its repositories'
 * last archive outcome (every repository records the attempt it was archived
 * under). `null` when none says.
 */
export function archivedCloudWorktreeAttempt(
  worktree: CloudWorktreeSummaryDto,
): number | null {
  let attempt: number | null = null;
  for (const repository of worktree.repositories) {
    const recorded = repository.lastArchiveOutcome?.attempt;
    if (recorded !== undefined && (attempt === null || recorded > attempt))
      attempt = recorded;
  }
  return attempt;
}

/**
 * Whether a listed worktree needs reads to learn its job's outcome: setup
 * (including a blocked child awaiting termination proof), an archive that
 * is not waiting on a choice, or a rebuild. Reload resumes these reads.
 */
export function needsCloudWorktreeLifecycleFollow(
  worktree: CloudWorktreeSummaryDto,
): boolean {
  if (worktree.lifecycle !== 'active') return false;
  if (
    worktree.state === 'CREATING' ||
    worktree.setup?.status === 'pending' ||
    worktree.setup?.status === 'running' ||
    worktree.setup?.status === 'stopping' ||
    worktree.setup?.status === 'blocked'
  )
    return true;
  if (worktree.state === 'ARCHIVING') return worktree.archive?.block == null;
  return (
    worktree.recovery?.inProgress === true && worktree.recovery.block === null
  );
}

/** Which notice a worktree's chats show, if any. */
export type CloudWorktreeAttentionKind =
  | 'archive-blocked'
  | 'archive-running'
  | 'recovery-blocked'
  | 'recovery-running'
  | 'setup-failed'
  | 'setup-warning'
  | 'setup-blocked'
  | 'setup-running'
  | 'recovery-needed'
  | 'verification-deferred';

/**
 * The archive steps before teardown: until then the archive can still be
 * cancelled, which is how a worktree is kept while its archive runs (a
 * restore is refused with `archive-cancel-required`).
 */
const CANCELLABLE_ARCHIVE_STEPS: ReadonlySet<string> = new Set([
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
]);

/**
 * The notice a worktree needs. A blocked archive comes first: the worktree
 * stays fenced until the user chooses. An archive still running before
 * teardown can be stopped (kept). A rebuild's own block or progress
 * comes next. A failed setup outranks a lost environment, as the row's health
 * marker has it: a worktree that never finished setting up has no environment
 * to recover. A worktree restored from its archive whose environment has not
 * been checked yet asks for the explicit wake last.
 */
export function cloudWorktreeAttentionKind(
  worktree: CloudWorktreeSummaryDto,
): CloudWorktreeAttentionKind | null {
  if (worktree.lifecycle !== 'active') return null;
  if (worktree.archive?.block != null) return 'archive-blocked';
  if (worktree.state === 'ARCHIVING') {
    return worktree.archive !== null &&
      CANCELLABLE_ARCHIVE_STEPS.has(worktree.archive.step)
      ? 'archive-running'
      : null;
  }
  if (worktree.state === 'CREATING') return null;
  const recovery = worktree.recovery;
  if (recovery?.block != null) return 'recovery-blocked';
  if (recovery?.inProgress === true) return 'recovery-running';
  if (worktree.setup?.status === 'blocked') return 'setup-blocked';
  if (worktree.state === 'FAILED') return 'setup-failed';
  if (recovery?.needed === true) return 'recovery-needed';
  if (recovery?.verification === 'deferred') return 'verification-deferred';
  if (worktree.setup?.status === 'failed') return 'setup-warning';
  if (worktree.setup?.status === 'running') return 'setup-running';
  return null;
}

/**
 * The block codes whose archive never got as far as saving anything: the
 * isolation proof or the LFS check refused before a checkpoint. A notice for
 * one of them must never read as if the changes were saved.
 */
const UNSAVED_BLOCK_CODES: ReadonlySet<CloudWorktreeErrorCode> = new Set([
  'cloud-worktree-archive-isolation-unavailable',
  'cloud-worktree-checkpoint-lfs-unsupported',
]);

/**
 * What a blocked archive has saved:
 * - `saved-now`: this attempt saved every repository (never for an isolation
 *   or LFS block);
 * - `older`: nothing was saved this time; an earlier checkpoint exists;
 * - `none`: nothing was saved, and there is no earlier checkpoint.
 */
export interface CloudWorktreeArchiveCheckpoint {
  readonly kind: 'saved-now' | 'older' | 'none';
  /** When the checkpoint the kind names was recorded. */
  readonly recordedAtMs: number | null;
}

/** The most recent saved checkpoint across the worktree's repositories. */
export function latestCloudWorktreeCheckpointMs(
  worktree: CloudWorktreeSummaryDto,
): number | null {
  let latest: number | null = null;
  for (const repository of worktree.repositories) {
    const recordedAtMs = repository.checkpoint?.recordedAtMs;
    if (
      recordedAtMs !== undefined &&
      (latest === null || recordedAtMs > latest)
    )
      latest = recordedAtMs;
  }
  return latest;
}

export function cloudWorktreeArchiveCheckpoint(
  worktree: CloudWorktreeSummaryDto,
  block: CloudWorktreeArchiveBlockDto,
): CloudWorktreeArchiveCheckpoint {
  const latest = latestCloudWorktreeCheckpointMs(worktree);
  const attempt = worktree.archive?.attempt;
  const savedThisAttempt =
    !UNSAVED_BLOCK_CODES.has(block.code) &&
    attempt !== undefined &&
    latest !== null &&
    worktree.repositories.length > 0 &&
    worktree.repositories.every(
      (repository) =>
        repository.lastArchiveOutcome?.attempt === attempt &&
        repository.lastArchiveOutcome.outcome === 'CHECKPOINTED' &&
        repository.checkpoint !== null,
    );
  if (savedThisAttempt) return { kind: 'saved-now', recordedAtMs: latest };
  return latest === null
    ? { kind: 'none', recordedAtMs: null }
    : { kind: 'older', recordedAtMs: latest };
}

/**
 * The choices a block offers, deduplicated, in the order a notice shows them:
 * the alternatives first (keep, then discard), the recommended step last
 * (retry, else wake). Only what the block offers is ever returned.
 */
const ARCHIVE_CHOICE_ORDER: readonly CloudWorktreeArchiveChoiceName[] = [
  'cancel',
  'discard',
  'wake',
  'retry',
];

export function orderedCloudWorktreeArchiveChoices(
  block: CloudWorktreeArchiveBlockDto,
): readonly CloudWorktreeArchiveChoiceName[] {
  return ARCHIVE_CHOICE_ORDER.filter((choice) =>
    block.choices.includes(choice),
  );
}

/**
 * The one choice a block recommends: retry when offered, else wake. Keeping
 * the worktree and discarding its changes are never the default.
 */
export function recommendedCloudWorktreeArchiveChoice(
  block: CloudWorktreeArchiveBlockDto,
): CloudWorktreeArchiveChoiceName | null {
  if (block.choices.includes('retry')) return 'retry';
  if (block.choices.includes('wake')) return 'wake';
  return null;
}

/** The recovery choices a rebuild's block offers (`retry`, `cancel`). */
export function cloudWorktreeRecoveryChoices(
  block: CloudWorktreeArchiveBlockDto,
): readonly ('cancel' | 'retry')[] {
  return (['cancel', 'retry'] as const).filter((choice) =>
    block.choices.includes(choice),
  );
}

/**
 * The sources a lost worktree can be rebuilt from, explicitly: its saved
 * checkpoint when one is available, its pushed branch when a repository
 * tracks a supported origin upstream, and always its base branch. Never a silent default.
 */
export function cloudWorktreeRecoverSources(
  worktree: CloudWorktreeSummaryDto,
): readonly CloudWorktreeRecoverSourceName[] {
  const pushed = worktree.repositories.some(
    (repository) => readOriginUpstreamBranch(repository.upstreamRef) !== null,
  );
  return [
    ...(worktree.recovery?.checkpointAvailable === true
      ? (['checkpoint'] as const)
      : []),
    ...(pushed ? (['pushed-branch'] as const) : []),
    'base',
  ];
}

/**
 * How long a background read of a running job waits before attempt `n`: the
 * title collector's cadence (1, 2, 4, 8, 15, then every 30 seconds).
 */
const FOLLOW_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];
const FOLLOW_STEADY_DELAY_MS = 30_000;

export function cloudWorktreeFollowDelayMs(attempt: number): number {
  return FOLLOW_DELAYS_MS[attempt] ?? FOLLOW_STEADY_DELAY_MS;
}

/**
 * How long the page follows one job before it stops reading: setup, an
 * archive, a rebuild. A job still running then shows on its row as it
 * stands; the next listing follows it again.
 */
export const CLOUD_WORKTREE_FOLLOW_LIMIT_MS = 10 * 60_000;
