import { z } from 'zod';
import type { CloudWorktreeSetupStatus } from './cloud-worktree-contracts';
import { worktreeSetupStatusSchema } from './cloud-worktree-setup-status';
import { stableStringify } from '@canopy/protocol/plans';
import type { CloudWorktreeArchiveStep as PrismaCloudWorktreeArchiveStep } from '../../../generated/client';
import {
  CLOUD_WORKTREE_ERROR_CODES,
  isCoreGitBranchName,
  isGitBranchName,
  readCloudWorktreeErrorDetails,
  type CloudWorktreeArchiveBlockDto,
} from './cloud-worktree-contracts';
import {
  parseCloudWorktreeCheckpointReceipt,
  type CloudWorktreeCheckpointReceiptV1,
} from './cloud-worktree-spec';

export const CLOUD_WORKTREE_ARCHIVE_STEPS = [
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
  'TEARDOWN',
  'STOPPING',
] as const;

export type CloudWorktreeArchiveStep =
  (typeof CLOUD_WORKTREE_ARCHIVE_STEPS)[number];

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const ARCHIVE_STEPS_MATCH_PRISMA: Same<
  CloudWorktreeArchiveStep,
  PrismaCloudWorktreeArchiveStep
> = true;
void ARCHIVE_STEPS_MATCH_PRISMA;

export interface WorktreeJobGuard {
  readonly worktreeId: number;
  readonly leaseToken: string;
  readonly lifecycleRevision: number;
  readonly sandboxRevision: number;
  readonly coreSandboxId: string | null;
  readonly attempt: number;
}

export class WorktreeJobGuardError extends Error {
  constructor() {
    super('The worktree job guard no longer holds.');
    this.name = 'WorktreeJobGuardError';
  }
}

export function worktreeGitSessionIdempotencyKey(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  if (!Number.isSafeInteger(sandboxRevision) || sandboxRevision < 1) {
    throw new Error('A sandbox revision is a positive integer.');
  }
  return `worktree-git:${worktreeExternalId}:r${sandboxRevision}`;
}

export const WORKTREE_EXECUTION_CLAIM_KINDS = [
  'turn',
  'chat',
  'fork',
  'files',
  'terminal',
  'rename',
  'setup',
] as const;

export type WorktreeExecutionClaimKind =
  (typeof WORKTREE_EXECUTION_CLAIM_KINDS)[number];

export interface WorktreeExecutionClaim {
  readonly id: string;
  readonly kind: WorktreeExecutionClaimKind;
  readonly sandboxId: string;
  readonly lifecycleRevision: number;
  readonly idempotencyKey: string;
  readonly dispatchedAt: string | null;
}

export interface StoredWorktreeExecutionClaim extends WorktreeExecutionClaim {
  readonly admittedAt: string;
}

export const MAX_WORKTREE_EXECUTION_CLAIMS = 32;

export const WORKTREE_JOB_LEASE_MS = 60_000;

export const WORKTREE_EXECUTION_CLAIM_ABANDONED_MS = 10 * 60_000;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function identifier(maxLength: number): z.ZodType<string> {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !hasControlCharacter(value));
}

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());

const storedClaimSchema = z.strictObject({
  id: uuidSchema,
  kind: z.enum(WORKTREE_EXECUTION_CLAIM_KINDS),
  sandboxId: identifier(128),
  lifecycleRevision: z.number().int().min(0),
  idempotencyKey: identifier(256),
  dispatchedAt: isoTimestamp.nullable(),
  admittedAt: isoTimestamp,
});

const claimsSchema = z.strictObject({
  version: z.literal(1),
  claims: z
    .array(storedClaimSchema)
    .max(MAX_WORKTREE_EXECUTION_CLAIMS)
    .refine(
      (claims) =>
        new Set(claims.map((claim) => claim.id)).size === claims.length,
      { message: 'claim ids must be unique' },
    ),
});

export interface StoredWorktreeExecutionClaims {
  readonly version: 1;
  readonly claims: readonly StoredWorktreeExecutionClaim[];
}

export function parseWorktreeExecutionClaims(
  value: unknown,
): readonly StoredWorktreeExecutionClaim[] | null {
  if (value === null || value === undefined) return [];
  const parsed = claimsSchema.safeParse(value);
  return parsed.success ? parsed.data.claims : null;
}

export function toStoredWorktreeExecutionClaims(
  claims: readonly StoredWorktreeExecutionClaim[],
): StoredWorktreeExecutionClaims {
  return claimsSchema.parse({ version: 1, claims });
}

export const CLOUD_WORKTREE_ARCHIVE_INTENT_KINDS = [
  'git-session',
  'checkpoint',
  'teardown',
  'stop',
  'wake',
  'interrupt',
  'safety',
] as const;

export type CloudWorktreeArchiveIntentKind =
  (typeof CLOUD_WORKTREE_ARCHIVE_INTENT_KINDS)[number];

const ARCHIVE_BLOCK_CHOICES = ['retry', 'discard', 'cancel', 'wake'] as const;

export interface CloudWorktreeArchiveCheckpointProgress {
  readonly sub: number;
  readonly outcome?: 'CHECKPOINTED' | 'SKIPPED_BY_USER';
  readonly unknownRetried?: true;
}

export interface CloudWorktreeArchiveSample {
  readonly generation: string;
  readonly repositories: Readonly<
    Record<string, { readonly headSha: string; readonly branch: string | null }>
  >;
}

export interface CloudWorktreeArchiveProgressV1 {
  readonly version: 1;
  readonly attempt: number;
  readonly pendingIntent?: {
    readonly kind: CloudWorktreeArchiveIntentKind;
    readonly idempotencyKey: string;
  };
  readonly operationIds?: Readonly<Record<string, string>>;
  readonly teardownCommandId?: string;
  readonly gitSessionId?: string;
  readonly wakeConsent?: boolean;
  readonly block?: CloudWorktreeArchiveBlockDto;
  readonly safety?: {
    readonly fenceId: string;
    readonly providerSessionId: string;
    readonly sandboxId: string;
    readonly lfs?: 'absent' | 'objects-durable';
  };
  readonly origin?: {
    readonly lifecycleRevision: number;
    readonly sandboxRevision: number;
    readonly sandboxId: string | null;
  };
  readonly quiescedAt?: string;
  readonly sample?: CloudWorktreeArchiveSample;
  readonly checkpoints?: Readonly<
    Record<string, CloudWorktreeArchiveCheckpointProgress>
  >;
  readonly resamples?: number;
  readonly discarded?: true;
  readonly teardown?: {
    readonly outcome: 'SUCCEEDED' | 'SKIPPED' | 'WARNING';
    readonly reason?: string;
    readonly exitCode: number | null;
  };
  readonly cancelRequested?: true;
  readonly nextAttemptAt?: string;
}

const errorDetailsSchema = z
  .unknown()
  .refine(
    (value) =>
      value === null ||
      stableStringify(readCloudWorktreeErrorDetails(value)) ===
        stableStringify(value),
    { message: 'details must be allowlisted' },
  )
  .transform((value) => readCloudWorktreeErrorDetails(value));

const blockSchema = z.strictObject({
  code: z.enum(CLOUD_WORKTREE_ERROR_CODES),
  repositoryId: uuidSchema.nullable(),
  message: z.string().min(1).max(1024),
  retryable: z.boolean(),
  details: errorDetailsSchema,
  choices: z
    .array(z.enum(ARCHIVE_BLOCK_CHOICES))
    .max(ARCHIVE_BLOCK_CHOICES.length)
    .refine((choices) => new Set(choices).size === choices.length, {
      message: 'choices must be unique',
    }),
});

const archiveProgressSchema = z.strictObject({
  version: z.literal(1),
  attempt: z.number().int().min(1),
  pendingIntent: z
    .strictObject({
      kind: z.enum(CLOUD_WORKTREE_ARCHIVE_INTENT_KINDS),
      idempotencyKey: identifier(256),
    })
    .optional(),
  operationIds: z.record(uuidSchema, identifier(128)).optional(),
  teardownCommandId: identifier(128).optional(),
  gitSessionId: identifier(128).optional(),
  wakeConsent: z.boolean().optional(),
  block: blockSchema.optional(),
  safety: z
    .strictObject({
      fenceId: identifier(256),
      providerSessionId: identifier(256),
      sandboxId: identifier(128),
      lfs: z.enum(['absent', 'objects-durable']).optional(),
    })
    .optional(),
  origin: z
    .strictObject({
      lifecycleRevision: z.number().int().min(0),
      sandboxRevision: z.number().int().min(1),
      sandboxId: identifier(128).nullable(),
    })
    .optional(),
  quiescedAt: isoTimestamp.optional(),
  sample: z
    .strictObject({
      generation: identifier(256),
      repositories: z.record(
        uuidSchema,
        z.strictObject({
          headSha: z.string().regex(/^[0-9a-f]{40}$/),
          branch: identifier(255).nullable(),
        }),
      ),
    })
    .optional(),
  checkpoints: z
    .record(
      uuidSchema,
      z.strictObject({
        sub: z.number().int().min(1),
        outcome: z.enum(['CHECKPOINTED', 'SKIPPED_BY_USER']).optional(),
        unknownRetried: z.literal(true).optional(),
      }),
    )
    .optional(),
  resamples: z.number().int().min(0).optional(),
  discarded: z.literal(true).optional(),
  teardown: z
    .strictObject({
      outcome: z.enum(['SUCCEEDED', 'SKIPPED', 'WARNING']),
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9-]{0,63}$/)
        .optional(),
      exitCode: z.number().int().nullable(),
    })
    .optional(),
  cancelRequested: z.literal(true).optional(),
  nextAttemptAt: isoTimestamp.optional(),
});

export function parseCloudWorktreeArchiveProgress(
  value: unknown,
): CloudWorktreeArchiveProgressV1 | null {
  const parsed = archiveProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const CLOUD_WORKTREE_RECOVERY_SOURCES = [
  'checkpoint',
  'pushed-branch',
  'base',
] as const;

export type CloudWorktreeRecoverySourceKind =
  (typeof CLOUD_WORKTREE_RECOVERY_SOURCES)[number];

export interface CloudWorktreeRecoveryBase {
  readonly baseRef: string;
  readonly baseSha: string;
}

export type CloudWorktreeRecoverySourceV1 =
  | {
      readonly kind: 'checkpoint';
      readonly base: CloudWorktreeRecoveryBase;
      readonly receipts: Readonly<
        Record<string, CloudWorktreeCheckpointReceiptV1>
      >;
    }
  | {
      readonly kind: 'pushed-branch';
      readonly base: CloudWorktreeRecoveryBase;
    }
  | { readonly kind: 'base'; readonly base: CloudWorktreeRecoveryBase };

export interface CloudWorktreeRecoveryRepositorySource {
  readonly templateProjectId: string;
  readonly mountPath: string | null;
  readonly base: CloudWorktreeRecoveryBase;
  readonly receipt: CloudWorktreeCheckpointReceiptV1 | null;
}

export interface CloudWorktreeRecoverySourceV2 {
  readonly version: 2;
  readonly kind: CloudWorktreeRecoverySourceKind;
  readonly repositories: Readonly<
    Record<string, CloudWorktreeRecoveryRepositorySource>
  >;
}

export type CloudWorktreeRecoveryStoredSource =
  | CloudWorktreeRecoverySourceV1
  | CloudWorktreeRecoverySourceV2;

export function recoverySourceReceipt(
  source: CloudWorktreeRecoveryStoredSource,
  repositoryExternalId: string,
): CloudWorktreeCheckpointReceiptV1 | null {
  if (source.kind !== 'checkpoint') return null;
  if ('version' in source) {
    return source.repositories[repositoryExternalId]?.receipt ?? null;
  }
  return source.receipts[repositoryExternalId] ?? null;
}

export const CLOUD_WORKTREE_RECOVERY_INTENT_KINDS = [
  'create',
  'session',
  'restore',
  'ports',
] as const;

export type CloudWorktreeRecoveryIntentKind =
  (typeof CLOUD_WORKTREE_RECOVERY_INTENT_KINDS)[number];

export interface CloudWorktreeRecoveryCandidateV1 {
  readonly revision: number;
  readonly sandboxId?: string;
  readonly mounts?: Readonly<Record<string, string>>;
  readonly maintenanceSessionId?: string;
  readonly setup?: CloudWorktreeSetupStatus | null;
  readonly repositorySetups?: Readonly<
    Record<string, CloudWorktreeSetupStatus | null>
  >;
}

export interface CloudWorktreeRecoveryRestoreProgress {
  readonly sub: number;
  readonly operationId?: string;
  readonly outcome?: 'RESTORED';
}

export interface CloudWorktreeRecoveryObservation {
  readonly generation: string;
  readonly repositories: Readonly<
    Record<
      string,
      {
        readonly headSha: string;
        readonly branch: string | null;
        readonly upstream: string | null;
        readonly dirty: boolean;
      }
    >
  >;
}

export interface CloudWorktreeRecoveryProgressV1 {
  readonly version: 1;
  readonly attempt: number;
  readonly source: CloudWorktreeRecoveryStoredSource;
  readonly origin: {
    readonly lifecycleRevision: number;
    readonly sandboxRevision: number;
    readonly sandboxId: string | null;
  };
  readonly candidate: CloudWorktreeRecoveryCandidateV1;
  readonly pendingIntent?: {
    readonly kind: CloudWorktreeRecoveryIntentKind;
    readonly idempotencyKey: string;
  };
  readonly sample?: CloudWorktreeRecoveryObservation;
  readonly restores?: Readonly<
    Record<string, CloudWorktreeRecoveryRestoreProgress>
  >;
  readonly verified?: CloudWorktreeRecoveryObservation;
  readonly portsApplied?: true;
  readonly appliedHostPorts?: readonly number[] | null;
  readonly block?: CloudWorktreeArchiveBlockDto;
  readonly cancelRequested?: true;
  readonly cancelRequestedAt?: string;
  readonly nextAttemptAt?: string;
}

const RECOVERY_BLOCK_CHOICES = ['retry', 'cancel'] as const;

const recoveryBaseSchema = z.strictObject({
  baseRef: z.string().refine((value) => isGitBranchName(value)),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
});

const coreBranchSchema = z
  .string()
  .refine((value) => isCoreGitBranchName(value));

const receiptValueSchema = z.unknown().transform((value, context) => {
  const receipt = parseCloudWorktreeCheckpointReceipt(value);
  if (receipt === null) {
    context.addIssue({ code: 'custom', message: 'invalid receipt' });
    return z.NEVER;
  }
  return receipt;
});

const recoverySourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('checkpoint'),
    base: recoveryBaseSchema,
    receipts: z
      .record(uuidSchema, receiptValueSchema)
      .refine((receipts) => Object.keys(receipts).length > 0),
  }),
  z.strictObject({
    kind: z.literal('pushed-branch'),
    base: recoveryBaseSchema,
  }),
  z.strictObject({ kind: z.literal('base'), base: recoveryBaseSchema }),
]);

const recoverySourceV2Schema = z
  .strictObject({
    version: z.literal(2),
    kind: z.enum(CLOUD_WORKTREE_RECOVERY_SOURCES),
    repositories: z.record(
      uuidSchema,
      z.strictObject({
        templateProjectId: uuidSchema,
        mountPath: identifier(1024)
          .refine((value) => value.startsWith('/'))
          .nullable(),
        base: recoveryBaseSchema,
        receipt: z.union([z.null(), receiptValueSchema]),
      }),
    ),
  })
  .refine(({ kind, repositories }) => {
    const entries = Object.values(repositories);
    const paths = entries.map((entry) => entry.mountPath);
    return (
      entries.length > 0 &&
      entries.every(
        (entry) => (entry.receipt !== null) === (kind === 'checkpoint'),
      ) &&
      new Set(entries.map((entry) => entry.templateProjectId)).size ===
        entries.length &&
      (entries.length === 1 ||
        (paths.every((path) => path !== null) &&
          new Set(paths).size === paths.length))
    );
  });

const observationSchema = z.strictObject({
  generation: identifier(256),
  repositories: z.record(
    uuidSchema,
    z.strictObject({
      headSha: z.string().regex(/^[0-9a-f]{40}$/),
      branch: coreBranchSchema.nullable(),
      upstream: identifier(512).nullable(),
      dirty: z.boolean(),
    }),
  ),
});

const recoveryBlockSchema = z.strictObject({
  code: z.enum(CLOUD_WORKTREE_ERROR_CODES),
  repositoryId: uuidSchema.nullable(),
  message: z.string().min(1).max(1024),
  retryable: z.boolean(),
  details: errorDetailsSchema,
  choices: z
    .array(z.enum(RECOVERY_BLOCK_CHOICES))
    .min(1)
    .max(RECOVERY_BLOCK_CHOICES.length)
    .refine((choices) => new Set(choices).size === choices.length, {
      message: 'choices must be unique',
    }),
});

const recoveryProgressSchema = z.strictObject({
  version: z.literal(1),
  attempt: z.number().int().min(1),
  source: z.union([recoverySourceSchema, recoverySourceV2Schema]),
  origin: z.strictObject({
    lifecycleRevision: z.number().int().min(0),
    sandboxRevision: z.number().int().min(1),
    sandboxId: identifier(128).nullable(),
  }),
  candidate: z.strictObject({
    revision: z.number().int().min(2),
    sandboxId: identifier(128).optional(),
    mounts: z.record(uuidSchema, identifier(128)).optional(),
    maintenanceSessionId: identifier(128).optional(),
    setup: worktreeSetupStatusSchema.nullable().optional(),
    repositorySetups: z
      .record(uuidSchema, worktreeSetupStatusSchema.nullable())
      .optional(),
  }),
  pendingIntent: z
    .strictObject({
      kind: z.enum(CLOUD_WORKTREE_RECOVERY_INTENT_KINDS),
      idempotencyKey: identifier(256),
    })
    .optional(),
  sample: observationSchema.optional(),
  restores: z
    .record(
      uuidSchema,
      z.strictObject({
        sub: z.number().int().min(1),
        operationId: identifier(128).optional(),
        outcome: z.literal('RESTORED').optional(),
      }),
    )
    .optional(),
  verified: observationSchema.optional(),
  portsApplied: z.literal(true).optional(),
  appliedHostPorts: z
    .array(z.number().int().min(1).max(65_535))
    .max(64)
    .nullable()
    .optional(),
  block: recoveryBlockSchema.optional(),
  cancelRequested: z.literal(true).optional(),
  cancelRequestedAt: isoTimestamp.optional(),
  nextAttemptAt: isoTimestamp.optional(),
});

export function parseCloudWorktreeRecoveryProgress(
  value: unknown,
): CloudWorktreeRecoveryProgressV1 | null {
  const parsed = recoveryProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function cloudWorktreeRecoveryAdvancing(value: unknown): boolean {
  const progress = parseCloudWorktreeRecoveryProgress(value);
  return (
    progress !== null &&
    progress.block === undefined &&
    progress.cancelRequested !== true
  );
}

export function worktreeRecoverySessionIdempotencyKey(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  if (!Number.isSafeInteger(sandboxRevision) || sandboxRevision < 1) {
    throw new Error('A sandbox revision is a positive integer.');
  }
  return `worktree-recovery-git:${worktreeExternalId}:r${sandboxRevision}`;
}

export function worktreeChatContinuationKey(
  worktreeExternalId: string,
  sandboxRevision: number,
  chatExternalId: string,
): string {
  if (!Number.isSafeInteger(sandboxRevision) || sandboxRevision < 1) {
    throw new Error('A sandbox revision is a positive integer.');
  }
  return `worktree-recovery:${worktreeExternalId}:r${sandboxRevision}:${chatExternalId}`;
}
