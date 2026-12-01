// ---------------------------------------------------------------------------
// Checkpoint-ref cleanup journal (REG-3022 C4, D8). Server-only, pure.
//
// No Core route deletes the legacy alias or immutable refs under
// `refs/canopy/worktrees/<sandboxId>/`, so
// web owns a durable, bounded cleanup journal, one per worktree repository
// (`cloud_worktree_repositories.checkpoint_ref_cleanup`), with one entry per
// sandbox whose checkpoint ref may exist: every receipt's source, the current
// sandbox, every retired one and a rebuild's candidate. The purge records it
// before any GitHub call and keeps it after the VM purge completes, so a
// failure stays visible and a crash in between is resumed.
//
// Each entry ends truthfully:
// - `deleted`: GitHub deleted refs and a full namespace read proves it drained.
// - `absent`: the repository answered and the checkpoint namespace is empty.
// - `skipped-no-token`: there is no usable GitHub access for the owner (no
//   connection, revoked, or no write access to the repository): terminal,
//   never retried, and never success.
// - `failed`: an outage or a refusal; retried on a growing backoff until
//   `CHECKPOINT_REF_CLEANUP_MAX_ATTEMPTS`, then terminal (`nextAttemptAt`
//   null) and kept as the record.
// - `pending`: not attempted yet, or a bounded pass still has refs to drain.
// A deleted ref does not guarantee GitHub has collected its unreachable
// objects; the journal never claims more than the ref's own outcome.
// ---------------------------------------------------------------------------

import { z } from 'zod';

/** The most GitHub deletes one ref gets before its failure is final. */
export const CHECKPOINT_REF_CLEANUP_MAX_ATTEMPTS = 6;

/** The wait after the n-th failed attempt (n = 1…MAX-1). */
const RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
];

export const CHECKPOINT_REF_CLEANUP_STATUSES = [
  'pending',
  'deleted',
  'absent',
  'skipped-no-token',
  'failed',
] as const;

export type CheckpointRefCleanupStatus =
  (typeof CHECKPOINT_REF_CLEANUP_STATUSES)[number];

export interface CheckpointRefCleanupEntryV1 {
  readonly status: CheckpointRefCleanupStatus;
  /** Completed namespace attempts; bounded partial progress adds none. */
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  /** When a failed ref is retried; null for pending (due now) and final ones. */
  readonly nextAttemptAt: string | null;
  /** A short token: why it was skipped or failed. */
  readonly reason: string | null;
}

/** `cloud_worktree_repositories.checkpoint_ref_cleanup`. */
export interface CloudWorktreeCheckpointRefCleanupV1 {
  readonly version: 1;
  /** Missing on legacy journals, which cleaned only the mutable alias. */
  readonly scope?: 'checkpoint-namespace';
  /** Keyed by the sandbox id whose entire checkpoint namespace is cleaned. */
  readonly refs: Readonly<Record<string, CheckpointRefCleanupEntryV1>>;
}

/** One attempt's outcome, as the purge classified it. */
export type CheckpointRefAttempt =
  /** A bounded pass made progress but the namespace has refs left. */
  | { readonly kind: 'pending' }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'absent' }
  /** No usable access: final. */
  | { readonly kind: 'skipped'; readonly reason: string }
  /** An outage or a refusal: retried while attempts remain. */
  | { readonly kind: 'failed'; readonly reason: string };

/** A sandbox id as Core names it (the checkpoint receipt's own rule). */
const SANDBOX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * The exact checkpoint ref Core pushes for `sandboxId`, without its `refs/`
 * prefix (`canopy/worktrees/<sandboxId>/checkpoint`), or null for an id no
 * ref can carry.
 */
export function checkpointRefName(sandboxId: string): string | null {
  return SANDBOX_ID.test(sandboxId)
    ? `canopy/worktrees/${sandboxId}/checkpoint`
    : null;
}

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const entrySchema = z
  .strictObject({
    status: z.enum(CHECKPOINT_REF_CLEANUP_STATUSES),
    attempts: z.number().int().min(0),
    lastAttemptAt: isoTimestamp.nullable(),
    nextAttemptAt: isoTimestamp.nullable(),
    reason: z.string().regex(REASON).nullable(),
  })
  .refine(
    (entry) => entry.status === 'failed' || entry.nextAttemptAt === null,
    { message: 'only a failed ref is scheduled' },
  );

const journalSchema = z.strictObject({
  version: z.literal(1),
  scope: z.literal('checkpoint-namespace').optional(),
  refs: z.record(z.string().regex(SANDBOX_ID), entrySchema),
});

/**
 * Reads a stored journal. Fails closed: null for anything unreadable (the
 * purge then re-tracks every ref as pending, which only repeats idempotent
 * deletes).
 */
export function parseCloudWorktreeCheckpointRefCleanup(
  value: unknown,
): CloudWorktreeCheckpointRefCleanupV1 | null {
  const parsed = journalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Adds every sandbox not yet in the journal as pending (an id no ref can
 * carry is skipped); every outcome already recorded is kept.
 */
export function trackCheckpointRefs(
  journal: CloudWorktreeCheckpointRefCleanupV1 | null,
  sandboxIds: readonly string[],
): CloudWorktreeCheckpointRefCleanupV1 {
  const refs: Record<string, CheckpointRefCleanupEntryV1> = {
    ...(journal?.refs ?? {}),
  };
  for (const sandboxId of sandboxIds) {
    if (refs[sandboxId] !== undefined || checkpointRefName(sandboxId) === null)
      continue;
    refs[sandboxId] = {
      status: 'pending',
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: null,
      reason: null,
    };
  }
  // A deployment may publish immutable refs before every web pod knows to
  // clean them. An old terminal success proved only the alias gone: reopen
  // it once for the namespace. Refused access and actual failures stay truthful.
  if (journal?.scope !== 'checkpoint-namespace') {
    for (const [sandboxId, entry] of Object.entries(refs)) {
      if (entry.status !== 'deleted' && entry.status !== 'absent') continue;
      refs[sandboxId] = {
        status: 'pending',
        attempts: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        reason: null,
      };
    }
  }
  return { version: 1, scope: 'checkpoint-namespace', refs };
}

function retryAfter(attempts: number, now: Date): string | null {
  if (attempts >= CHECKPOINT_REF_CLEANUP_MAX_ATTEMPTS) return null;
  const delay =
    RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ??
    RETRY_DELAYS_MS[0];
  return new Date(now.getTime() + delay).toISOString();
}

function safeReason(reason: string): string {
  return REASON.test(reason) ? reason : 'error';
}

/** Records one attempt's outcome for a tracked ref. Throws for an untracked one. */
export function recordCheckpointRefAttempt(
  journal: CloudWorktreeCheckpointRefCleanupV1,
  sandboxId: string,
  attempt: CheckpointRefAttempt,
  now: Date,
): CloudWorktreeCheckpointRefCleanupV1 {
  const entry = journal.refs[sandboxId];
  if (entry === undefined) {
    throw new Error('A checkpoint ref outcome needs a tracked ref.');
  }
  const attempts = entry.attempts + 1;
  const common = { attempts, lastAttemptAt: now.toISOString() };
  let next: CheckpointRefCleanupEntryV1;
  switch (attempt.kind) {
    case 'pending':
      next = {
        status: 'pending',
        attempts: entry.attempts,
        lastAttemptAt: now.toISOString(),
        nextAttemptAt: null,
        reason: null,
      };
      break;
    case 'deleted':
    case 'absent':
      next = {
        ...common,
        status: attempt.kind,
        nextAttemptAt: null,
        reason: null,
      };
      break;
    case 'skipped':
      next = {
        ...common,
        status: 'skipped-no-token',
        nextAttemptAt: null,
        reason: safeReason(attempt.reason),
      };
      break;
    case 'failed':
      next = {
        ...common,
        status: 'failed',
        nextAttemptAt: retryAfter(attempts, now),
        reason: safeReason(attempt.reason),
      };
      break;
  }
  return {
    version: 1,
    scope: 'checkpoint-namespace',
    refs: { ...journal.refs, [sandboxId]: next },
  };
}

function dueAt(entry: CheckpointRefCleanupEntryV1, now: Date): Date | null {
  if (entry.status === 'pending') return now;
  if (entry.status === 'failed' && entry.nextAttemptAt !== null) {
    return new Date(entry.nextAttemptAt);
  }
  return null;
}

/** The refs to attempt at `now`: pending ones, and failed ones whose time came. */
export function dueCheckpointRefs(
  journal: CloudWorktreeCheckpointRefCleanupV1,
  now: Date,
): readonly string[] {
  return Object.entries(journal.refs)
    .filter(([, entry]) => {
      const due = dueAt(entry, now);
      return due !== null && due.getTime() <= now.getTime();
    })
    .map(([sandboxId]) => sandboxId);
}

/**
 * When the journal next has work: `now` while a ref is pending, else the
 * earliest retry; null once every ref is final.
 */
export function nextCheckpointRefAttempt(
  journal: CloudWorktreeCheckpointRefCleanupV1,
  now: Date,
): Date | null {
  let next: Date | null = null;
  for (const entry of Object.values(journal.refs)) {
    const due = dueAt(entry, now);
    if (due !== null && (next === null || due.getTime() < next.getTime())) {
      next = due;
    }
  }
  return next;
}
