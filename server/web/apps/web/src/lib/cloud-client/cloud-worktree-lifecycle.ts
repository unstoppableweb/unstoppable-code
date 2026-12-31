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

export function cloudWorktreePath(worktreeExternalId: string): string {
  return `/cloud/worktrees/${encodeURIComponent(worktreeExternalId)}`;
}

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

export function cloudWorktreeLifecycleBody(
  body: CloudWorktreeLifecycleBody,
): string {
  return JSON.stringify(body);
}

export function cloudWorktreeRecoverBody(
  body: CloudWorktreeRecoverBody,
): string {
  return JSON.stringify(body);
}

export interface CloudWorktreeActionAnswer {
  readonly worktree: CloudWorktreeSummaryDto | null;
  readonly pending: boolean;
}

export function readCloudWorktreeActionAnswer(
  value: unknown,
): CloudWorktreeActionAnswer | null {
  if (!isRecord(value) || !('worktree' in value)) return null;
  return {
    worktree: readWorktreeSummary(value.worktree),
    pending: value.pending === true,
  };
}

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

const CANCELLABLE_ARCHIVE_STEPS: ReadonlySet<string> = new Set([
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
]);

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

const UNSAVED_BLOCK_CODES: ReadonlySet<CloudWorktreeErrorCode> = new Set([
  'cloud-worktree-archive-isolation-unavailable',
  'cloud-worktree-checkpoint-lfs-unsupported',
]);

export interface CloudWorktreeArchiveCheckpoint {
  readonly kind: 'saved-now' | 'older' | 'none';
  readonly recordedAtMs: number | null;
}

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

export function recommendedCloudWorktreeArchiveChoice(
  block: CloudWorktreeArchiveBlockDto,
): CloudWorktreeArchiveChoiceName | null {
  if (block.choices.includes('retry')) return 'retry';
  if (block.choices.includes('wake')) return 'wake';
  return null;
}

export function cloudWorktreeRecoveryChoices(
  block: CloudWorktreeArchiveBlockDto,
): readonly ('cancel' | 'retry')[] {
  return (['cancel', 'retry'] as const).filter((choice) =>
    block.choices.includes(choice),
  );
}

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

const FOLLOW_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];
const FOLLOW_STEADY_DELAY_MS = 30_000;

export function cloudWorktreeFollowDelayMs(attempt: number): number {
  return FOLLOW_DELAYS_MS[attempt] ?? FOLLOW_STEADY_DELAY_MS;
}

export const CLOUD_WORKTREE_FOLLOW_LIMIT_MS = 10 * 60_000;
