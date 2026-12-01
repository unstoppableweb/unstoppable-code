// ---------------------------------------------------------------------------
// Cloud worktree job primitives (REG-3022). Server-only.
//
// Shapes the worktree store persists for its background jobs and admitted
// operations, shared by provisioning (A5), chat routing (A6) and the archive,
// recovery and purge jobs (C1–C5):
//
// - `WorktreeJobGuard`: what a job holding the per-worktree lease captured.
//   Every guarded write re-checks it under the worktree row lock, so a worker
//   whose lease was taken over, or whose worktree was restored, rebuilt or
//   re-archived since, cannot publish.
// - `WorktreeExecutionClaim`: one admitted user operation (turn, chat, fork,
//   file mutation, terminal mint, rename), persisted in
//   `cloud_worktrees.execution_claims` until it settles. The archive's
//   checkpoint and terminal writes refuse while any claim is unsettled (the
//   archive job first reaps claims abandoned past their expiry). A worktree
//   with the loss marker or a recovery admits none, and a rebuild starts only
//   once the claims admitted on the lost sandbox before the loss have settled
//   or lapsed (setup claims excepted): a send still in flight to the old
//   session would otherwise run again on the new one when resent (REG-3119).
// - `CloudWorktreeArchiveProgressV1`: the archive job's per-attempt progress
//   in `cloud_worktrees.archive_progress`. C2 extended it additively with
//   what the job reconciles after a crash or takeover: the revisions the
//   fence was raised at, the quiet sessions, the git sample the checkpoint is
//   pinned to, per-repository checkpoint sub-attempts and outcomes, the
//   explicit discard, the teardown and stop outcomes, a requested cancel and
//   a durable next-attempt time.
//
// - `CloudWorktreeRecoveryProgressV1` (C3): the rebuild's frozen source,
//   its candidate sandbox and maintenance session, the candidate's sampled
//   and verified checkout, per-repository restores and an explicit block or
//   cancel, in `cloud_worktrees.recovery_progress`.
//
// Parsers read persisted JSON and fail closed: null for any unknown key,
// version or malformed value; they never throw on bad input.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Archive steps
// ---------------------------------------------------------------------------

/** Mirrors the Prisma `CloudWorktreeArchiveStep` enum (checked below). */
export const CLOUD_WORKTREE_ARCHIVE_STEPS = [
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
  'TEARDOWN',
  'STOPPING',
] as const;

export type CloudWorktreeArchiveStep =
  (typeof CLOUD_WORKTREE_ARCHIVE_STEPS)[number];

// Compile-time proof that the list and the Prisma enum name the same steps.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const ARCHIVE_STEPS_MATCH_PRISMA: Same<
  CloudWorktreeArchiveStep,
  PrismaCloudWorktreeArchiveStep
> = true;
void ARCHIVE_STEPS_MATCH_PRISMA;

// ---------------------------------------------------------------------------
// Cross-task contracts
// ---------------------------------------------------------------------------

/**
 * What a job holding the worktree's lease captured when it acquired it.
 * `attempt` is the row's `archiveAttempt`: provisioning and recovery jobs
 * carry the value they read, so starting an archive also fences them.
 *
 * There is deliberately no "re-read my guard": a holder that itself changes a
 * guarded field derives its next guard from what it wrote (recording a
 * sandbox → `{ ...guard, coreSandboxId }`; a revision allocation returns the
 * new guard), so a change someone else committed is never silently adopted.
 */
export interface WorktreeJobGuard {
  readonly worktreeId: number;
  readonly leaseToken: string;
  readonly lifecycleRevision: number;
  readonly sandboxRevision: number;
  readonly coreSandboxId: string | null;
  readonly attempt: number;
}

/**
 * Thrown by `assertWorktreeJobGuardHeld` (store) when the row no longer
 * matches what the job captured: the lease was taken over, or the attempt,
 * sandbox, sandbox revision or lifecycle revision moved, or the worktree is
 * purged. The holder stops without publishing anything.
 */
export class WorktreeJobGuardError extends Error {
  constructor() {
    super('The worktree job guard no longer holds.');
    this.name = 'WorktreeJobGuardError';
  }
}

/**
 * The Core idempotency key of a worktree's git control session at one sandbox
 * revision: `worktree-git:<worktree externalId>:r<sandboxRevision>`. A pure
 * function of the row, so any worker (or a purge) can re-derive it and replay
 * or look up the session a lost response may have created.
 */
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

/**
 * A persisted claim: the contract plus when it was admitted, so a reconciler
 * can tell an abandoned claim (its handler died) from a running one.
 */
export interface StoredWorktreeExecutionClaim extends WorktreeExecutionClaim {
  /** ISO-8601 time the store admitted the claim. */
  readonly admittedAt: string;
}

/** In-flight operations one worktree may hold at once. */
export const MAX_WORKTREE_EXECUTION_CLAIMS = 32;

/**
 * The one per-worktree job lease (D10) that provisioning, the archive, the
 * recovery and the verification each hold, renewed at half its life.
 */
export const WORKTREE_JOB_LEASE_MS = 60_000;

/**
 * An execution claim admitted this long ago belongs to a handler that died
 * after admission: far beyond any request's own Core timeouts (a minute).
 * The archive's fence, the purge and the next admission reap it instead of
 * waiting on it forever.
 */
export const WORKTREE_EXECUTION_CLAIM_ABANDONED_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Shared value schemas
// ---------------------------------------------------------------------------

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A provider or Core identifier: bounded, non-empty, no control characters. */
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

// ---------------------------------------------------------------------------
// Execution claims
// ---------------------------------------------------------------------------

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

/**
 * Reads `cloud_worktrees.execution_claims`. A null column holds no claims.
 * Null (fail closed) for anything else the store did not write: callers
 * refuse new claims and keep the archive fence shut.
 */
export function parseWorktreeExecutionClaims(
  value: unknown,
): readonly StoredWorktreeExecutionClaim[] | null {
  if (value === null || value === undefined) return [];
  const parsed = claimsSchema.safeParse(value);
  return parsed.success ? parsed.data.claims : null;
}

/** The persisted envelope for `claims`; validated so a bad write throws. */
export function toStoredWorktreeExecutionClaims(
  claims: readonly StoredWorktreeExecutionClaim[],
): StoredWorktreeExecutionClaims {
  return claimsSchema.parse({ version: 1, claims });
}

// ---------------------------------------------------------------------------
// Archive progress
// ---------------------------------------------------------------------------

/** External work the archive job dispatched and must reconcile by key. */
export const CLOUD_WORKTREE_ARCHIVE_INTENT_KINDS = [
  'git-session',
  'checkpoint',
  'teardown',
  'stop',
  'wake',
  // C2: the fence's session interrupts, and the safety proof's acquire.
  'interrupt',
  'safety',
] as const;

export type CloudWorktreeArchiveIntentKind =
  (typeof CLOUD_WORKTREE_ARCHIVE_INTENT_KINDS)[number];

const ARCHIVE_BLOCK_CHOICES = ['retry', 'discard', 'cancel', 'wake'] as const;

/** One repository's checkpoint within an attempt (C2). */
export interface CloudWorktreeArchiveCheckpointProgress {
  /**
   * The `d<sub>` of its key `checkpoint:<worktree>:<attempt>:<repo>:d<sub>`:
   * a new sub is a new Core operation, taken only after the previous one is
   * settled (an unknown outcome's one retry, a re-sample after drift, a
   * receipt Core settled as a barrier).
   */
  readonly sub: number;
  /** This attempt's terminal decision for the repository. */
  readonly outcome?: 'CHECKPOINTED' | 'SKIPPED_BY_USER';
  /** The one new-key attempt after `GIT_OPERATION_OUTCOME_UNKNOWN` is spent. */
  readonly unknownRetried?: true;
}

/** The git state one attempt checkpoints, sampled at one generation (C2). */
export interface CloudWorktreeArchiveSample {
  /** The provider generation (`providerSessionId`) Core sampled at. */
  readonly generation: string;
  /** Per worktree repository (its externalId): HEAD and branch. */
  readonly repositories: Readonly<
    Record<string, { readonly headSha: string; readonly branch: string | null }>
  >;
}

export interface CloudWorktreeArchiveProgressV1 {
  readonly version: 1;
  /** The `archiveAttempt` this progress belongs to. */
  readonly attempt: number;
  /** Persisted before an external call so a takeover reconciles, not repeats. */
  readonly pendingIntent?: {
    readonly kind: CloudWorktreeArchiveIntentKind;
    readonly idempotencyKey: string;
  };
  /** Core git operation id per worktree repository (by its externalId). */
  readonly operationIds?: Readonly<Record<string, string>>;
  readonly teardownCommandId?: string;
  readonly gitSessionId?: string;
  /** The user allowed this attempt to wake a sleeping sandbox. */
  readonly wakeConsent?: boolean;
  readonly block?: CloudWorktreeArchiveBlockDto;
  /** The archive-safety fence (C0) this attempt checkpoints under. */
  readonly safety?: {
    readonly fenceId: string;
    readonly providerSessionId: string;
    readonly sandboxId: string;
    /** The LFS evidence the fence came with. */
    readonly lfs?: 'absent' | 'objects-durable';
  };
  /** C2: the lifecycle and sandbox revisions the fence was raised at. */
  readonly origin?: {
    readonly lifecycleRevision: number;
    readonly sandboxRevision: number;
    readonly sandboxId: string | null;
  };
  /** C2: every claim settled and every session quiet, at this ISO time. */
  readonly quiescedAt?: string;
  /** C2: what the checkpoint is pinned to. */
  readonly sample?: CloudWorktreeArchiveSample;
  /** C2: per worktree repository (its externalId). */
  readonly checkpoints?: Readonly<
    Record<string, CloudWorktreeArchiveCheckpointProgress>
  >;
  /** C2: re-samples after drift this attempt; bounded. */
  readonly resamples?: number;
  /** C2: the user discarded this attempt's unsaved changes. */
  readonly discarded?: true;
  /** C2: the teardown's terminal outcome; a warning does not stop the job. */
  readonly teardown?: {
    readonly outcome: 'SUCCEEDED' | 'SKIPPED' | 'WARNING';
    readonly reason?: string;
    readonly exitCode: number | null;
  };
  /** C2: the user asked to cancel; honored once operations settle. */
  readonly cancelRequested?: true;
  /** C2: a Core barrier answered busy; the job resumes no earlier than this. */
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

/** Reads `cloud_worktrees.archive_progress`; null for anything unreadable. */
export function parseCloudWorktreeArchiveProgress(
  value: unknown,
): CloudWorktreeArchiveProgressV1 | null {
  const parsed = archiveProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Recovery progress (C3)
// ---------------------------------------------------------------------------

/**
 * Where a rebuild restores the worktree from, chosen explicitly by the user
 * (never a silent fallback): the exact stored checkpoint receipt, a pushed
 * remote branch pinned once to its SHA, or the original frozen base.
 */
export const CLOUD_WORKTREE_RECOVERY_SOURCES = [
  'checkpoint',
  'pushed-branch',
  'base',
] as const;

export type CloudWorktreeRecoverySourceKind =
  (typeof CLOUD_WORKTREE_RECOVERY_SOURCES)[number];

/** The base a candidate sandbox is cut from: a branch name and a full SHA. */
export interface CloudWorktreeRecoveryBase {
  readonly baseRef: string;
  readonly baseSha: string;
}

/**
 * The immutable source of one recovery, frozen before any Core call. A
 * checkpoint source keeps each repository's exact stored receipt, including
 * its `sourceSandboxId` (which may name a retired sandbox), and the spec's
 * frozen base the candidate starts from; the restore never substitutes the
 * sandbox that was just lost.
 */
export type CloudWorktreeRecoverySourceV1 =
  | {
      readonly kind: 'checkpoint';
      readonly base: CloudWorktreeRecoveryBase;
      /** Per worktree repository (its externalId). */
      readonly receipts: Readonly<
        Record<string, CloudWorktreeCheckpointReceiptV1>
      >;
    }
  | {
      readonly kind: 'pushed-branch';
      /** The remote branch and the SHA it was pinned to, once. */
      readonly base: CloudWorktreeRecoveryBase;
    }
  | { readonly kind: 'base'; readonly base: CloudWorktreeRecoveryBase };

/** One repository's frozen recovery inputs in a version 2 source. */
export interface CloudWorktreeRecoveryRepositorySource {
  /** The template project its candidate mount is cut from (Core's override key). */
  readonly templateProjectId: string;
  /**
   * Its checkout path on the candidate, where its mount is found and
   * validated. Null only for a one-repository worktree: its single
   * `USER_OWNED` mount.
   */
  readonly mountPath: string | null;
  /** The base its candidate mount starts from. */
  readonly base: CloudWorktreeRecoveryBase;
  /** The exact stored receipt it restores; set exactly for a checkpoint source. */
  readonly receipt: CloudWorktreeCheckpointReceiptV1 | null;
}

/**
 * The immutable source of a recovery with one entry per worktree repository
 * (its externalId), each carrying its own base, checkpoint and checkout path
 * (REG-3023). Version 1 sources (one base for the worktree) stay readable.
 */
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

/** The receipt a stored source restores for one repository, either version. */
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

/** External work the recovery job dispatched and must reconcile by key. */
export const CLOUD_WORKTREE_RECOVERY_INTENT_KINDS = [
  'create',
  'session',
  'restore',
  'ports',
] as const;

export type CloudWorktreeRecoveryIntentKind =
  (typeof CLOUD_WORKTREE_RECOVERY_INTENT_KINDS)[number];

/** The candidate sandbox of one recovery attempt (`worktree:<id>:r<n>`). */
export interface CloudWorktreeRecoveryCandidateV1 {
  /** The sandbox revision allocated for it, monotonically. */
  readonly revision: number;
  /** Core's id, once the create answered. */
  readonly sandboxId?: string;
  /** The candidate's own mount per worktree repository: its git `repoId`. */
  readonly mounts?: Readonly<Record<string, string>>;
  /** The worktree-owned maintenance session attached to the candidate. */
  readonly maintenanceSessionId?: string;
  /** Sanitized result of this candidate's own setup, retained through cutover. */
  readonly setup?: CloudWorktreeSetupStatus | null;
  readonly repositorySetups?: Readonly<
    Record<string, CloudWorktreeSetupStatus | null>
  >;
}

/** One repository's restore on the candidate. */
export interface CloudWorktreeRecoveryRestoreProgress {
  /** The `d<sub>` of `restore:<id>:r<n>:<repo>:d<sub>`; only a barrier moves it. */
  readonly sub: number;
  readonly operationId?: string;
  readonly outcome?: 'RESTORED';
}

/** What the candidate's checkout was observed at, per repository. */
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

/**
 * `cloud_worktrees.recovery_progress` while a rebuild runs (D10: under the
 * one job lease). Non-null means a recovery owns the worktree; cleared only by
 * the cutover or the end of a cancel. Every Core call's intent is recorded
 * first, so a takeover reconciles the same key instead of repeating it.
 */
export interface CloudWorktreeRecoveryProgressV1 {
  readonly version: 1;
  /** 1 for the first candidate; an explicit retry starts the next. */
  readonly attempt: number;
  readonly source: CloudWorktreeRecoveryStoredSource;
  /** The worktree's sandbox and revisions when the recovery started. */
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
  /** The candidate's clean state the restore is pinned to. */
  readonly sample?: CloudWorktreeRecoveryObservation;
  /** Per worktree repository (checkpoint source only). */
  readonly restores?: Readonly<
    Record<string, CloudWorktreeRecoveryRestoreProgress>
  >;
  /** The verified checkout the cutover publishes. */
  readonly verified?: CloudWorktreeRecoveryObservation;
  /** The project's current host ports were applied to the candidate. */
  readonly portsApplied?: true;
  /**
   * The effective host ports applied (null: none). The cutover compares the
   * project's again under its lock, and re-applies on a change.
   */
  readonly appliedHostPorts?: readonly number[] | null;
  /** Waiting for the user's explicit choice (retry or cancel). */
  readonly block?: CloudWorktreeArchiveBlockDto;
  /** The user asked to cancel; honored once operations settle. */
  readonly cancelRequested?: true;
  /** Starts the bounded wait for an ambiguous create or session start to appear. */
  readonly cancelRequestedAt?: string;
  /** A Core barrier answered busy; resume no earlier than this. */
  readonly nextAttemptAt?: string;
}

const RECOVERY_BLOCK_CHOICES = ['retry', 'cancel'] as const;

const recoveryBaseSchema = z.strictObject({
  baseRef: z.string().refine((value) => isGitBranchName(value)),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
});

/** A branch Core reported: Core's own rules, nothing stricter. */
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
      // A checkpoint restores every repository's own receipt; any other
      // source restores none.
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

/**
 * Reads `cloud_worktrees.recovery_progress`; null for anything unreadable
 * (fail closed: a recovery whose progress does not parse publishes nothing).
 */
export function parseCloudWorktreeRecoveryProgress(
  value: unknown,
): CloudWorktreeRecoveryProgressV1 | null {
  const parsed = recoveryProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether a running rebuild moves on to its cutover by itself: not waiting
 * on the user's Retry or Cancel (`block`), not cancelling, and readable. A
 * send refused by any other rebuild would only wait for nothing (REG-3119).
 */
export function cloudWorktreeRecoveryAdvancing(value: unknown): boolean {
  const progress = parseCloudWorktreeRecoveryProgress(value);
  return (
    progress !== null &&
    progress.block === undefined &&
    progress.cancelRequested !== true
  );
}

/**
 * The Core idempotency key of a recovery candidate's maintenance session:
 * `worktree-recovery-git:<worktree externalId>:r<revision>`. Distinct from
 * the control session key (`worktree-git:`), so no other path can replay it
 * and adopt the candidate's session for the sandbox it replaces.
 */
export function worktreeRecoverySessionIdempotencyKey(
  worktreeExternalId: string,
  sandboxRevision: number,
): string {
  if (!Number.isSafeInteger(sandboxRevision) || sandboxRevision < 1) {
    throw new Error('A sandbox revision is a positive integer.');
  }
  return `worktree-recovery-git:${worktreeExternalId}:r${sandboxRevision}`;
}

/**
 * The Core idempotency key of one chat's replacement session after a
 * rebuild: `worktree-recovery:<worktree externalId>:r<revision>:<chat
 * externalId>`. Every concurrent request of the chat derives the same key, so
 * Core answers one session however many of them start it.
 */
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
