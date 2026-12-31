import { z } from 'zod';
import type { Prisma } from '../../../generated/client';

export const RETIRED_CLEANUP_MAX_ATTEMPTS = 6;

export const RETIRED_CLEANUP_STALE_MS = 10 * 60_000;

export const MAX_RETIRED_CLEANUP_MARKS = 64;

const RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
];

export const RETIRED_RESOURCE_KINDS = ['sandbox', 'session'] as const;
export type RetiredResourceKind = (typeof RETIRED_RESOURCE_KINDS)[number];

export const RETIRED_CLEANUP_STATUSES = [
  'deleting',
  'failed',
  'deleted',
  'deleted-retained',
] as const;
export type RetiredCleanupStatus = (typeof RETIRED_CLEANUP_STATUSES)[number];

export interface RetiredResource {
  readonly kind: RetiredResourceKind;
  readonly id: string;
}

export interface RetiredCleanupMarkV1 extends RetiredResource {
  readonly status: RetiredCleanupStatus;
  readonly attempts: number;
  readonly markedAt: string;
  readonly nextAttemptAt: string | null;
  readonly reason: string | null;
}

export interface RetiredCleanupV1 {
  readonly version: 1;
  readonly marks: readonly RetiredCleanupMarkV1[];
}

export interface RetiredResourceMarking {
  readonly cleanup: RetiredCleanupV1;
  readonly attempt: number;
  readonly markedAt: string;
}

export type RetiredCleanupAttempt =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'failed'; readonly reason: string };

const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const markSchema = z
  .strictObject({
    kind: z.enum(RETIRED_RESOURCE_KINDS),
    id: z.string().regex(RESOURCE_ID),
    status: z.enum(RETIRED_CLEANUP_STATUSES),
    attempts: z.number().int().min(0),
    markedAt: isoTimestamp,
    nextAttemptAt: isoTimestamp.nullable(),
    reason: z.string().regex(REASON).nullable(),
  })
  .refine(
    (mark) =>
      (mark.status !== 'deleted' && mark.status !== 'deleted-retained') ||
      mark.nextAttemptAt === null,
    { message: 'a deleted resource is never due again' },
  )
  .refine((mark) => mark.status !== 'deleting' || mark.nextAttemptAt !== null, {
    message: 'a delete in flight is due again once it is stale',
  });

const cleanupSchema = z.strictObject({
  version: z.literal(1),
  marks: z.array(markSchema).max(MAX_RETIRED_CLEANUP_MARKS),
});

export type RetiredCleanupRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'marks'; readonly cleanup: RetiredCleanupV1 }
  | { readonly kind: 'unreadable' };

function progressObject(
  progress: Prisma.JsonValue | null,
): Prisma.JsonObject | null {
  if (typeof progress !== 'object' || progress === null) return null;
  if (Array.isArray(progress)) return null;
  return progress;
}

export function readRetiredCleanup(progress: unknown): RetiredCleanupRead {
  if (
    typeof progress !== 'object' ||
    progress === null ||
    Array.isArray(progress)
  ) {
    return { kind: 'none' };
  }
  const stored: unknown = Reflect.get(progress, 'retiredCleanup');
  if (stored === undefined || stored === null) return { kind: 'none' };
  const parsed = cleanupSchema.safeParse(stored);
  return parsed.success
    ? { kind: 'marks', cleanup: parsed.data }
    : { kind: 'unreadable' };
}

export function withRetiredCleanup(
  progress: Prisma.JsonValue | null,
  cleanup: RetiredCleanupV1,
): Prisma.InputJsonObject {
  return {
    ...progressObject(progress),
    retiredCleanup: {
      version: cleanup.version,
      marks: cleanup.marks.map((mark) => ({ ...mark })),
    },
  };
}

function markOf(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
): RetiredCleanupMarkV1 | undefined {
  return cleanup.marks.find(
    (mark) => mark.kind === resource.kind && mark.id === resource.id,
  );
}

export function retiredResourceMarked(
  row: {
    readonly provisioningProgress: unknown;
    readonly retiredCoreSandboxIds: readonly string[];
    readonly retiredCoreSessionIds: readonly string[];
  },
  resource: RetiredResource,
): boolean {
  const read = readRetiredCleanup(row.provisioningProgress);
  if (read.kind === 'none') return false;
  if (read.kind === 'unreadable') {
    return (
      resource.kind === 'sandbox'
        ? row.retiredCoreSandboxIds
        : row.retiredCoreSessionIds
    ).includes(resource.id);
  }
  return markOf(read.cleanup, resource) !== undefined;
}

export function retiredResourceDue(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  now: Date,
): boolean {
  if (!RESOURCE_ID.test(resource.id)) return false;
  const mark = markOf(cleanup, resource);
  if (mark === undefined || mark.status === 'deleted') return true;
  if (mark.status === 'deleted-retained') return false;
  return (
    mark.nextAttemptAt !== null &&
    Date.parse(mark.nextAttemptAt) <= now.getTime()
  );
}

export function markRetiredResource(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  now: Date,
): RetiredResourceMarking | null {
  const existing = markOf(cleanup, resource);
  let others = cleanup.marks.filter((mark) => mark !== existing);
  if (existing === undefined && others.length >= MAX_RETIRED_CLEANUP_MARKS) {
    const oldestDeleted = others.find((mark) => mark.status === 'deleted');
    if (oldestDeleted === undefined) return null;
    others = others.filter((mark) => mark !== oldestDeleted);
  }
  const attempts =
    existing === undefined || existing.status === 'deleted'
      ? 0
      : existing.attempts;
  const markedAt = now.toISOString();
  const mark: RetiredCleanupMarkV1 = {
    kind: resource.kind,
    id: resource.id,
    status: 'deleting',
    attempts,
    markedAt,
    nextAttemptAt: new Date(
      now.getTime() + RETIRED_CLEANUP_STALE_MS,
    ).toISOString(),
    reason: null,
  };
  return {
    cleanup: { version: 1, marks: [...others, mark] },
    attempt: attempts + 1,
    markedAt,
  };
}

function retryAfter(attempts: number, now: Date): string | null {
  if (attempts >= RETIRED_CLEANUP_MAX_ATTEMPTS) return null;
  const delay =
    RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ??
    RETRY_DELAYS_MS[0];
  return new Date(now.getTime() + delay).toISOString();
}

export function recordRetiredResourceAttempt(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  fence: { readonly attempt: number; readonly markedAt: string },
  outcome: RetiredCleanupAttempt,
  now: Date,
  options: { readonly retained?: boolean } = {},
): RetiredCleanupV1 | null {
  const found = markOf(cleanup, resource);
  if (
    found === undefined ||
    found.status !== 'deleting' ||
    found.markedAt !== fence.markedAt ||
    found.attempts + 1 !== fence.attempt
  ) {
    return null;
  }
  const existing: RetiredCleanupMarkV1 = { ...found, attempts: fence.attempt };
  const next: RetiredCleanupMarkV1 =
    outcome.kind === 'deleted'
      ? {
          ...existing,
          status: options.retained === true ? 'deleted-retained' : 'deleted',
          nextAttemptAt: null,
          reason: null,
        }
      : {
          ...existing,
          status: 'failed',
          nextAttemptAt: retryAfter(existing.attempts, now),
          reason: REASON.test(outcome.reason) ? outcome.reason : 'error',
        };
  return {
    version: 1,
    marks: cleanup.marks.map((mark) => (mark === found ? next : mark)),
  };
}

export const EMPTY_RETIRED_CLEANUP: RetiredCleanupV1 = {
  version: 1,
  marks: [],
};
