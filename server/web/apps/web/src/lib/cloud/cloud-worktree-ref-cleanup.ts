import { z } from 'zod';

export const CHECKPOINT_REF_CLEANUP_MAX_ATTEMPTS = 6;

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
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly reason: string | null;
}

export interface CloudWorktreeCheckpointRefCleanupV1 {
  readonly version: 1;
  readonly scope?: 'checkpoint-namespace';
  readonly refs: Readonly<Record<string, CheckpointRefCleanupEntryV1>>;
}

export type CheckpointRefAttempt =
  | { readonly kind: 'pending' }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string };

const SANDBOX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;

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

export function parseCloudWorktreeCheckpointRefCleanup(
  value: unknown,
): CloudWorktreeCheckpointRefCleanupV1 | null {
  const parsed = journalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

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
