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

export const CLOUD_WORKTREE_COMBINE_LEASE_MS = 60_000;
export const CLOUD_WORKTREE_COMBINE_RETRY_MS = 30_000;
const STEP_BUDGET = 8;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const CORE_MOUNT_ROOT = '/vercel/sandbox/';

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
  readonly composition: CloudWorkspaceCompositionDependencies;
  readonly enabled: () => boolean;
  readonly now: () => Date;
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
  start(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeCombineStartRequest,
  ): Promise<CloudWorktreeCombineAnswer>;
  read(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
  ): Promise<CloudWorktreeCombineAnswer>;
  cancel(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
    expectedRevision?: number,
  ): Promise<CloudWorktreeCombineAnswer>;
  retry(
    userId: number,
    worktreeExternalId: string,
    operationId: string,
  ): Promise<CloudWorktreeCombineAnswer>;
  reconcile(options?: {
    readonly limit?: number;
    readonly deadlineMs?: number;
  }): Promise<{ readonly attempted: number; readonly failed: number }>;
}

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

const planSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  sandboxId: z.string().min(1),
  branch: z.string().min(1),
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

function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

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
      selectedWorkspaceIds: [...request.selectedWorkspaceIds].sort(),
    }),
  );
}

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

function currentLayoutSpec(worktree: {
  readonly provisioningSpec: Prisma.JsonValue;
  readonly effectiveSpec: Prisma.JsonValue | null;
}) {
  return worktree.effectiveSpec === null
    ? parseCloudWorktreeSpec(worktree.provisioningSpec)
    : parseCloudWorktreeEffectiveSpec(worktree.effectiveSpec);
}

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

const TRANSIENT_PROVIDER_CODES: ReadonlySet<string> = new Set([
  'github-unavailable',
  'github-rate-limited',
  'github-cloud-adoption-pending',
  'cloud-repository-provisioning-in-progress',
]);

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

export function createCloudWorktreeCombineService(
  deps: CloudWorktreeCombineDependencies,
): CloudWorktreeCombineService {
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
        nextAttemptAt: new Date(
          now.getTime() + CLOUD_WORKTREE_COMBINE_RETRY_MS,
        ),
        ...(row.errorCode === code ? {} : { revision: { increment: 1 } }),
      },
    });
  }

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

  type Step = 'continue' | 'stop';

  function readRequest(row: JournalRow): {
    readonly selectedWorkspaceIds: readonly string[];
  } {
    const parsed = validatedRequestSchema.safeParse(row.validatedRequest);
    if (!parsed.success) throw new Error('Combine request is unreadable.');
    return parsed.data;
  }

  async function resolveDestination(
    row: JournalRow,
    token: string,
  ): Promise<Step> {
    const { selectedWorkspaceIds } = readRequest(row);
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

  async function claimCore(row: JournalRow, token: string): Promise<Step> {
    const destination = row.destinationWorkspaceExternalId;
    if (destination === null) throw new Error('Combine has no destination.');
    const plan = parsePlan(row.plan);
    if (plan === null) {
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
    const authorized = await authorize(row);
    if (!authorized.ok) {
      await recordFailure(row, token, authorized.code);
      return 'stop';
    }
    if (row.coreClaimDispatchedAt === null) {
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
          liveCompositionCompatibilityKey(destination) !==
            row.destinationCompatibilityKey
        ) {
          return commitRefused('cloud-worktree-changed');
        }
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
        const destinationRows = new Map(
          destination.repositories.map((repository) => [
            repository.id,
            repository,
          ]),
        );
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
        await removeCloudItemGroupMemberLocked(tx, source, worktree.externalId);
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

  function isPaidRetry(row: JournalRow): boolean {
    return (
      row.decision === null &&
      row.errorCode === 'cloud-worktree-combine-materialization-failed' &&
      row.coreOperationId !== null
    );
  }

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

  return {
    async start(userId, worktreeExternalId, request) {
      let row = await findOwnedJournal(
        userId,
        worktreeExternalId,
        request.operationId,
      );
      if (row === null) {
        if (!deps.enabled()) {
          throw new CloudWorktreeError('cloud-worktree-combine-disabled');
        }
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
        return answer(userId, row.id, 'cloud-worktree-combine-committed');
      }
      if (
        row.decision === null &&
        !(await decideCancel(row.id, null, expectedRevision))
      ) {
        const current = await readJournal(row.id);
        if (current?.decision === 'COMMIT') {
          return answer(userId, row.id, 'cloud-worktree-combine-committed');
        }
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
                  { phase: { in: ['PUBLISHED', 'CANCELLING'] } },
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
    enabled: () => isCloudWorktreeCombineEnabled(),
    now,
    readWorktree: readWorktreeDto,
  };
}

let defaultService: CloudWorktreeCombineService | null = null;

export function cloudWorktreeCombineService(): CloudWorktreeCombineService {
  defaultService ??= createCloudWorktreeCombineService(
    createDefaultCloudWorktreeCombineDependencies(),
  );
  return defaultService;
}
