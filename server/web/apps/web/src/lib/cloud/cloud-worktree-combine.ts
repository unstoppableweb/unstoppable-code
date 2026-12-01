// ---------------------------------------------------------------------------
// Add repository: the hosted combine of a cloud worktree (Task 5a).
// Server-only.
//
// One combine adds the repositories of other projects to a live worktree by
// moving the worktree (its sandbox, checkouts and chats stay) into a
// destination project that holds every repository. It runs as a durable
// journal (`CloudWorktreeCombine`, the move receipt) keyed by the client's
// operationId, advanced one step at a time by whoever holds its lease: the
// browser's start/status/cancel requests, or the usage-sync sweep.
//
//   CLAIMED            journal + barrier written; nothing else yet
//   DESTINATION_READY  destination frozen on its first resolution, then
//                      provisioned; the plan frozen; Core claimed
//   FENCED/MATERIALIZING  Core drains, wakes as fence owner, clones only
//                      the additions
//   VERIFIED           Core verified; the sandbox is stopped and fenced
//   PUBLISHED          COMMIT, in the same transaction as the move
//   FINALIZED          Core acknowledged the finalize; barrier cleared
//   CANCELLING/CANCELLED  CANCEL by compare-and-set; Core confirmed
//
// Rules:
// - Decision protocol (contract "Decision protocol"): two 32-byte secrets
//   live only in the journal; Core holds their digests. COMMIT is the move
//   transaction's own CAS (`decision IS NULL AND phase = VERIFIED AND
//   lease`), which also drops the cancel secret; CANCEL is a CAS on the
//   locked journal row that drops the commit secret. Exactly one wins; a DB
//   trigger keeps the decision immutable. After COMMIT a cancel answers the
//   committed destination; it can never undo the move.
// - Nothing infers a decision: a timeout, a lost answer or an unreachable
//   Core leaves the journal where it is and the next step replays the same
//   Core idempotency key or the saved secret. The sweep dispatches only a
//   saved decision (PUBLISHED -> finalize, CANCELLING -> cancel).
// - Every effect is journaled first; no DB lock is held across a GitHub or
//   Core call. Locks: workspaces ascending -> worktree -> journal -> chats
//   ascending. Every publication re-checks the lease token, the phase and
//   the undecided state; the COMMIT re-checks the owner (live organization
//   membership included: the destination's replay path skips it), the
//   GitHub connection, both projects, the worktree's revision, barrier,
//   lifecycle and execution claims.
// - The execution barrier (`CloudWorktree.activeCombineId`) is set at the
//   claim and cleared only once Core acknowledged the finalize or confirmed
//   the cancel; execution admission refuses `cloud-worktree-combining`.
// - Secrets and digests are never logged or answered.
// ---------------------------------------------------------------------------

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { stableStringify } from '@canopy/protocol/plans';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import {
  GitHubApiError,
  getRepositoryBranchHead,
  getUserRepository,
  getUserRepositoryById,
  listUserInstallationRepositories,
  listUserInstallations,
  createUserRepository,
} from '@/lib/github/app-client';
import {
  markGitHubCloudNeedsReauth,
  requireGitHubCloudAccess,
  requireGitHubCloudTarget,
} from '@/lib/github/cloud-connection';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import type { Prisma } from '../../../generated/client';
import { CloudNotFoundError } from './cloud-errors';
import { removeCloudItemGroupMemberLocked } from './cloud-item-group-store';
import {
  readCloudChildManifest,
  readCloudManifestSnapshot,
} from './cloud-manifest';
import { CloudRepositoryError } from './cloud-repository-errors';
import { liveOrganizationMembershipId } from './cloud-service';
import {
  liveCompositionCompatibilityKey,
  parseCloudWorkspaceCompositionSnapshot,
  provisionCompositionDestination,
  reauthorizeStoredRepositories,
  resolveCompositionDestination,
  type CloudWorkspaceCompositionDependencies,
  type CloudWorkspaceCompositionRefusal,
} from './cloud-workspace-composition';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  CLOUD_WORKTREE_COMBINE_FAILURE_RETRYABLE,
  CLOUD_WORKTREE_COMBINE_TRANSIENT_FAILURES,
  cloudWorktreeCombineStatusOf,
  isCloudWorktreeCombineFailureCode,
  type CloudWorktreeCombineFailureCode,
  type CloudWorktreeCombineOperationDto,
  type CloudWorktreeCombineStartRequest,
  type CloudWorktreeCombineStatus,
} from './cloud-worktree-combine-contracts';
import {
  SUPPORTED_SOURCE_LAYOUTS,
  additionMountPath,
  cloudWorktreeCombineSourceLayout,
} from './cloud-worktree-combine-layout';
import { isCloudWorktreeCombineEnabled } from './cloud-worktree-combine-policy';
import type { CloudWorktreeDto } from './cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_MOUNT_PATH,
  hashCloudWorktreeEffectiveSpec,
  parseCloudWorktreeEffectiveSpec,
} from './cloud-worktree-effective-spec';
import {
  CloudWorktreeError,
  CloudWorktreeParentMovedError,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import {
  WORKTREE_EXECUTION_CLAIM_ABANDONED_MS,
  parseWorktreeExecutionClaims,
} from './cloud-worktree-jobs';
import { assertWorktreeComputeFundable } from './cloud-worktree-funding';
import { toCloudWorktreeDto } from './cloud-worktree-projection';
import { parseCloudWorktreeSpec } from './cloud-worktree-spec';
import {
  lockCloudWorktree,
  readOwnedWorktreeRow,
} from './cloud-worktree-store';
import {
  aggregateRepositorySetup,
  projectRepositorySetup,
  projectWorktreeSetup,
} from './cloud-worktree-setup-status';
import { sanitizeSetupOutput } from './cloud-worktree-diagnostic';
import {
  CLOUD_PIPELINE_WATCHER_TRIGGER,
  moveCloudAgentWatchersWithChats,
} from '@/lib/agent-actions/cloud-watchers/service';

const log = loggerFor('cloud-worktree-combine');

/** A journal lease: one step's worth of work, renewed by taking it again. */
export const CLOUD_WORKTREE_COMBINE_LEASE_MS = 60_000;
/** When the sweep may dispatch a saved decision again after a failure. */
export const CLOUD_WORKTREE_COMBINE_RETRY_MS = 30_000;
/** Steps one request (or one sweep item) advances at most. */
const STEP_BUDGET = 8;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const CORE_MOUNT_ROOT = '/vercel/sandbox/';

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** Core's membership operation (Task 4); nothing else of the facade. */
export type CloudWorktreeCombineCorePort = Pick<
  CoreFacade,
  | 'claimSandboxMembershipOperation'
  | 'getSandboxMembershipOperation'
  | 'finalizeSandboxMembershipOperation'
  | 'cancelSandboxMembershipOperation'
  | 'retrySandboxMembershipOperation'
>;

export interface CloudWorktreeCombineDependencies {
  readonly core: CloudWorktreeCombineCorePort;
  /** Task 3's destination resolution and provisioning. */
  readonly composition: CloudWorkspaceCompositionDependencies;
  /** `CLOUD_WORKTREE_COMBINE_ENABLED`: consulted only for a new operationId. */
  readonly enabled: () => boolean;
  readonly now: () => Date;
  /** The worktree DTO an answer carries; null once it is gone. */
  readonly readWorktree: (
    userId: number,
    worktreeExternalId: string,
  ) => Promise<CloudWorktreeDto | null>;
}

export interface CloudWorktreeCombineAnswer {
  readonly operation: CloudWorktreeCombineOperationDto;
  readonly worktree: CloudWorktreeDto | null;
}

export interface CloudWorktreeCombineService {
  /** Starts (or resumes, for the same operationId and request) a combine. */
  start(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeCombineStartRequest,
  ): Promise<CloudWorktreeCombineAnswer>;
  /** Reads, and advances, the operation. */
  read(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
  ): Promise<CloudWorktreeCombineAnswer>;
  /**
   * Cancels an undecided operation; a committed one answers its destination.
   * With `expectedRevision`, an undecided journal at another revision is
   * `cloud-worktree-changed`, checked by the CANCEL's own compare-and-set.
   */
  cancel(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
    expectedRevision?: number,
  ): Promise<CloudWorktreeCombineAnswer>;
  /**
   * Retries a failed materialization of a saved operation (Core's retry of
   * the same frozen additions), then reads it. Any other state is just read.
   */
  retry(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
  ): Promise<CloudWorktreeCombineAnswer>;
  /**
   * The sweep: dispatches each due saved decision again, and advances each
   * due undecided combine that is not waiting for the user. Never throws.
   */
  reconcile(options?: {
    readonly limit?: number;
    /** No item starts after this (epoch ms). */
    readonly deadlineMs?: number;
  }): Promise<{ readonly attempted: number; readonly failed: number }>;
}

// ---------------------------------------------------------------------------
// Stored JSON (fail closed)
// ---------------------------------------------------------------------------

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());
const checkoutSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('new-branch'),
    newBranch: z.string().min(1),
    baseRef: z.string().min(1),
    baseSha: z.string().regex(COMMIT_SHA),
  }),
  z.strictObject({
    kind: z.literal('existing-branch'),
    branchName: z.string().min(1),
    baseRef: z.string().min(1),
    baseSha: z.string().regex(COMMIT_SHA),
  }),
]);

const validatedRequestSchema = z.strictObject({
  selectedWorkspaceIds: z.array(uuidSchema).min(1),
  expectedRevision: z.number().int().nonnegative(),
});

/** Frozen before the Core claim; V1 replays must retain their original body. */
const planSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  sandboxId: z.string().min(1),
  branch: z.string().min(1),
  /** The destination's frozen composition; COMMIT requires it unchanged. */
  destinationCompositionHash: z.string().regex(/^[0-9a-f]{64}$/),
  expectedMountIds: z.array(uuidSchema).min(1),
  retained: z
    .array(
      z.strictObject({
        worktreeRepositoryId: z.number().int().positive(),
        destinationRepositoryId: z.number().int().positive(),
        destinationRepositoryExternalId: uuidSchema,
        mountPath: z.string().regex(CLOUD_WORKTREE_MOUNT_PATH),
        ordinal: z.number().int().nonnegative(),
        coreRepoId: uuidSchema,
        coreProjectId: uuidSchema,
        templateProjectId: uuidSchema,
        checkout: checkoutSchema,
      }),
    )
    .min(1),
  additions: z
    .array(
      z.strictObject({
        destinationRepositoryId: z.number().int().positive(),
        destinationRepositoryExternalId: uuidSchema,
        mountPath: z.string().regex(CLOUD_WORKTREE_MOUNT_PATH),
        ordinal: z.number().int().nonnegative(),
        coreProjectId: uuidSchema,
        templateProjectId: uuidSchema,
        baseRef: z.string().min(1),
        baseSha: z.string().regex(COMMIT_SHA),
      }),
    )
    .min(1),
});
type CombinePlan = z.infer<typeof planSchema>;

/** CloudWorktreeCombineProgressV1: Core's last state and verified mounts. */
const progressSchema = z.strictObject({
  version: z.literal(1),
  coreState: z.string().min(1),
  additions: z.array(
    z.strictObject({
      mountId: uuidSchema,
      mountPath: z.string().regex(CLOUD_WORKTREE_MOUNT_PATH),
      headSha: z.string().regex(COMMIT_SHA),
    }),
  ),
});
type CombineProgress = z.infer<typeof progressSchema>;

function parsePlan(value: unknown): CombinePlan | null {
  const parsed = planSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseProgress(value: unknown): CombineProgress | null {
  const parsed = progressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function jsonOf(value: unknown): Prisma.InputJsonValue {
  const copy: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return copy;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 32 random bytes, base64url without padding (43 characters). */
function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** `base64url(sha256(<the decoded 32 bytes>))`: what Core stores. */
function digestOf(secret: string): string {
  return createHash('sha256')
    .update(Buffer.from(secret, 'base64url'))
    .digest('base64url');
}

function requestFingerprint(
  worktreeExternalId: string,
  request: CloudWorktreeCombineStartRequest,
): string {
  return sha256(
    stableStringify({
      worktreeExternalId,
      expectedRevision: request.expectedRevision,
      // The same set in another order is the same request: the journal
      // keeps the first request's order for the destination.
      selectedWorkspaceIds: [...request.selectedWorkspaceIds].sort(),
    }),
  );
}

// ---------------------------------------------------------------------------
// Source layouts
// ---------------------------------------------------------------------------

/** The worktree's checkouts in order, each at its own retained path. */
async function readRetainedMounts(worktreeId: number) {
  return prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: worktreeId },
    orderBy: [{ ordinal: 'asc' }, { id: 'asc' }],
    include: {
      cloudWorkspaceRepository: {
        select: {
          externalId: true,
          host: true,
          providerRepoId: true,
          subdirectoryName: true,
        },
      },
    },
  });
}

type RetainedMount = Awaited<ReturnType<typeof readRetainedMounts>>[number];

/**
 * The worktree's current mounts and ports: the effective spec an earlier
 * combine wrote, else the provisioning spec. Null when unreadable.
 */
function currentLayoutSpec(worktree: {
  readonly provisioningSpec: Prisma.JsonValue;
  readonly effectiveSpec: Prisma.JsonValue | null;
}) {
  return worktree.effectiveSpec === null
    ? parseCloudWorktreeSpec(worktree.provisioningSpec)
    : parseCloudWorktreeEffectiveSpec(worktree.effectiveSpec);
}

/**
 * Why a source can take no additions, checked before any destination is
 * resolved or created: a layout Core cannot append to, or a checkout whose
 * setup never completed (Core appends only to initialized mounts). Null when
 * it can.
 */
function sourceRefusal(
  worktree: {
    readonly provisioningProgress: unknown;
    readonly coreSandboxId: string | null;
    readonly sandboxRevision: number;
  },
  repositories: readonly RetainedMount[],
): CloudWorktreeCombineFailureCode | null {
  const layout = cloudWorktreeCombineSourceLayout(
    repositories.map(retainedPath),
  );
  if (!SUPPORTED_SOURCE_LAYOUTS.includes(layout)) {
    return 'cloud-worktree-combine-layout-unsupported';
  }
  const setup = projectWorktreeSetup(worktree);
  if (
    repositories.some((repository) => repository.checkoutState !== 'READY') ||
    (setup !== null && setup.status !== 'succeeded')
  ) {
    return 'cloud-worktree-combine-source-setup-incomplete';
  }
  return null;
}

function retainedPath(repository: {
  readonly mountPath: string | null;
  readonly cloudWorkspaceRepository: { readonly subdirectoryName: string };
}): string {
  return (
    repository.mountPath ?? repository.cloudWorkspaceRepository.subdirectoryName
  );
}

function coreIdempotencyKey(operationId: string): string {
  return `worktree-combine:${operationId}`;
}

// ---------------------------------------------------------------------------
// Journal rows
// ---------------------------------------------------------------------------

const JOURNAL_INCLUDE = {
  account: { select: { userId: true, coreContextAccountId: true } },
  worktree: { select: { externalId: true } },
} as const satisfies Prisma.CloudWorktreeCombineInclude;

type JournalRow = Prisma.CloudWorktreeCombineGetPayload<{
  include: typeof JOURNAL_INCLUDE;
}>;

function readJournal(id: number): Promise<JournalRow | null> {
  return prisma.cloudWorktreeCombine.findUnique({
    where: { id },
    include: JOURNAL_INCLUDE,
  });
}

/** The caller's journal of this worktree, or null when none exists. */
async function findOwnedJournal(
  userId: number,
  worktreeExternalId: string,
  operationId: string,
): Promise<JournalRow | null> {
  const row = await prisma.cloudWorktreeCombine.findUnique({
    where: { externalId: operationId.toLowerCase() },
    include: JOURNAL_INCLUDE,
  });
  if (row === null) return null;
  if (
    row.account.userId !== userId ||
    row.worktree.externalId !== worktreeExternalId.toLowerCase()
  ) {
    throw new CloudNotFoundError('combine not found');
  }
  return row;
}

async function ownedJournal(
  userId: number,
  worktreeExternalId: string,
  operationId: string,
): Promise<JournalRow> {
  const row = await findOwnedJournal(userId, worktreeExternalId, operationId);
  if (row === null) throw new CloudNotFoundError('combine not found');
  return row;
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

const REFUSAL_FAILURES: Readonly<
  Record<CloudWorkspaceCompositionRefusal, CloudWorktreeCombineFailureCode>
> = {
  'source-invalid': 'cloud-worktree-combine-source-invalid',
  'selection-invalid': 'cloud-worktree-combine-selection-invalid',
  'owner-unavailable': 'cloud-worktree-combine-owner-unavailable',
  'no-new-repository': 'cloud-worktree-combine-no-new-repository',
  'too-many-repositories': 'cloud-worktree-combine-too-many-repositories',
  'setup-unsupported': 'cloud-worktree-combine-setup-unsupported',
  'idempotency-conflict': 'cloud-worktree-combine-selection-invalid',
};

/**
 * Provider answers that pass on their own (an outage, a rate limit, a
 * pending adoption, a setup still running): the combine waits and the sweep
 * retries it. Every other GitHub or repository code needs the user.
 */
const TRANSIENT_PROVIDER_CODES: ReadonlySet<string> = new Set([
  'github-unavailable',
  'github-rate-limited',
  'github-cloud-adoption-pending',
  'cloud-repository-provisioning-in-progress',
]);

/** A typed failure an effect threw, or null for anything unclassified. */
function thrownFailure(error: unknown): CloudWorktreeCombineFailureCode | null {
  if (
    isGitHubCloudConnectionError(error) ||
    error instanceof CloudRepositoryError
  ) {
    return TRANSIENT_PROVIDER_CODES.has(error.code)
      ? 'cloud-worktree-combine-provider-unavailable'
      : 'cloud-worktree-combine-repository-access';
  }
  if (error instanceof CloudNotFoundError) {
    return 'cloud-worktree-combine-source-invalid';
  }
  if (error instanceof CoreApiError || error instanceof GitHubApiError) {
    return 'cloud-worktree-combine-provider-unavailable';
  }
  return null;
}

/**
 * A Core claim refusal. Core refuses before any effect (no row, no fence),
 * so a permanent one is cancelled; a transient one waits.
 */
function claimFailure(error: unknown): {
  readonly code: CloudWorktreeCombineFailureCode;
  readonly permanent: boolean;
} {
  if (!(error instanceof CoreApiError)) {
    return {
      code: 'cloud-worktree-combine-provider-unavailable',
      permanent: false,
    };
  }
  switch (error.code) {
    case 'ARCHIVE_FENCE_HELD':
      return { code: 'cloud-worktree-combine-active-work', permanent: false };
    case 'SANDBOX_MEMBERSHIP_LAYOUT_UNSUPPORTED':
      return {
        code: 'cloud-worktree-combine-layout-unsupported',
        permanent: true,
      };
    case 'SANDBOX_MEMBERSHIP_PATH_COLLISION':
      return { code: 'cloud-worktree-combine-path-conflict', permanent: true };
    case 'SANDBOX_MEMBERSHIP_DUPLICATE_REPOSITORY':
      return {
        code: 'cloud-worktree-combine-selection-invalid',
        permanent: true,
      };
    case 'SANDBOX_MEMBERSHIP_CHANGED':
    case 'IDEMPOTENCY_KEY_REUSED':
      return { code: 'cloud-worktree-changed', permanent: true };
    case 'SANDBOX_RECOVERY_NEEDED':
    case 'SANDBOX_MATERIALIZATION_FAILED':
    case 'SANDBOX_DELETE_PENDING':
      return { code: 'cloud-worktree-combine-source-invalid', permanent: true };
    default:
      return error.status === 400 || error.status === 404
        ? { code: 'cloud-worktree-combine-source-invalid', permanent: true }
        : {
            code: 'cloud-worktree-combine-provider-unavailable',
            permanent: false,
          };
  }
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

function statusOf(row: JournalRow): CloudWorktreeCombineStatus {
  return cloudWorktreeCombineStatusOf(row);
}

function operationDto(
  row: JournalRow,
  override?: CloudWorktreeCombineFailureCode,
): CloudWorktreeCombineOperationDto {
  const code = override ?? row.errorCode;
  return {
    id: row.externalId,
    status: statusOf(row),
    phase: row.phase.toLowerCase(),
    revision: row.revision,
    destination:
      row.decision === 'COMMIT' && row.destinationWorkspaceExternalId !== null
        ? {
            projectId: row.destinationWorkspaceExternalId,
            worktreeId: row.worktree.externalId,
            created: row.createdDestination,
          }
        : null,
    failure:
      code !== null && isCloudWorktreeCombineFailureCode(code)
        ? { code, retryable: CLOUD_WORKTREE_COMBINE_FAILURE_RETRYABLE[code] }
        : null,
  };
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export function createCloudWorktreeCombineService(
  deps: CloudWorktreeCombineDependencies,
): CloudWorktreeCombineService {
  // -------------------------------------------------------------------------
  // Leases and guarded writes
  // -------------------------------------------------------------------------

  async function acquireLease(id: number): Promise<string | null> {
    const now = deps.now();
    const token = randomUUID();
    const taken = await prisma.cloudWorktreeCombine.updateMany({
      where: {
        id,
        OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: now } }],
      },
      data: {
        leaseToken: token,
        leaseExpiresAt: new Date(
          now.getTime() + CLOUD_WORKTREE_COMBINE_LEASE_MS,
        ),
      },
    });
    return taken.count === 1 ? token : null;
  }

  async function releaseLease(id: number, token: string): Promise<void> {
    await prisma.cloudWorktreeCombine.updateMany({
      where: { id, leaseToken: token },
      data: { leaseToken: null, leaseExpiresAt: null },
    });
  }

  /** An undecided step's publication: lease, phase and no decision yet. */
  async function publishUndecided(
    row: JournalRow,
    token: string,
    data: Prisma.CloudWorktreeCombineUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const published = await prisma.cloudWorktreeCombine.updateMany({
      where: {
        id: row.id,
        leaseToken: token,
        phase: row.phase,
        decision: null,
      },
      data: { errorCode: null, ...data, revision: { increment: 1 } },
    });
    return published.count === 1;
  }

  /** Records the step's failure for the decision the row still has. */
  async function recordFailure(
    row: JournalRow,
    token: string,
    code: CloudWorktreeCombineFailureCode,
  ): Promise<void> {
    const now = deps.now();
    await prisma.cloudWorktreeCombine.updateMany({
      where: {
        id: row.id,
        leaseToken: token,
        phase: row.phase,
        decision: row.decision,
      },
      data: {
        errorCode: code,
        // The sweep's backoff, decided or not: a failing step waits its turn.
        nextAttemptAt: new Date(
          now.getTime() + CLOUD_WORKTREE_COMBINE_RETRY_MS,
        ),
        ...(row.errorCode === code ? {} : { revision: { increment: 1 } }),
      },
    });
  }

  /**
   * After the sweep visits an undecided combine, it waits its backoff unless
   * its step already set one. A combine that keeps failing, throwing or
   * waiting on Core cannot keep the sweep's turn from newer ones.
   */
  async function deferUndecided(id: number): Promise<void> {
    const now = deps.now();
    await prisma.cloudWorktreeCombine.updateMany({
      where: {
        id,
        decision: null,
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: now } }] },
        ],
      },
      data: {
        nextAttemptAt: new Date(
          now.getTime() + CLOUD_WORKTREE_COMBINE_RETRY_MS,
        ),
      },
    });
  }

  /**
   * CANCEL, the compare-and-set that excludes the COMMIT: on the locked
   * journal row, only while undecided. Drops the commit secret, so no
   * finalize is expressible afterwards. No lease needed: a racing COMMIT
   * holds the same row lock inside its transaction.
   */
  async function decideCancel(
    id: number,
    code: CloudWorktreeCombineFailureCode | null,
    expectedRevision?: number,
  ): Promise<boolean> {
    const now = deps.now();
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM cloud_worktree_combines WHERE id = ${id} FOR UPDATE`;
      const decided = await tx.cloudWorktreeCombine.updateMany({
        where: {
          id,
          decision: null,
          ...(expectedRevision === undefined
            ? {}
            : { revision: expectedRevision }),
        },
        data: {
          decision: 'CANCEL',
          phase: 'CANCELLING',
          decidedAt: now,
          commitSecret: null,
          errorCode: code,
          nextAttemptAt: now,
          revision: { increment: 1 },
        },
      });
      return decided.count === 1;
    });
  }

  /** Clears the barrier once the decision is acknowledged by Core. */
  async function finish(
    row: JournalRow,
    token: string,
    terminal: 'FINALIZED' | 'CANCELLED',
  ): Promise<void> {
    const now = deps.now();
    await prisma.$transaction(async (tx) => {
      await lockCloudWorktree(tx, row.worktreeId, null);
      const finished = await tx.cloudWorktreeCombine.updateMany({
        where: {
          id: row.id,
          leaseToken: token,
          phase: terminal === 'FINALIZED' ? 'PUBLISHED' : 'CANCELLING',
        },
        data:
          terminal === 'FINALIZED'
            ? {
                phase: 'FINALIZED',
                finalizedAt: now,
                commitSecret: null,
                errorCode: null,
                nextAttemptAt: null,
                revision: { increment: 1 },
              }
            : {
                phase: 'CANCELLED',
                cancelledAt: now,
                cancelSecret: null,
                nextAttemptAt: null,
                revision: { increment: 1 },
              },
      });
      if (finished.count !== 1) return;
      await tx.cloudWorktree.updateMany({
        where: { id: row.worktreeId, activeCombineId: row.id },
        data: { activeCombineId: null, revision: { increment: 1 } },
      });
    });
  }

  function coreAccount(row: JournalRow): string {
    return row.account.coreContextAccountId;
  }

  // -------------------------------------------------------------------------
  // Steps. Each returns whether the next step may run in this request.
  // -------------------------------------------------------------------------

  type Step = 'continue' | 'stop';

  function readRequest(row: JournalRow): {
    readonly selectedWorkspaceIds: readonly string[];
  } {
    const parsed = validatedRequestSchema.safeParse(row.validatedRequest);
    if (!parsed.success) throw new Error('Combine request is unreadable.');
    return parsed.data;
  }

  /** CLAIMED: resolve the destination once and freeze it. */
  async function resolveDestination(
    row: JournalRow,
    token: string,
  ): Promise<Step> {
    const { selectedWorkspaceIds } = readRequest(row);
    // The source is checked before any destination is resolved or created:
    // a refused one leaves nothing behind.
    const worktree = await prisma.cloudWorktree.findUnique({
      where: { id: row.worktreeId },
      select: {
        provisioningProgress: true,
        coreSandboxId: true,
        sandboxRevision: true,
      },
    });
    const refusal =
      worktree === null
        ? 'cloud-worktree-combine-source-invalid'
        : sourceRefusal(worktree, await readRetainedMounts(row.worktreeId));
    if (refusal !== null) {
      await decideCancel(row.id, refusal);
      return 'continue';
    }
    let resolution;
    try {
      resolution = await resolveCompositionDestination(deps.composition, {
        userId: row.account.userId,
        reservationKey: row.externalId,
        sourceWorkspaceExternalId: row.sourceWorkspaceExternalId,
        selectedWorkspaceExternalIds: selectedWorkspaceIds,
      });
    } catch (error) {
      const code = thrownFailure(error);
      if (code === null) throw error;
      await recordFailure(row, token, code);
      return 'stop';
    }
    if (resolution.kind === 'refused') {
      await decideCancel(row.id, REFUSAL_FAILURES[resolution.reason]);
      return 'continue';
    }
    const destination = await prisma.cloudWorkspace.findFirst({
      where: {
        externalId: resolution.workspaceExternalId,
        accountId: row.accountId,
      },
      select: { id: true },
    });
    if (destination === null) {
      await recordFailure(row, token, 'cloud-worktree-combine-source-invalid');
      return 'stop';
    }
    await publishUndecided(row, token, {
      phase: 'DESTINATION_READY',
      destinationWorkspaceId: destination.id,
      destinationWorkspaceExternalId: resolution.workspaceExternalId,
      createdDestination:
        resolution.disposition === 'reserved' ||
        resolution.disposition === 'replayed',
      destinationCompatibilityKey: resolution.compatibilityKey,
      authorizationGeneration: resolution.authorizationGeneration,
    });
    return 'continue';
  }

  type PlanResult =
    | { readonly ok: true; readonly plan: CombinePlan }
    | {
        readonly ok: false;
        readonly code: CloudWorktreeCombineFailureCode;
        readonly permanent: boolean;
      };

  function refusedPlan(
    code: CloudWorktreeCombineFailureCode,
    permanent = true,
  ): PlanResult {
    return { ok: false, code, permanent };
  }

  /**
   * The frozen plan: every current checkout retained in its own layout and
   * rebound to the destination row of the same repository, and the
   * destination's other rows added on the worktree's branch from their
   * default branch's current head (read with the user's own token).
   */
  async function buildPlan(row: JournalRow): Promise<PlanResult> {
    const worktree = await prisma.cloudWorktree.findUnique({
      where: { id: row.worktreeId },
    });
    const repositories = await readRetainedMounts(row.worktreeId);
    const spec = worktree === null ? null : currentLayoutSpec(worktree);
    if (
      worktree === null ||
      spec === null ||
      worktree.coreSandboxId === null ||
      worktree.cloudWorkspaceId !== row.sourceWorkspaceId ||
      repositories.length === 0
    ) {
      return refusedPlan('cloud-worktree-combine-source-invalid');
    }
    const refusal = sourceRefusal(worktree, repositories);
    if (refusal !== null) return refusedPlan(refusal);
    const layout = cloudWorktreeCombineSourceLayout(
      repositories.map(retainedPath),
    );
    const destination = await prisma.cloudWorkspace.findUnique({
      where: { id: row.destinationWorkspaceId ?? -1 },
      select: { compositionHash: true, compositionSnapshot: true },
    });
    const snapshot =
      destination === null
        ? null
        : parseCloudWorkspaceCompositionSnapshot(
            destination.compositionSnapshot,
          );
    if (destination?.compositionHash == null || snapshot === null) {
      return refusedPlan('cloud-worktree-combine-source-invalid');
    }
    const destinationRows = await prisma.cloudWorkspaceRepository.findMany({
      where: { cloudWorkspaceId: row.destinationWorkspaceId ?? -1 },
      orderBy: { ordinal: 'asc' },
    });
    const identity = (host: string, providerRepoId: string): string =>
      `${host.toLowerCase()}:${providerRepoId}`;
    const retained: CombinePlan['retained'][number][] = [];
    for (const [ordinal, repository] of repositories.entries()) {
      const project = repository.cloudWorkspaceRepository;
      const target = destinationRows.find(
        (candidate) =>
          identity(candidate.host, candidate.providerRepoId) ===
          identity(project.host, project.providerRepoId),
      );
      const mount = spec.mounts.find(
        (candidate) =>
          candidate.workspaceRepositoryExternalId === project.externalId,
      );
      const mountPath = retainedPath(repository);
      if (
        target === undefined ||
        mount === undefined ||
        repository.coreRepoId === null ||
        target.coreProjectId === null
      ) {
        return refusedPlan('cloud-worktree-combine-source-invalid');
      }
      retained.push({
        worktreeRepositoryId: repository.id,
        destinationRepositoryId: target.id,
        destinationRepositoryExternalId: target.externalId,
        mountPath,
        ordinal,
        coreRepoId: repository.coreRepoId,
        coreProjectId: target.coreProjectId,
        templateProjectId: mount.templateProjectId,
        checkout: { ...mount.checkout },
      });
    }
    const branch = repositories[0].branchName;
    const added = destinationRows.filter(
      (candidate) =>
        !retained.some((kept) => kept.destinationRepositoryId === candidate.id),
    );
    if (added.length === 0) {
      return refusedPlan('cloud-worktree-combine-no-new-repository');
    }
    const usedPaths = new Set(retained.map((kept) => kept.mountPath));
    let access;
    try {
      access = await deps.composition.connection.requireGitHubCloudAccess(
        row.account.userId,
      );
    } catch (error) {
      const code = thrownFailure(error);
      if (code === null) throw error;
      return refusedPlan(code, false);
    }
    const additions: CombinePlan['additions'][number][] = [];
    for (const repository of added) {
      const mountPath = additionMountPath(layout, repository, usedPaths);
      if (mountPath === null) {
        return refusedPlan('cloud-worktree-combine-path-conflict');
      }
      if (
        repository.coreProjectId === null ||
        repository.coreMountId === null
      ) {
        return refusedPlan('cloud-worktree-combine-source-invalid');
      }
      let head;
      let taken;
      try {
        head = await deps.composition.github.getBranchHead(
          access.accessToken,
          repository.ownerLogin,
          repository.repoName,
          repository.defaultBranch,
        );
        taken = await deps.composition.github.getBranchHead(
          access.accessToken,
          repository.ownerLogin,
          repository.repoName,
          branch,
        );
      } catch (error) {
        const code = thrownFailure(error);
        if (code === null) throw error;
        return refusedPlan(code, false);
      }
      // The worktree's branch must be new in every added repository.
      if (head === null || !COMMIT_SHA.test(head.commitSha) || taken !== null) {
        return refusedPlan('cloud-worktree-combine-selection-invalid');
      }
      usedPaths.add(mountPath);
      additions.push({
        destinationRepositoryId: repository.id,
        destinationRepositoryExternalId: repository.externalId,
        mountPath,
        ordinal: retained.length + additions.length,
        coreProjectId: repository.coreProjectId,
        templateProjectId: repository.coreMountId,
        baseRef: repository.defaultBranch,
        baseSha: head.commitSha,
      });
    }
    return {
      ok: true,
      plan: {
        version: 2,
        sandboxId: worktree.coreSandboxId,
        branch,
        destinationCompositionHash: destination.compositionHash,
        expectedMountIds: retained.map((kept) => kept.coreRepoId),
        retained,
        additions,
      },
    };
  }

  /** Execution claims a handler still holds (abandoned ones excluded). */
  async function hasLiveExecution(worktreeId: number): Promise<boolean> {
    const row = await prisma.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { executionClaims: true },
    });
    const claims = parseWorktreeExecutionClaims(row?.executionClaims ?? null);
    if (claims === null) return true;
    const abandonedBefore =
      deps.now().getTime() - WORKTREE_EXECUTION_CLAIM_ABANDONED_MS;
    return claims.some(
      (claim) => Date.parse(claim.admittedAt) > abandonedBefore,
    );
  }

  function claimBody(row: JournalRow, plan: CombinePlan) {
    return {
      idempotencyKey: coreIdempotencyKey(row.externalId),
      expectedMountIds: plan.expectedMountIds,
      additions: plan.additions.map((addition) => ({
        projectId: addition.coreProjectId,
        ...(plan.version === 2
          ? { templateProjectId: addition.templateProjectId }
          : {}),
        mountPath: `${CORE_MOUNT_ROOT}${addition.mountPath}`,
        checkout: {
          newBranch: plan.branch,
          baseRef: addition.baseRef,
          baseSha: addition.baseSha,
        },
      })),
      commitDigest: row.commitDigest,
      cancelDigest: row.cancelDigest,
    };
  }

  /** DESTINATION_READY: provision, freeze the plan, drain, claim Core. */
  async function claimCore(row: JournalRow, token: string): Promise<Step> {
    const destination = row.destinationWorkspaceExternalId;
    if (destination === null) throw new Error('Combine has no destination.');
    const plan = parsePlan(row.plan);
    if (plan === null) {
      // A plan is frozen only after the destination is provisioned, so a
      // pass with one (waiting on work, or dispatching) never re-provisions.
      try {
        await provisionCompositionDestination(deps.composition, {
          userId: row.account.userId,
          workspaceExternalId: destination,
        });
      } catch (error) {
        const code = thrownFailure(error);
        if (code === null) throw error;
        await recordFailure(row, token, code);
        return 'stop';
      }
      const built = await buildPlan(row);
      if (!built.ok) {
        if (built.permanent) {
          await decideCancel(row.id, built.code);
          return 'continue';
        }
        await recordFailure(row, token, built.code);
        return 'stop';
      }
      await publishUndecided(row, token, {
        plan: jsonOf(built.plan),
        planHash: sha256(stableStringify(built.plan)),
      });
      return 'continue';
    }
    if (await hasLiveExecution(row.worktreeId)) {
      await recordFailure(row, token, 'cloud-worktree-combine-active-work');
      return 'stop';
    }
    // Core clones the planned repositories on this claim: prove access first,
    // so a refused claim is never journaled as dispatched (cancel skips Core).
    const authorized = await authorize(row);
    if (!authorized.ok) {
      await recordFailure(row, token, authorized.code);
      return 'stop';
    }
    if (row.coreClaimDispatchedAt === null) {
      // Journaled before the effect: a claim may exist without its answer.
      await publishUndecided(row, token, { coreClaimDispatchedAt: deps.now() });
      return 'continue';
    }
    let operation;
    try {
      operation = await deps.core.claimSandboxMembershipOperation(
        coreAccount(row),
        plan.sandboxId,
        claimBody(row, plan),
      );
    } catch (error) {
      const failure = claimFailure(error);
      if (failure.permanent) {
        await decideCancel(row.id, failure.code);
        return 'continue';
      }
      await recordFailure(row, token, failure.code);
      return 'stop';
    }
    await publishUndecided(row, token, {
      phase: 'FENCED',
      coreOperationId: operation.id,
      progress: jsonOf({
        version: 1,
        coreState: operation.state,
        additions: [],
      }),
    });
    return 'continue';
  }

  /** FENCED / MATERIALIZING: read (and so advance) Core's operation. */
  async function observe(row: JournalRow, token: string): Promise<Step> {
    const plan = parsePlan(row.plan);
    if (plan === null || row.coreOperationId === null) {
      throw new Error('Combine journal is unreadable.');
    }
    let operation;
    try {
      operation = await deps.core.getSandboxMembershipOperation(
        coreAccount(row),
        plan.sandboxId,
        row.coreOperationId,
      );
    } catch (error) {
      if (!(error instanceof CoreApiError)) throw error;
      await recordFailure(
        row,
        token,
        'cloud-worktree-combine-provider-unavailable',
      );
      return 'stop';
    }
    const progress = (additions: CombineProgress['additions']) =>
      jsonOf({ version: 1, coreState: operation.state, additions });
    switch (operation.state) {
      case 'DRAINING':
      case 'MATERIALIZING':
        if (row.phase !== 'MATERIALIZING' || row.errorCode !== null) {
          await publishUndecided(row, token, {
            phase: 'MATERIALIZING',
            progress: progress([]),
          });
        }
        return 'stop';
      case 'MATERIALIZATION_FAILED': {
        if (row.phase !== 'MATERIALIZING') {
          await publishUndecided(row, token, {
            phase: 'MATERIALIZING',
            progress: progress([]),
          });
          return 'continue';
        }
        await recordFailure(
          row,
          token,
          operation.error?.code === 'SANDBOX_MEMBERSHIP_PATH_OCCUPIED'
            ? 'cloud-worktree-combine-path-conflict'
            : 'cloud-worktree-combine-materialization-failed',
        );
        return 'stop';
      }
      case 'VERIFIED': {
        const verified: CombineProgress['additions'][number][] = [];
        for (const addition of plan.additions) {
          const reported = operation.additions.find(
            (candidate) =>
              candidate.mountPath === `${CORE_MOUNT_ROOT}${addition.mountPath}`,
          );
          if (
            reported === undefined ||
            reported.projectId !== addition.coreProjectId ||
            reported.checkoutBranch !== plan.branch ||
            reported.headSha === null ||
            !COMMIT_SHA.test(reported.headSha) ||
            !uuidSchema.safeParse(reported.mountId).success
          ) {
            await recordFailure(
              row,
              token,
              'cloud-worktree-combine-provider-unavailable',
            );
            return 'stop';
          }
          verified.push({
            mountId: reported.mountId,
            mountPath: addition.mountPath,
            headSha: reported.headSha,
          });
        }
        if (operation.additions.length !== plan.additions.length) {
          await recordFailure(
            row,
            token,
            'cloud-worktree-combine-provider-unavailable',
          );
          return 'stop';
        }
        await publishUndecided(row, token, {
          phase: 'VERIFIED',
          progress: progress(verified),
        });
        return 'continue';
      }
      default:
        // Core says decided while Web has not decided: never infer one.
        await recordFailure(
          row,
          token,
          'cloud-worktree-combine-provider-unavailable',
        );
        return 'stop';
    }
  }

  type CommitOutcome =
    | { readonly ok: true }
    | { readonly ok: false; readonly code: CloudWorktreeCombineFailureCode };

  function commitRefused(code: CloudWorktreeCombineFailureCode): CommitOutcome {
    return { ok: false, code };
  }

  /**
   * COMMIT: one transaction moves the full participant set (§5d) and records
   * the immutable decision. Every check runs before the first write, so a
   * refusal writes nothing; a failed write rolls everything back.
   */
  async function commit(
    row: JournalRow,
    token: string,
    authorizedGeneration: number,
  ): Promise<CommitOutcome> {
    const plan = parsePlan(row.plan);
    const progress = parseProgress(row.progress);
    const sourceId = row.sourceWorkspaceId;
    const destinationId = row.destinationWorkspaceId;
    if (
      plan === null ||
      progress === null ||
      sourceId === null ||
      destinationId === null
    ) {
      return commitRefused('cloud-worktree-combine-source-invalid');
    }
    const now = deps.now();
    return prisma.$transaction(
      async (tx): Promise<CommitOutcome> => {
        for (const id of [sourceId, destinationId].sort((a, b) => a - b)) {
          await lockCloudWorkspace(tx, id);
        }
        try {
          await lockCloudWorktree(tx, row.worktreeId, sourceId);
        } catch (error) {
          if (error instanceof CloudWorktreeParentMovedError) {
            return commitRefused('cloud-worktree-changed');
          }
          throw error;
        }
        await tx.$queryRaw`SELECT id FROM cloud_worktree_combines WHERE id = ${row.id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM cloud_chats WHERE cloud_worktree_id = ${row.worktreeId} ORDER BY id FOR UPDATE`;

        const journal = await tx.cloudWorktreeCombine.findUnique({
          where: { id: row.id },
        });
        if (
          journal === null ||
          journal.decision !== null ||
          journal.phase !== 'VERIFIED' ||
          journal.leaseToken !== token
        ) {
          return commitRefused('cloud-worktree-changed');
        }
        const workspaces = await tx.cloudWorkspace.findMany({
          where: { id: { in: [sourceId, destinationId] } },
          include: { repositories: true },
        });
        const source = workspaces.find(
          (workspace) => workspace.id === sourceId,
        );
        const destination = workspaces.find(
          (workspace) => workspace.id === destinationId,
        );
        if (
          source === undefined ||
          destination === undefined ||
          source.accountId !== row.accountId ||
          destination.accountId !== row.accountId ||
          source.ownerOrganizationId !== destination.ownerOrganizationId ||
          source.archivedAt !== null ||
          source.purgedAt !== null ||
          destination.archivedAt !== null ||
          destination.purgedAt !== null
        ) {
          return commitRefused('cloud-worktree-combine-source-invalid');
        }
        if (
          destination.executionKind !== 'REPOSITORY' ||
          destination.repositorySourceKind !== 'COMPOSITION' ||
          destination.repositoryProvisioningState !== 'READY' ||
          destination.compositionHash === null ||
          destination.compositionCompatibilityKey !==
            row.destinationCompatibilityKey ||
          // The stored key is the planned one; the destination's live
          // settings must still produce it (a write may have landed between
          // choosing it and registering this combine).
          liveCompositionCompatibilityKey(destination) !==
            row.destinationCompatibilityKey
        ) {
          return commitRefused('cloud-worktree-changed');
        }
        // The owner, re-authorized now: live organization membership and the
        // GitHub connection generation every planned repository was proven at.
        if (
          source.ownerOrganizationId !== null &&
          (await liveOrganizationMembershipId(tx, row.account.userId, {
            id: source.ownerOrganizationId,
          })) === null
        ) {
          return commitRefused('cloud-worktree-combine-owner-unavailable');
        }
        const connection = await tx.gitHubUserConnection.findUnique({
          where: { userId: row.account.userId },
          select: { status: true, generation: true, verifiedGeneration: true },
        });
        if (
          connection?.status !== 'ACTIVE' ||
          connection.verifiedGeneration === null ||
          connection.generation !== authorizedGeneration
        ) {
          return commitRefused('cloud-worktree-combine-repository-access');
        }

        const worktree = await tx.cloudWorktree.findUnique({
          where: { id: row.worktreeId },
          include: {
            repositories: { orderBy: [{ ordinal: 'asc' }, { id: 'asc' }] },
          },
        });
        const spec = worktree === null ? null : currentLayoutSpec(worktree);
        if (
          worktree === null ||
          spec === null ||
          worktree.cloudWorkspaceId !== sourceId ||
          worktree.activeCombineId !== row.id ||
          worktree.lifecycleRevision !== row.fencedLifecycleRevision ||
          worktree.purgedAt !== null ||
          worktree.archivedAt !== null ||
          worktree.state !== 'READY' ||
          worktree.recoveryProgress !== null ||
          worktree.sandboxRecoveryNeededAt !== null ||
          worktree.coreSandboxId !== plan.sandboxId
        ) {
          return commitRefused('cloud-worktree-changed');
        }
        // Another job holds the worktree for now: retried, not blocked.
        if (
          worktree.jobLeaseToken !== null &&
          worktree.jobLeaseExpiresAt !== null &&
          worktree.jobLeaseExpiresAt > now
        ) {
          return commitRefused('cloud-worktree-combine-active-work');
        }
        const claims = parseWorktreeExecutionClaims(worktree.executionClaims);
        if (
          claims === null ||
          claims.some(
            (claim) =>
              Date.parse(claim.admittedAt) >
              now.getTime() - WORKTREE_EXECUTION_CLAIM_ABANDONED_MS,
          )
        ) {
          return commitRefused('cloud-worktree-combine-active-work');
        }
        // The checkouts are exactly the planned ones, on the source's rows.
        const sourceRowIds = new Set(
          source.repositories.map((repo) => repo.id),
        );
        if (
          worktree.repositories.length !== plan.retained.length ||
          plan.retained.some((kept) => {
            const current = worktree.repositories.find(
              (repository) => repository.id === kept.worktreeRepositoryId,
            );
            return (
              current === undefined ||
              current.coreRepoId !== kept.coreRepoId ||
              !sourceRowIds.has(current.cloudWorkspaceRepositoryId)
            );
          })
        ) {
          return commitRefused('cloud-worktree-changed');
        }
        // Same-project membership of every target row (the FK is deferred).
        const destinationRows = new Map(
          destination.repositories.map((repository) => [
            repository.id,
            repository,
          ]),
        );
        // The destination still holds exactly the planned repositories.
        const planned = [...plan.retained, ...plan.additions];
        if (
          destination.compositionHash !== plan.destinationCompositionHash ||
          destinationRows.size !== planned.length ||
          planned.some(
            (entry) =>
              destinationRows.get(entry.destinationRepositoryId)?.externalId !==
              entry.destinationRepositoryExternalId,
          )
        ) {
          return commitRefused('cloud-worktree-changed');
        }
        const chats = await tx.cloudChat.findMany({
          where: { cloudWorktreeId: row.worktreeId },
          select: {
            id: true,
            externalId: true,
            appliedDefaultsRevision: true,
            pendingCapabilityBundleDigest: true,
            retryCapabilityBundleDigest: true,
            pendingCapabilityBundleRetry: true,
            capabilityBundleDeliveryLease: { select: { chatId: true } },
          },
          orderBy: { id: 'asc' },
        });
        if (
          chats.some(
            (chat) =>
              chat.pendingCapabilityBundleDigest !== null ||
              chat.retryCapabilityBundleDigest !== null ||
              chat.pendingCapabilityBundleRetry ||
              chat.capabilityBundleDeliveryLease !== null,
          )
        ) {
          return commitRefused('cloud-worktree-combine-active-work');
        }
        const movedIds = chats.map((chat) => chat.externalId);
        // Every task chat of a moved chat moves with it.
        const strays = await tx.cloudChat.count({
          where: {
            taskChatExternalId: { in: movedIds },
            OR: [
              { cloudWorktreeId: null },
              { cloudWorktreeId: { not: row.worktreeId } },
            ],
          },
        });
        if (strays > 0) return commitRefused('cloud-worktree-changed');
        // A poller holding a live watcher of a moved chat read its row's
        // project before this COMMIT, and a row with no stored worktree names
        // its target only while that project still holds the chat: retried
        // once its lease ends. So is a moved chat's own pipeline watcher,
        // whose later runs a poller matches by that project (CAN-6391).
        // Locked, so no claim (which skips locked rows) starts meanwhile.
        const watchers = await tx.$queryRaw<
          { readonly leaseExpiresAt: Date | null }[]
        >`SELECT lease_expires_at AS "leaseExpiresAt" FROM cloud_agent_watchers
          WHERE (target_chat_external_id = ANY(${movedIds}::uuid[])
              OR (trigger = ${CLOUD_PIPELINE_WATCHER_TRIGGER}
                AND destination_chat_external_id = ANY(${movedIds}::uuid[])))
            AND status IN ('ACTIVE', 'FIRING')
          ORDER BY id FOR UPDATE`;
        if (
          watchers.some(
            (watcher) =>
              watcher.leaseExpiresAt !== null && watcher.leaseExpiresAt > now,
          )
        ) {
          return commitRefused('cloud-worktree-combine-active-work');
        }

        const effectiveSpec = parseCloudWorktreeEffectiveSpec({
          version: 1,
          combineExternalId: row.externalId,
          workspaceExternalId: destination.externalId,
          originalSpecHash: worktree.provisioningSpecHash,
          compositionHash: destination.compositionHash,
          ports: spec.ports === null ? null : [...spec.ports],
          mounts: [
            ...plan.retained.map((kept) => ({
              workspaceRepositoryExternalId:
                kept.destinationRepositoryExternalId,
              mountPath: kept.mountPath,
              origin: 'source',
              templateProjectId: kept.templateProjectId,
              coreProjectId: kept.coreProjectId,
              checkout: kept.checkout,
            })),
            ...plan.additions.map((addition) => ({
              workspaceRepositoryExternalId:
                addition.destinationRepositoryExternalId,
              mountPath: addition.mountPath,
              origin: 'added',
              templateProjectId: addition.templateProjectId,
              coreProjectId: addition.coreProjectId,
              checkout: {
                kind: 'new-branch',
                newBranch: plan.branch,
                baseRef: addition.baseRef,
                baseSha: addition.baseSha,
              },
            })),
          ],
        });
        if (effectiveSpec === null) {
          return commitRefused('cloud-worktree-combine-source-invalid');
        }

        const composition = parseCloudWorkspaceCompositionSnapshot(
          destination.compositionSnapshot,
        );
        if (composition === null) {
          return commitRefused('cloud-worktree-combine-source-invalid');
        }
        const repositorySetups = Object.fromEntries(
          worktree.repositories.map((repository) => {
            const setup = projectRepositorySetup(
              worktree,
              repository.externalId,
            );
            return [
              repository.externalId,
              setup === null ? null : { ...setup },
            ];
          }),
        );

        // 1. The decision, first: a lost CAS writes nothing.
        const decided = await tx.cloudWorktreeCombine.updateMany({
          where: {
            id: row.id,
            decision: null,
            phase: 'VERIFIED',
            leaseToken: token,
          },
          data: {
            decision: 'COMMIT',
            phase: 'PUBLISHED',
            decidedAt: now,
            committedAt: now,
            cancelSecret: null,
            movedChatExternalIds: movedIds,
            errorCode: null,
            nextAttemptAt: now,
            revision: { increment: 1 },
          },
        });
        if (decided.count !== 1) return commitRefused('cloud-worktree-changed');
        // 2. The worktree: its parent and effective spec; the barrier stays.
        const moved = await tx.cloudWorktree.updateMany({
          where: {
            id: row.worktreeId,
            cloudWorkspaceId: sourceId,
            activeCombineId: row.id,
            lifecycleRevision: row.fencedLifecycleRevision,
          },
          data: {
            cloudWorkspaceId: destinationId,
            effectiveSpec: jsonOf(effectiveSpec),
            effectiveSpecHash: hashCloudWorktreeEffectiveSpec(effectiveSpec),
            revision: { increment: 1 },
            lifecycleRevision: { increment: 1 },
          },
        });
        if (moved.count !== 1) throw new Error('Combine lost its worktree.');
        // 3. Repository rows: retained ones rebound in their own layout, the
        //    additions inserted with Core's pre-generated mount ids.
        for (const kept of plan.retained) {
          await tx.cloudWorktreeRepository.update({
            where: { id: kept.worktreeRepositoryId },
            data: {
              cloudWorkspaceRepositoryId: kept.destinationRepositoryId,
              mountPath: kept.mountPath,
              ordinal: kept.ordinal,
            },
          });
        }
        for (const addition of plan.additions) {
          const verified = progress.additions.find(
            (candidate) => candidate.mountPath === addition.mountPath,
          );
          if (verified === undefined)
            throw new Error('Combine addition unverified.');
          const created = await tx.cloudWorktreeRepository.create({
            data: {
              cloudWorktreeId: row.worktreeId,
              cloudWorkspaceRepositoryId: addition.destinationRepositoryId,
              mountPath: addition.mountPath,
              ordinal: addition.ordinal,
              coreMountId: addition.templateProjectId,
              coreRepoId: verified.mountId,
              checkoutKind: 'NEW_BRANCH',
              branchName: plan.branch,
              baseBranch: addition.baseRef,
              baseSha: addition.baseSha,
              headSha: verified.headSha,
              checkoutState: 'READY',
            },
          });
          const target = destination.repositories.find(
            (repository) => repository.id === addition.destinationRepositoryId,
          );
          const commands = composition.repositories.find(
            (repository) =>
              repository.host === target?.host &&
              repository.providerRepoId === target?.providerRepoId,
          )?.setupCommands;
          if (commands === undefined)
            throw new Error('Combine setup snapshot missing.');
          repositorySetups[created.externalId] =
            commands.length === 0
              ? null
              : {
                  status: 'pending',
                  manual: true,
                  command:
                    sanitizeSetupOutput(
                      commands.map((command) => command.command).join('\n'),
                    ) ?? '',
                  output: null,
                  exitCode: null,
                  canCancel: false,
                };
        }
        const priorProgress = worktree.provisioningProgress;
        const aggregate = aggregateRepositorySetup(
          Object.values(repositorySetups),
        );
        await tx.cloudWorktree.update({
          where: { id: row.worktreeId },
          data: {
            provisioningProgress: {
              ...(priorProgress !== null &&
              typeof priorProgress === 'object' &&
              !Array.isArray(priorProgress)
                ? priorProgress
                : {}),
              repositorySetups,
              setup: aggregate === null ? null : { ...aggregate },
              setupBinding: {
                sandboxId: worktree.coreSandboxId,
                sandboxRevision: worktree.sandboxRevision,
              },
            },
          },
        });
        // 4. Chats: the destination, no source sidebar intent, and the
        //    defaults revision remapped onto the destination's counter.
        for (const chat of chats) {
          await tx.cloudChat.update({
            where: { id: chat.id },
            data: {
              workspaceId: destinationId,
              pendingSidebarItemGroupId: null,
              appliedDefaultsRevision:
                chat.appliedDefaultsRevision >=
                source.defaultPluginSelectionsRevision
                  ? destination.defaultPluginSelectionsRevision
                  : Math.max(
                      destination.defaultPluginSelectionsRevision - 1,
                      0,
                    ),
            },
          });
        }
        // 5. The source's sidebar membership.
        await removeCloudItemGroupMemberLocked(tx, source, worktree.externalId);
        // 6. Live watchers of the moved chats follow them, and so do
        // new-chat watchers on the moved task (CAN-6310).
        await moveCloudAgentWatchersWithChats(
          tx,
          movedIds,
          destination.externalId,
        );
        return { ok: true };
      },
      { timeout: 20_000 },
    );
  }

  /**
   * Proves, with the user's own current token, that every planned
   * repository is still the same repository, writable and covered by an
   * adopted installation target, and answers the generation it was proven at.
   * Runs before every Core claim, clone retry and COMMIT, from a request or
   * the sweep alike. The connection generation is no proof: losing
   * collaborator access or write permission never changes it. A token the
   * sweep cannot obtain fails the proof, so nothing is dispatched.
   */
  async function authorize(
    row: JournalRow,
  ): Promise<
    | { readonly ok: true; readonly generation: number }
    | { readonly ok: false; readonly code: CloudWorktreeCombineFailureCode }
  > {
    const repositories = await prisma.cloudWorkspaceRepository.findMany({
      where: { cloudWorkspaceId: row.destinationWorkspaceId ?? -1 },
      orderBy: { ordinal: 'asc' },
    });
    if (repositories.length === 0) {
      return { ok: false, code: 'cloud-worktree-combine-repository-access' };
    }
    try {
      return {
        ok: true,
        generation: await reauthorizeStoredRepositories(
          deps.composition,
          row.account.userId,
          repositories,
        ),
      };
    } catch (error) {
      const code = thrownFailure(error);
      if (code === null) throw error;
      return { ok: false, code };
    }
  }

  /** VERIFIED: COMMIT, or wait undecided with the reason. */
  async function publish(row: JournalRow, token: string): Promise<Step> {
    const authorized = await authorize(row);
    const outcome = authorized.ok
      ? await commit(row, token, authorized.generation)
      : authorized;
    if (outcome.ok) {
      log.info('cloud worktree combine committed', {
        operationId: row.externalId,
        worktreeId: row.worktreeId,
      });
      return 'continue';
    }
    await recordFailure(row, token, outcome.code);
    return 'stop';
  }

  /** PUBLISHED: dispatch the saved COMMIT until Core acknowledges it. */
  async function finalize(row: JournalRow, token: string): Promise<Step> {
    const plan = parsePlan(row.plan);
    if (
      plan === null ||
      row.coreOperationId === null ||
      row.commitSecret === null
    ) {
      throw new Error('Committed combine is unreadable.');
    }
    let operation;
    try {
      operation = await deps.core.finalizeSandboxMembershipOperation(
        coreAccount(row),
        plan.sandboxId,
        row.coreOperationId,
        row.commitSecret,
      );
    } catch (error) {
      if (!(error instanceof CoreApiError)) throw error;
      // Core keeps the operation VERIFIED on every refusal after COMMIT:
      // retried, never cancelled.
      await recordFailure(
        row,
        token,
        'cloud-worktree-combine-provider-unavailable',
      );
      return 'stop';
    }
    if (operation.state !== 'FINALIZED') {
      await recordFailure(
        row,
        token,
        'cloud-worktree-combine-provider-unavailable',
      );
      return 'stop';
    }
    await finish(row, token, 'FINALIZED');
    return 'stop';
  }

  /** CANCELLING: dispatch the saved CANCEL until Core confirms it. */
  async function cancelCore(row: JournalRow, token: string): Promise<Step> {
    if (row.coreClaimDispatchedAt === null) {
      await finish(row, token, 'CANCELLED');
      return 'stop';
    }
    const plan = parsePlan(row.plan);
    if (plan === null || row.cancelSecret === null) {
      throw new Error('Cancelled combine is unreadable.');
    }
    if (row.coreOperationId === null) {
      // A claim may have been taken with its answer lost: replaying the same
      // key finds it, but creates it (cloning) when Core never got it, so it
      // needs proven access too.
      // shortcut: access lost after a lost claim answer keeps the cancel
      // pending until access returns; upgrade with a non-creating Core lookup
      // by idempotency key.
      const authorized = await authorize(row);
      if (!authorized.ok) {
        await deferCancel(row, token, CLOUD_WORKTREE_COMBINE_RETRY_MS);
        return 'stop';
      }
      try {
        const operation = await deps.core.claimSandboxMembershipOperation(
          coreAccount(row),
          plan.sandboxId,
          claimBody(row, plan),
        );
        await prisma.cloudWorktreeCombine.updateMany({
          where: { id: row.id, leaseToken: token, phase: 'CANCELLING' },
          data: { coreOperationId: operation.id },
        });
        return 'continue';
      } catch (error) {
        if (claimFailure(error).permanent) {
          await finish(row, token, 'CANCELLED');
          return 'stop';
        }
        await deferCancel(row, token, CLOUD_WORKTREE_COMBINE_RETRY_MS);
        return 'stop';
      }
    }
    let operation;
    try {
      operation = await deps.core.cancelSandboxMembershipOperation(
        coreAccount(row),
        plan.sandboxId,
        row.coreOperationId,
        { cancelSecret: row.cancelSecret },
      );
    } catch (error) {
      if (!(error instanceof CoreApiError)) throw error;
      await deferCancel(row, token, CLOUD_WORKTREE_COMBINE_RETRY_MS);
      return 'stop';
    }
    if (operation.state === 'CANCELLED' || operation.state === 'ABANDONED') {
      await finish(row, token, 'CANCELLED');
      return 'stop';
    }
    await deferCancel(row, token, operation.retryAfterMs ?? 2_000);
    return 'stop';
  }

  /**
   * A cancel Core has not confirmed yet waits `ms`. Its failure reason is the
   * one the cancel was decided with: a Core outage while cancelling is not a
   * reason the combine stopped, and it never continues.
   */
  async function deferCancel(
    row: JournalRow,
    token: string,
    ms: number,
  ): Promise<void> {
    await prisma.cloudWorktreeCombine.updateMany({
      where: { id: row.id, leaseToken: token, phase: 'CANCELLING' },
      data: { nextAttemptAt: new Date(deps.now().getTime() + ms) },
    });
  }

  function step(row: JournalRow, token: string): Promise<Step> {
    switch (row.phase) {
      case 'CLAIMED':
        return resolveDestination(row, token);
      case 'DESTINATION_READY':
        return claimCore(row, token);
      case 'FENCED':
      case 'MATERIALIZING':
        return observe(row, token);
      case 'VERIFIED':
        return publish(row, token);
      case 'PUBLISHED':
        return finalize(row, token);
      case 'CANCELLING':
        return cancelCore(row, token);
      case 'FINALIZED':
      case 'CANCELLED':
        return Promise.resolve('stop');
    }
  }

  /** Advances under the journal lease; another holder's work is left to it. */
  async function advance(id: number): Promise<void> {
    const token = await acquireLease(id);
    if (token === null) return;
    try {
      for (let index = 0; index < STEP_BUDGET; index += 1) {
        const row = await readJournal(id);
        if (row === null || row.leaseToken !== token) return;
        if ((await step(row, token)) === 'stop') return;
      }
    } finally {
      await releaseLease(id, token);
    }
  }

  async function answer(
    userId: number,
    id: number,
    override?: CloudWorktreeCombineFailureCode,
  ): Promise<CloudWorktreeCombineAnswer> {
    const row = await readJournal(id);
    if (row === null) throw new CloudNotFoundError('combine not found');
    return {
      operation: operationDto(row, override),
      worktree: await deps.readWorktree(userId, row.worktree.externalId),
    };
  }

  // -------------------------------------------------------------------------
  // The claim
  // -------------------------------------------------------------------------

  async function claim(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeCombineStartRequest,
  ): Promise<void> {
    const target = await prisma.cloudWorktree.findUnique({
      where: { externalId: worktreeExternalId.toLowerCase() },
      select: { id: true, cloudWorkspaceId: true },
    });
    if (target === null) throw new CloudNotFoundError('worktree not found');
    const now = deps.now();
    await prisma.$transaction(async (tx) => {
      await lockCloudWorkspace(tx, target.cloudWorkspaceId);
      await lockCloudWorktree(tx, target.id, target.cloudWorkspaceId);
      // A concurrent start of the same operation committed first: replay it.
      const raced = await tx.cloudWorktreeCombine.findUnique({
        where: { externalId: request.operationId },
        select: { id: true },
      });
      if (raced !== null) return;
      const row = await tx.cloudWorktree.findUnique({
        where: { id: target.id },
        include: {
          cloudWorkspace: {
            select: {
              id: true,
              externalId: true,
              accountId: true,
              executionKind: true,
              archivedAt: true,
              purgedAt: true,
              account: { select: { userId: true } },
            },
          },
        },
      });
      if (
        row === null ||
        row.purgedAt !== null ||
        row.cloudWorkspace.purgedAt !== null ||
        row.cloudWorkspace.account.userId !== userId ||
        row.cloudWorkspace.executionKind !== 'REPOSITORY'
      ) {
        throw new CloudNotFoundError('worktree not found');
      }
      if (row.cloudWorkspace.archivedAt !== null || row.archivedAt !== null) {
        throw new CloudWorktreeError('cloud-worktree-archived');
      }
      if (
        row.lifecycleRevision !== request.expectedRevision ||
        (request.expectedWorktreeRevision !== undefined &&
          row.revision !== request.expectedWorktreeRevision)
      ) {
        throw cloudWorktreeChanged();
      }
      if (
        row.activeCombineId !== null ||
        (row.jobLeaseToken !== null &&
          row.jobLeaseExpiresAt !== null &&
          row.jobLeaseExpiresAt > now)
      ) {
        throw new CloudWorktreeError('cloud-worktree-combine-busy');
      }
      if (row.state === 'ARCHIVING') {
        throw new CloudWorktreeError('cloud-worktree-archiving');
      }
      if (row.state === 'CREATING') {
        throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
      }
      if (row.state === 'FAILED') {
        throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
      }
      if (
        row.state !== 'READY' ||
        row.recoveryProgress !== null ||
        row.sandboxRecoveryNeededAt !== null ||
        row.coreSandboxId === null
      ) {
        throw new CloudWorktreeError('cloud-worktree-recovery-needed');
      }
      // A staged capability bundle waits for a turn the barrier would refuse,
      // and holds COMMIT: start once it is applied or reverted. Staging takes
      // this worktree lock too, so none can appear before the barrier.
      const staged = await tx.cloudChat.count({
        where: {
          cloudWorktreeId: row.id,
          OR: [
            { pendingCapabilityBundleDigest: { not: null } },
            { retryCapabilityBundleDigest: { not: null } },
            { pendingCapabilityBundleRetry: true },
            { capabilityBundleDeliveryLease: { isNot: null } },
          ],
        },
      });
      if (staged > 0) {
        throw new CloudWorktreeError('cloud-worktree-combine-busy');
      }
      const commitSecret = newSecret();
      const cancelSecret = newSecret();
      const created = await tx.cloudWorktreeCombine.create({
        data: {
          externalId: request.operationId,
          accountId: row.cloudWorkspace.accountId,
          worktreeId: row.id,
          sourceWorkspaceId: row.cloudWorkspace.id,
          sourceWorkspaceExternalId: row.cloudWorkspace.externalId,
          requestFingerprint: requestFingerprint(worktreeExternalId, request),
          validatedRequest: {
            selectedWorkspaceIds: [...request.selectedWorkspaceIds],
            expectedRevision: request.expectedRevision,
          },
          expectedRevision: request.expectedRevision,
          fencedLifecycleRevision: row.lifecycleRevision + 1,
          commitSecret,
          cancelSecret,
          commitDigest: digestOf(commitSecret),
          cancelDigest: digestOf(cancelSecret),
        },
        select: { id: true },
      });
      // The barrier, and a lifecycle move that fences every guard taken before.
      await tx.cloudWorktree.update({
        where: { id: row.id },
        data: {
          activeCombineId: created.id,
          lifecycleRevision: { increment: 1 },
          revision: { increment: 1 },
        },
      });
    });
  }

  /**
   * The explicit retry of a failed materialization: the same frozen
   * additions, the same Core operation. Anything else is left as it is; a
   * refused retry (another state by now) is read on the next step.
   */
  function isPaidRetry(row: JournalRow): boolean {
    return (
      row.decision === null &&
      row.errorCode === 'cloud-worktree-combine-materialization-failed' &&
      row.coreOperationId !== null
    );
  }

  /**
   * The paid boundary before Core materializes and clones (R73/R75): an
   * explicit retry of a failed clone checks the work owner, then the
   * balance, as the worktree's other paid entrypoints do.
   */
  async function assertRetryFundable(
    userId: number,
    row: JournalRow,
  ): Promise<void> {
    if (!isPaidRetry(row)) return;
    const source = await prisma.cloudWorkspace.findUnique({
      where: { id: row.sourceWorkspaceId ?? -1 },
      select: { ownerOrganization: { select: { id: true, externalId: true } } },
    });
    await assertWorktreeComputeFundable(
      userId,
      source?.ownerOrganization ?? null,
    );
  }

  /**
   * An explicit retry of a failed clone: Core clones again, so access is
   * proven first. A refused proof is recorded (no Core call) and answered
   * without advancing; true when the retry may proceed.
   */
  async function retryMaterialization(row: JournalRow): Promise<boolean> {
    if (!isPaidRetry(row) || row.coreOperationId === null) return true;
    const plan = parsePlan(row.plan);
    if (plan === null) return true;
    const authorized = await authorize(row);
    if (!authorized.ok) {
      await prisma.cloudWorktreeCombine.updateMany({
        where: { id: row.id, decision: null },
        data: {
          errorCode: authorized.code,
          nextAttemptAt: new Date(
            deps.now().getTime() + CLOUD_WORKTREE_COMBINE_RETRY_MS,
          ),
          revision: { increment: 1 },
        },
      });
      return false;
    }
    try {
      await deps.core.retrySandboxMembershipOperation(
        coreAccount(row),
        plan.sandboxId,
        row.coreOperationId,
      );
    } catch (error) {
      if (!(error instanceof CoreApiError)) throw error;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Entry points
  // -------------------------------------------------------------------------

  return {
    async start(userId, worktreeExternalId, request) {
      let row = await findOwnedJournal(
        userId,
        worktreeExternalId,
        request.operationId,
      );
      if (row === null) {
        // Only a new operationId needs the rollout gate; a saved combine
        // always reads, resumes and cancels.
        if (!deps.enabled()) {
          throw new CloudWorktreeError('cloud-worktree-combine-disabled');
        }
        // A new combine is billed compute: refuse it unfunded before any
        // destination, GitHub read or Core claim. Not found is the claim's.
        const owned = await readOwnedWorktreeRow(userId, worktreeExternalId);
        if (owned !== null) {
          await assertWorktreeComputeFundable(
            userId,
            owned.cloudWorkspace.ownerOrganization,
          );
        }
        try {
          await claim(userId, worktreeExternalId, request);
        } catch (error) {
          // The same operationId was claimed concurrently elsewhere.
          if (!isUniqueConstraintError(error)) throw error;
        }
        row = await ownedJournal(
          userId,
          worktreeExternalId,
          request.operationId,
        );
      }
      if (
        row.requestFingerprint !==
        requestFingerprint(worktreeExternalId, request)
      ) {
        throw new CloudWorktreeError('cloud-worktree-idempotency-conflict');
      }
      await assertRetryFundable(userId, row);
      if (await retryMaterialization(row)) await advance(row.id);
      return answer(userId, row.id);
    },

    async retry(userId, worktreeExternalId, operationId) {
      const row = await ownedJournal(userId, worktreeExternalId, operationId);
      await assertRetryFundable(userId, row);
      if (await retryMaterialization(row)) await advance(row.id);
      return answer(userId, row.id);
    },

    async read(userId, worktreeExternalId, operationId) {
      const row = await ownedJournal(userId, worktreeExternalId, operationId);
      await advance(row.id);
      return answer(userId, row.id);
    },

    async cancel(userId, worktreeExternalId, operationId, expectedRevision) {
      const row = await ownedJournal(userId, worktreeExternalId, operationId);
      if (row.decision === 'COMMIT') {
        // Never undone: the answer is the committed destination.
        return answer(userId, row.id, 'cloud-worktree-combine-committed');
      }
      // Without `expectedRevision` any undecided revision cancels: the
      // decision CAS settles a race with a COMMIT, and an already-cancelled
      // one is idempotent.
      if (
        row.decision === null &&
        !(await decideCancel(row.id, null, expectedRevision))
      ) {
        const current = await readJournal(row.id);
        if (current?.decision === 'COMMIT') {
          return answer(userId, row.id, 'cloud-worktree-combine-committed');
        }
        // Still undecided, so only the expected revision missed.
        if (current?.decision === null) throw cloudWorktreeChanged();
      }
      await advance(row.id);
      return answer(userId, row.id);
    },

    async reconcile(options = {}) {
      const now = deps.now();
      let attempted = 0;
      let failed = 0;
      let due: readonly { readonly id: number }[];
      try {
        due = await prisma.cloudWorktreeCombine.findMany({
          where: {
            AND: [
              {
                OR: [
                  // A saved decision to dispatch again.
                  { phase: { in: ['PUBLISHED', 'CANCELLING'] } },
                  // An undecided combine nobody is reading any more (the
                  // dialog closed): it keeps going, through its automatic
                  // COMMIT. A blocked one waits for the user's resume or
                  // cancel; only a transient failure is retried here.
                  {
                    decision: null,
                    phase: {
                      in: [
                        'CLAIMED',
                        'DESTINATION_READY',
                        'FENCED',
                        'MATERIALIZING',
                        'VERIFIED',
                      ],
                    },
                    OR: [
                      { errorCode: null },
                      {
                        errorCode: {
                          in: [...CLOUD_WORKTREE_COMBINE_TRANSIENT_FAILURES],
                        },
                      },
                    ],
                  },
                ],
              },
              {
                OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
              },
            ],
          },
          // Never visited first, then the longest due: with the backoff
          // above, every due combine gets its turn.
          orderBy: [
            { nextAttemptAt: { sort: 'asc', nulls: 'first' } },
            { id: 'asc' },
          ],
          take: options.limit ?? 20,
          select: { id: true },
        });
      } catch (error) {
        log.error('cloud worktree combine sweep selection failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return { attempted, failed: 1 };
      }
      for (const { id } of due) {
        if (
          options.deadlineMs !== undefined &&
          Date.now() >= options.deadlineMs
        ) {
          break;
        }
        attempted += 1;
        try {
          await advance(id);
        } catch (error) {
          failed += 1;
          log.warn('cloud worktree combine sweep item failed', {
            combineId: id,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
        try {
          await deferUndecided(id);
        } catch (error) {
          log.warn('cloud worktree combine sweep backoff failed', {
            combineId: id,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      return { attempted, failed };
    },
  };
}

// ---------------------------------------------------------------------------
// Default wiring
// ---------------------------------------------------------------------------

/** The worktree DTO an answer carries, read for its owner. */
async function readWorktreeDto(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeDto | null> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  const chats = await prisma.cloudChat.findMany({
    where: { cloudWorktreeId: row.id, archivedAt: null, purgedAt: null },
    select: { externalId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return toCloudWorktreeDto(
    row,
    row.cloudWorkspace.externalId,
    chats.map((chat) => chat.externalId),
  );
}

export function createDefaultCloudWorktreeCombineDependencies(): CloudWorktreeCombineDependencies {
  const core = getCoreFacade();
  const now = () => new Date();
  return {
    core,
    composition: {
      github: {
        listInstallations: listUserInstallations,
        getRepository: getUserRepository,
        getRepositoryById: getUserRepositoryById,
        listInstallationRepositories: listUserInstallationRepositories,
        getBranchHead: getRepositoryBranchHead,
        readManifest: readCloudManifestSnapshot,
        readChildManifest: readCloudChildManifest,
        createRepository: createUserRepository,
      },
      connection: {
        requireGitHubCloudAccess,
        requireGitHubCloudTarget,
        markGitHubCloudNeedsReauth,
      },
      core,
      now,
    },
    // `CLOUD_WORKTREE_COMBINE_ENABLED`: exact `true` only.
    enabled: () => isCloudWorktreeCombineEnabled(),
    now,
    readWorktree: readWorktreeDto,
  };
}

let defaultService: CloudWorktreeCombineService | null = null;

/** The production service (routes and the usage-sync sweep). */
export function cloudWorktreeCombineService(): CloudWorktreeCombineService {
  defaultService ??= createCloudWorktreeCombineService(
    createDefaultCloudWorktreeCombineDependencies(),
  );
  return defaultService;
}
