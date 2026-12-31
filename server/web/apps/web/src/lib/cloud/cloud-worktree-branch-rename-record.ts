import { z } from 'zod';
import { sanitizeBranchName } from '@canopy/protocol/worktree-branch-names';
import { Prisma } from '../../../generated/client';
import {
  isCoreGitBranchName,
  isGitBranchName,
} from './cloud-worktree-contracts';

export const BRANCH_RENAME_NAME_MAX_LENGTH = 60;
export const BRANCH_RENAME_MAX_ATTEMPTS = 5;
export const BRANCH_RENAME_SUFFIX_LENGTH = 4;
export const BRANCH_RENAME_EXPIRY_MS = 24 * 60 * 60_000;
export const BRANCH_RENAME_HARD_CEILING_MS = 2 * BRANCH_RENAME_EXPIRY_MS;
const MAX_BUSY = 1_000;
const BACKOFF_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  20 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
];
export const BRANCH_RENAME_GATE_WAIT_MS = 15 * 60_000;

const SUFFIX = new RegExp(`^[a-z0-9]{${BRANCH_RENAME_SUFFIX_LENGTH}}$`);
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface BranchRenameInFlightV1 {
  readonly key: string;
  readonly name: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  readonly repoId: string;
  readonly sandboxId: string;
  readonly sessionId: string;
  readonly operationId: string | null;
  readonly outcomeUnknown: boolean;
  readonly recordedAt: string;
}

export interface CloudWorktreePendingBranchRenameV1 {
  readonly version: 1;
  readonly name: string;
  readonly titleGeneration: number;
  readonly attempts: number;
  readonly busy: number;
  readonly lastCode: string | null;
  readonly requestedAt: string;
  readonly nextAttemptAt: string;
  readonly turnEndAttempted: boolean;
  readonly sequence: number;
  readonly suffix: string | null;
  readonly inFlight: BranchRenameInFlightV1 | null;
  readonly cancelled: boolean;
  readonly cancelledAt?: string;
}

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value));

const nameSchema = z
  .string()
  .max(BRANCH_RENAME_NAME_MAX_LENGTH)
  .refine((value) => isGitBranchName(value));

const inFlightSchema = z.strictObject({
  key: identifier,
  name: nameSchema,
  expectedBranch: z.string().refine((value) => isCoreGitBranchName(value)),
  expectedHeadSha: z.string().regex(COMMIT_SHA),
  repoId: identifier,
  sandboxId: identifier,
  sessionId: identifier,
  operationId: identifier.nullable(),
  outcomeUnknown: z.boolean(),
  recordedAt: isoTimestamp,
});

const recordSchema = z.strictObject({
  version: z.literal(1),
  name: nameSchema,
  titleGeneration: z.number().int().min(0),
  attempts: z.number().int().min(0).max(BRANCH_RENAME_MAX_ATTEMPTS),
  busy: z.number().int().min(0).max(MAX_BUSY).default(0),
  lastCode: z.string().max(64).nullable(),
  requestedAt: isoTimestamp,
  nextAttemptAt: isoTimestamp,
  turnEndAttempted: z.boolean().default(false),
  sequence: z.number().int().min(0),
  suffix: z.string().regex(SUFFIX).nullable(),
  inFlight: inFlightSchema.nullable(),
  cancelled: z.boolean(),
  cancelledAt: isoTimestamp.optional(),
});

const cancellationSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('cancelled'),
  cancelledAt: isoTimestamp,
});

export function branchRenameCancellationJson(
  cancelledAt: string,
): Prisma.InputJsonObject {
  return cancellationSchema.parse({
    version: 1,
    kind: 'cancelled',
    cancelledAt,
  });
}

export function readPendingBranchRename(
  value: unknown,
): CloudWorktreePendingBranchRenameV1 | 'unreadable' | null {
  if (value === null || value === undefined) return null;
  if (cancellationSchema.safeParse(value).success) return null;
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : 'unreadable';
}

export function pendingBranchRenameJson(
  record: CloudWorktreePendingBranchRenameV1,
): Prisma.InputJsonObject {
  const parsed = recordSchema.parse(record);
  return {
    ...parsed,
    inFlight: parsed.inFlight === null ? null : { ...parsed.inFlight },
  };
}

export function newPendingBranchRename(input: {
  readonly name: string;
  readonly titleGeneration: number;
  readonly now: Date;
}): CloudWorktreePendingBranchRenameV1 {
  const at = input.now.toISOString();
  return {
    version: 1,
    name: input.name,
    titleGeneration: input.titleGeneration,
    attempts: 0,
    busy: 0,
    lastCode: null,
    requestedAt: at,
    nextAttemptAt: at,
    turnEndAttempted: false,
    sequence: 0,
    suffix: null,
    inFlight: null,
    cancelled: false,
  };
}

function trimToLength(name: string, maxLength: number): string {
  return name.slice(0, maxLength).replace(/[-./]+$/, '');
}

export function deriveBranchRenameName(raw: string): string | null {
  const sanitized = sanitizeBranchName(raw);
  if (sanitized === null) return null;
  const name = trimToLength(sanitized, BRANCH_RENAME_NAME_MAX_LENGTH);
  return name.length > 0 && isGitBranchName(name) ? name : null;
}

export function branchRenameTarget(
  record: Pick<CloudWorktreePendingBranchRenameV1, 'name' | 'suffix'>,
): string | null {
  if (record.suffix === null) return record.name;
  const stem = trimToLength(
    record.name,
    BRANCH_RENAME_NAME_MAX_LENGTH - BRANCH_RENAME_SUFFIX_LENGTH - 1,
  );
  const name = `${stem}-${record.suffix}`;
  return stem.length > 0 && isGitBranchName(name) ? name : null;
}

export function branchRenameIdempotencyKey(
  repositoryExternalId: string,
  titleGeneration: number,
  sequence: number,
): string {
  const base = `rename:${repositoryExternalId}:${titleGeneration}`;
  return sequence === 0 ? base : `${base}:${sequence}`;
}

export function nextBusyCount(busy: number): number {
  return Math.min(MAX_BUSY, busy + 1);
}

export function branchRenameBackoffMs(attempts: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
}

export function branchRenameMayBeInFlight(value: unknown): boolean {
  const record = readPendingBranchRename(value);
  return (
    record === 'unreadable' || (record !== null && record.inFlight !== null)
  );
}

function cancelled(
  value: unknown,
  cancelledAt: string,
): Prisma.InputJsonObject {
  const record = readPendingBranchRename(value);
  if (record === null || record === 'unreadable' || record.inFlight === null) {
    return branchRenameCancellationJson(cancelledAt);
  }
  return pendingBranchRenameJson({ ...record, cancelled: true, cancelledAt });
}

export async function cancelPendingBranchRenamesLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
): Promise<void> {
  const repositories = await tx.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: worktreeId },
    select: { id: true, pendingBranchRename: true },
  });
  const cancelledAt = new Date().toISOString();
  for (const repository of repositories) {
    await tx.cloudWorktreeRepository.updateMany({
      where: { id: repository.id, cloudWorktreeId: worktreeId },
      data: {
        pendingBranchRename: cancelled(
          repository.pendingBranchRename,
          cancelledAt,
        ),
      },
    });
  }
}

export function observedBranchChangeData(
  repository: {
    readonly branchName: string;
    readonly branchNameLockedReason: string | null;
    readonly pendingBranchRename: unknown;
  },
  observedBranch: string | null,
): {
  readonly branchNameLockedReason?: string;
  readonly pendingBranchRename?: typeof Prisma.DbNull;
} {
  if (
    observedBranch === null ||
    observedBranch === repository.branchName ||
    branchRenameMayBeInFlight(repository.pendingBranchRename)
  ) {
    return {};
  }
  return {
    ...(repository.branchNameLockedReason === null
      ? { branchNameLockedReason: 'user-renamed' }
      : {}),
    pendingBranchRename: Prisma.DbNull,
  };
}
