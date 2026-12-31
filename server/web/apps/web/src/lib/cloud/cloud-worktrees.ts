import { createHash } from 'node:crypto';
import { sanitizeDiagnostic } from './cloud-worktree-diagnostic';
import {
  setupFromSandbox,
  aggregateRepositorySetup,
  projectRepositorySetup,
  hasWorktreeSetupAttempt,
  parseWorktreeSetupStatus,
} from './cloud-worktree-setup-status';
import {
  reconcileWorktreeSetup,
  retryWorktreeSetup,
  cancelWorktreeSetup,
} from './cloud-worktree-setup';
import { z } from 'zod';
import { stableStringify } from '@canopy/protocol/plans';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isSidebarItemGroupId } from '@canopy/protocol/sidebar';
import {
  makeDefaultWorktreeBranchName,
  pickUniqueAnimalName,
} from '@canopy/protocol/worktree-branch-names';
import {
  CLOUD_SANDBOX_TIMEOUT_MS,
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type { CoreGitStatus } from '@/lib/agentic-core/types';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import {
  chatCreateNeedsCapabilityBundle,
  createChatWithWorkspaceDefaults,
  type CreateChatWithWorkspaceDefaultsOptions,
  type CreateChatWithWorkspaceDefaultsResult,
} from '@/lib/capabilities/cloud-chat-create-service';
import { isCloudAgentActionsEnabledForApiUser } from '@/lib/feature-flags/cloud-agent-actions';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { isModelRoutingEnabledForApiUser } from '@/lib/feature-flags/model-routing';
import {
  getRepositoryBranchHead,
  getRepositoryFileContent,
  getUserRepository,
  GitHubApiError,
  type GitHubBranchHead,
  type GitHubRefDeletion,
} from '@/lib/github/app-client';
import {
  markGitHubCloudNeedsReauth,
  requireGitHubCloudAccess,
  type GitHubCloudConnectionService,
} from '@/lib/github/cloud-connection';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { loggerFor } from '@/lib/logger';
import {
  ModelPolicyDeniedError,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { prisma } from '@/lib/prisma';
import { isCanonicalUuid, isUuid } from '@/lib/uuid';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import type { Prisma } from '../../../generated/client';
import {
  CloudNotFoundError,
  CloudWorkspaceDefaultsConflictError,
} from './cloud-errors';
import { CloudBillingError, CloudOwnKeyLimitError } from './cloud-billing';
import { assertCloudFunding } from './cloud-funding-policy';
import { assertCloudWorktreeMintable } from './cloud-execution-guard';
import {
  lockCloudWorkspace,
  setWorktreeLifecycle,
  type CloudLifecycleState,
} from './cloud-lifecycle-service';
import { readSandboxClaimRevision } from './cloud-provisioning-claim';
import {
  parseCloudManifestSnapshot,
  readCloudManifestSnapshot,
} from './cloud-manifest';
import { cloudChildRepositorySubdirectory } from './cloud-repository-contracts';
import {
  hashCloudWorkspaceComposition,
  parseCloudWorkspaceCompositionSnapshot,
} from './cloud-workspace-composition';
import type {
  CloudRepositoryGitHubPort,
  CloudRepositoryUser,
} from './cloud-repository-run';
import {
  assertCloudModelSelectableForUser,
  requestedChatModelDefinitionId,
  CloudAccountProvisioningError,
  CloudConversationV2UnavailableError,
  CloudInvalidModelError,
  CloudModelLockedError,
  CloudModelRoutingUnavailableError,
  CloudProvisioningError,
  convergeWorktreeSandboxDesiredHostPorts,
  getChatSummary,
  getOwnedWorkspace,
  getWorkspaceCapabilityDefaults,
  MAX_CHAT_TITLE_LENGTH,
  MAX_FRESH_SANDBOXES_PER_WINDOW,
  recordWorktreeHostPortsIntentLocked,
  selectNewChatProtocolVersion,
  toStorablePluginSelections,
  type CloudChatSummary,
  type OwnedWorkspace,
  type WorktreeHostPortsIntent,
} from './cloud-service';
import { assertCloudGatewayModelAllowed } from './cloud-gateway-models';
import {
  advanceCloudWorktreeArchiveJob,
  chooseCloudWorktreeArchiveJob,
  continueCloudWorktreeArchiveJob,
  type CloudWorktreeArchiveContinuation,
  resumeCloudWorktreeArchiveJob,
  startCloudWorktreeArchiveJob,
  type CloudWorktreeArchiveChoice,
  type CloudWorktreeArchiveDependencies,
  type CloudWorktreeArchiveOutcome,
} from './cloud-worktree-archive';
import { createCoreArchiveSafety } from './cloud-worktree-archive-safety';
import { harnessArchiveSafety } from './cloud-worktree-archive-safety-harness';
import { advanceWorktreeBranchRenames } from './cloud-worktree-branch-rename';
import {
  clearCloudWorktreeJobBackoff,
  cloudWorktreeReconcileStore,
  JOB_ITEM_BUDGET_MS,
  runCloudWorktreeCronPhase,
  runCloudWorktreeReconciliation,
  runWorktreeSandboxLossSweep,
  type CloudWorktreeCronPhaseResult,
  type CloudWorktreeLossSweepResult,
  type CloudWorktreeReconcilePorts,
  type CloudWorktreeReconcileResult,
} from './cloud-worktree-reconcile';
import {
  cleanupRetiredWorktreeResources,
  type RetiredWorktreeCleanupOutcome,
} from './cloud-worktree-retired-cleanup';
import {
  advanceCloudWorktreeRecoveryJob,
  chooseCloudWorktreeRecoveryJob,
  resumeCloudWorktreeRecoveryJob,
  startCloudWorktreeRecoveryJob,
  type CloudWorktreeRecoveryChoice,
  type CloudWorktreeRecoveryOutcome,
  type CloudWorktreeRecoverySource,
} from './cloud-worktree-recovery';
import {
  verifyCloudWorktreeSandboxJob,
  type CloudWorktreeVerification,
} from './cloud-worktree-verification';
import type { CloudWorktreeArchiveSafetyPort } from './cloud-worktree-archive-safety-contract';
import {
  isGitBranchName,
  normalizeCloudWorktreeLabel,
  parseCloudWorktreeCreateRequest,
  type CloudWorktreeCreateRequest,
  type CloudWorktreeCreateResult,
  type CloudWorktreeCreationRead,
  type CloudWorktreeDto,
  type CloudWorktreeErrorCode,
  type CloudWorktreeSummaryDto,
} from './cloud-worktree-contracts';
import { isCloudWorktreeCreationReady } from './cloud-worktree-creation-policy';
import { CloudWorktreeError } from './cloud-worktree-errors';
import type { CloudWorktreeServerCreateOptions } from './cloud-worktree-server-create';
import { assertCloudWorktreeNotMoved } from './cloud-worktree-move-receipt';
import {
  cloudWorktreeFirstMessageDigest,
  cloudWorktreeFirstMessagePending,
  heldCloudWorktreeFirstMessage,
  parseCloudWorktreeFirstMessageInput,
  readCloudWorktreeFirstMessage,
  type CloudWorktreeFirstMessageInput,
} from './cloud-worktree-first-message';
import {
  deliverCloudWorktreeFirstMessage,
  sendCloudWorktreeFirstMessage,
  withdrawCloudWorktreeFirstMessage,
  type CloudWorktreeFirstMessageSend,
} from './cloud-worktree-first-message-delivery';
import { assertWorktreeComputeFundable } from './cloud-worktree-funding';
import {
  ensureWorktreeGitSession,
  WorktreeGitSessionError,
} from './cloud-worktree-git-session';
import {
  WORKTREE_JOB_LEASE_MS,
  WorktreeJobGuardError,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  toCloudWorktreeDto,
  toCloudWorktreeSummaryDto,
} from './cloud-worktree-projection';
import {
  buildCloudWorktreeSpec,
  hashCloudWorktreeSpec,
  parseCloudWorktreeSpec,
  toCoreCheckoutOverrides,
  worktreeSandboxName,
  type CloudWorktreeProvisioningSpecV1,
  type ResolvedCheckout,
} from './cloud-worktree-spec';
import {
  acquireWorktreeJobLease,
  allocateWorktreeSandboxRevisionLocked,
  assertWorktreeJobGuardHeld,
  claimCloudWorktree,
  completeWorktreeProvisioningLocked,
  currentWorktreeSandboxClaims,
  establishWorktreeJobLocked,
  holdsWorktreeJobGuardLocked,
  listOwnedWorktrees,
  lockCloudWorktree,
  pendingWorktreeSandboxClaims,
  readOwnedWorktreeRow,
  readWorktreeRepositoryMounts,
  recordWorktreeCheckoutLocked,
  recordWorktreeRepositoryMountLocked,
  recordWorktreeSandboxLocked,
  releaseWorktreeJobLease,
  renewWorktreeJobLease,
  retainWorktreeSandboxForCleanup,
  transitionWorktreeStateLocked,
  updateWorktreeMetadata,
  type CloudWorktreeStoredCreateRequest,
  type WorktreeMetadataPatch,
  type WorktreeRow,
} from './cloud-worktree-store';
import { recordLateWorktreeResourceForPurge } from './cloud-worktree-purge-store';
import { isCoreThinkingLevel, type CoreThinkingUpdate } from './thinking';
import { mountForRepository } from './core-wire';
import {
  claimWorktreeSandboxAdmission,
  releaseRejectedWorktreeSandboxAdmission,
} from './sandbox-admission';

const log = loggerFor('cloud-worktrees');

const PROVISIONING_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
const WORKTREE_SANDBOX_CLAIM_STALE_MS = 60_000;

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const CORE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const DEFINITIVE_REFUSALS: readonly number[] = [400, 401, 403, 404, 422];
const NOT_READY_GIT_CODES: ReadonlySet<string> = new Set([
  'GIT_REPOSITORY_NOT_READY',
  'SANDBOX_NOT_READY',
]);

export type CloudWorktreeCorePort = Pick<
  CoreFacade,
  | 'createSandbox'
  | 'getSandbox'
  | 'retrySandboxProjectSetup'
  | 'cancelSandboxProjectSetup'
  | 'updateSandboxPorts'
  | 'stopSandbox'
  | 'teardownSandbox'
  | 'getSandboxCommand'
  | 'deleteSandbox'
  | 'getSessionGitStatus'
  | 'getSessionGitChanges'
  | 'postSessionGitCheckpoint'
  | 'postSessionGitRestoreCheckpoint'
  | 'postSessionGitBranchRename'
  | 'getSessionGitOperation'
  | 'startAgentSession'
  | 'listSandboxes'
  | 'deleteAgentSession'
  | 'findAgentSessionByClientIdempotencyKey'
  | 'getAgentSession'
  | 'interruptAgentSessionTurn'
  | 'commandAgentConversationTurn'
>;

export type CloudWorktreeGitHubPort = Pick<
  CloudRepositoryGitHubPort,
  'getBranchHead' | 'getRepositoryById'
> & {
  listRepositoryCheckpointRefs(
    token: string,
    owner: string,
    repo: string,
    sandboxId: string,
  ): Promise<readonly string[]>;
  deleteRepositoryRef(
    token: string,
    owner: string,
    repo: string,
    ref: string,
  ): Promise<GitHubRefDeletion>;
};

export type CloudWorktreeConnectionPort = Pick<
  GitHubCloudConnectionService,
  'requireGitHubCloudAccess' | 'markGitHubCloudNeedsReauth'
>;

export interface CloudWorktreeServiceDependencies {
  readonly core: CloudWorktreeCorePort;
  readonly github: Pick<CloudWorktreeGitHubPort, 'getBranchHead'> &
    Pick<CloudRepositoryGitHubPort, 'getRepository' | 'readManifest'>;
  readonly archiveSafety?: CloudWorktreeArchiveSafetyPort;
  readonly assertArchiveWakeFundable?: CloudWorktreeArchiveDependencies['assertArchiveWakeFundable'];
  readonly connection: CloudWorktreeConnectionPort;
  readonly creationReady: () => boolean;
  readonly now: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly sendFirstMessage?: CloudWorktreeFirstMessageSend;
}

export class CloudWorktreeUnreadableStateError extends Error {
  readonly reason:
    | 'provisioning-spec-unreadable'
    | 'first-chat-defaults-unreadable';

  constructor(reason: CloudWorktreeUnreadableStateError['reason']) {
    super(`Cloud worktree stored state is unreadable (${reason}).`);
    this.name = 'CloudWorktreeUnreadableStateError';
    this.reason = reason;
  }
}

export interface CloudWorktreeUpdatePatch {
  readonly label?: string | null;
  readonly hidden?: boolean;
  readonly baseBranch?: string;
  readonly repoId?: string;
  readonly expectedAggregateRevision?: number;
}

export interface CloudWorktreeService {
  createCloudWorktree(
    user: CloudRepositoryUser,
    workspaceExternalId: string,
    request: CloudWorktreeCreateRequest,
    chatDefaults: CloudWorktreeFirstChatInput,
    firstMessage?: CloudWorktreeFirstMessageInput,
    serverOptions?: CloudWorktreeServerCreateOptions,
  ): Promise<CloudWorktreeCreateResult>;
  withdrawCloudWorktreeFirstMessage(
    userId: number,
    chatExternalId: string,
    mode?: 'stop' | 'dismiss' | 'cancelled',
  ): Promise<{
    readonly text: string | null;
    readonly worktree: CloudWorktreeDto;
  } | null>;
  retryCloudWorktreeProvisioning(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeCreateResult>;
  runCloudWorktreeSetup(
    userId: number,
    worktreeExternalId: string,
    repositoryId?: string,
    attemptKey?: string,
  ): Promise<CloudWorktreeDto>;
  cancelCloudWorktreeSetup(
    userId: number,
    worktreeExternalId: string,
    repositoryId?: string,
    expectedRunKey?: string,
  ): Promise<CloudWorktreeDto>;
  getCloudWorktree(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeDto>;
  getCloudWorktreeCreation(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeCreationRead>;
  getCloudWorktreeSummary(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeSummaryDto>;
  updateCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    patch: CloudWorktreeUpdatePatch,
  ): Promise<CloudWorktreeDto>;
  setCloudWorktreeLifecycle(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeLifecycleRequest,
  ): Promise<CloudWorktreeLifecycleResult>;
  archiveCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeArchiveRequest,
  ): Promise<CloudWorktreeArchiveResult>;
  continueCloudWorktreeArchive(
    userId: number,
    worktreeExternalId: string,
    request: Pick<
      CloudWorktreeArchiveContinuation,
      | 'expectedArchiveAttempt'
      | 'expectedRevision'
      | 'expectedAggregateRevision'
    >,
  ): Promise<CloudWorktreeArchiveResult>;
  chooseCloudWorktreeArchive(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeArchiveChoiceInput,
  ): Promise<CloudWorktreeArchiveResult>;
  resumeCloudWorktreeArchive(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeArchiveOutcome>;
  verifyCloudWorktreeSandbox(
    worktreeId: number,
    options: { readonly wake: boolean; readonly signal?: AbortSignal },
  ): Promise<CloudWorktreeVerification>;
  recoverCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeRecoverRequest,
  ): Promise<CloudWorktreeRecoveryResult>;
  chooseCloudWorktreeRecovery(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeRecoveryChoiceInput,
  ): Promise<CloudWorktreeRecoveryResult>;
  resumeCloudWorktreeRecovery(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeRecoveryOutcome>;
  resumeCloudWorktreeProvisioning(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeProvisioningOutcome>;
  cleanupRetiredCloudWorktreeResources(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<RetiredWorktreeCleanupOutcome>;
}

export type CloudWorktreeProvisioningOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly code: CloudWorktreeErrorCode }
  | {
      readonly kind: 'blocked';
      readonly reason: string;
      readonly job: 'provisioning' | 'first-chat';
      readonly retryToken?: string | null;
      readonly resetsAt?: Date;
    }
  | {
      readonly kind: 'skipped';
      readonly reason: 'not-found' | 'retained' | 'not-provisioning';
    };

export type { RetiredWorktreeCleanupOutcome };

export interface CloudWorktreeRecoverRequest {
  readonly source: CloudWorktreeRecoverySource;
  readonly expectedRevision: number;
  readonly branchName?: string;
}

export interface CloudWorktreeRecoveryChoiceInput {
  readonly expectedRevision: number;
  readonly choice: CloudWorktreeRecoveryChoice;
}

export interface CloudWorktreeRecoveryResult {
  readonly worktree: CloudWorktreeDto;
}

export type {
  CloudWorktreeRecoveryChoice,
  CloudWorktreeRecoveryOutcome,
  CloudWorktreeRecoverySource,
  CloudWorktreeVerification,
};

export interface CloudWorktreeArchiveRequest {
  readonly expectedRevision: number;
  readonly wake?: boolean;
  readonly system?: boolean;
  readonly expectedAggregateRevision?: number;
}

export interface CloudWorktreeArchiveChoiceInput {
  readonly expectedArchiveAttempt: number;
  readonly choice: CloudWorktreeArchiveChoice;
}

export interface CloudWorktreeArchiveResult {
  readonly worktree: CloudWorktreeDto;
}

export type { CloudWorktreeArchiveChoice, CloudWorktreeArchiveOutcome };

export interface CloudWorktreeLifecycleRequest {
  readonly state: CloudLifecycleState;
  readonly expectedRevision: number;
  readonly cancelProvisioning?: boolean;
  readonly expectedAggregateRevision?: number;
}

export interface CloudWorktreeLifecycleResult {
  readonly worktree: CloudWorktreeDto | null;
}

export interface CloudWorktreeFirstChatInput {
  readonly externalId: string;
  readonly title?: string;
  readonly modelDefinitionId?: string;
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly sidebarItemGroupId?: string;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly catalogBrand?: string;
}

const firstChatInputSchema = z.strictObject({
  externalId: z.string().refine((value) => isCanonicalUuid(value)),
  title: z.string().max(MAX_CHAT_TITLE_LENGTH).optional(),
  modelDefinitionId: z.string().min(1).max(256).optional(),
  modelSelectionMode: z.literal('auto').optional(),
  thinkingLevel: z
    .custom<CoreThinkingUpdate>(
      (value) => value === null || isCoreThinkingLevel(value),
    )
    .optional(),
  fastMode: z.boolean().optional(),
  sidebarItemGroupId: z
    .string()
    .max(80)
    .refine((value) => isSidebarItemGroupId(value))
    .optional(),
  pluginSelections: z.unknown().optional(),
  catalogBrand: z.string().min(1).max(128).optional(),
});

function requestInvalid(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-request-invalid');
}

function parseFirstChatInput(
  value: unknown,
): CloudWorktreeFirstChatInput | null {
  const candidate =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).flatMap(([key, field]: [string, unknown]) =>
            field === undefined
              ? []
              : [
                  [
                    key,
                    key === 'externalId' && typeof field === 'string'
                      ? field.toLowerCase()
                      : field,
                  ],
                ],
          ),
        )
      : value;
  const parsed = firstChatInputSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const { pluginSelections, ...fields } = parsed.data;
  if (
    fields.modelSelectionMode === 'auto' &&
    fields.modelDefinitionId !== undefined
  ) {
    return null;
  }
  if (pluginSelections === undefined) return fields;
  const selections = parsePluginSelectionsInput(pluginSelections);
  return selections.ok
    ? { ...fields, pluginSelections: selections.selections }
    : null;
}

function firstChatDefaultsJson(
  defaults: CloudWorktreeFirstChatInput,
  requireConversationV2?: true,
): Prisma.InputJsonObject {
  const {
    externalId,
    title,
    modelDefinitionId,
    modelSelectionMode,
    thinkingLevel,
    fastMode,
    sidebarItemGroupId,
    pluginSelections,
    catalogBrand,
  } = defaults;
  return {
    externalId,
    ...(title === undefined ? {} : { title }),
    ...(modelDefinitionId === undefined ? {} : { modelDefinitionId }),
    ...(modelSelectionMode === undefined ? {} : { modelSelectionMode }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(fastMode === undefined ? {} : { fastMode }),
    ...(sidebarItemGroupId === undefined ? {} : { sidebarItemGroupId }),
    ...(pluginSelections === undefined
      ? {}
      : { pluginSelections: toStorablePluginSelections(pluginSelections) }),
    ...(catalogBrand === undefined ? {} : { catalogBrand }),
    ...(requireConversationV2 === undefined ? {} : { requireConversationV2 }),
  };
}

function readStoredFirstChatDefaults(
  createRequest: Prisma.JsonValue,
): CloudWorktreeFirstChatInput | null {
  if (
    typeof createRequest !== 'object' ||
    createRequest === null ||
    Array.isArray(createRequest)
  ) {
    return null;
  }
  const stored = Reflect.get(createRequest, 'chatDefaults');
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
    return null;
  }
  const requireConversationV2 = Reflect.get(stored, 'requireConversationV2');
  if (requireConversationV2 !== undefined && requireConversationV2 !== true) {
    return null;
  }
  return parseFirstChatInput(
    Object.fromEntries(
      Object.entries(stored).filter(([key]) => key !== 'requireConversationV2'),
    ),
  );
}

function readStoredRequireConversationV2(
  createRequest: Prisma.JsonValue,
): boolean | null {
  if (
    typeof createRequest !== 'object' ||
    createRequest === null ||
    Array.isArray(createRequest)
  ) {
    return null;
  }
  const stored = Reflect.get(createRequest, 'chatDefaults');
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
    return null;
  }
  const value = Reflect.get(stored, 'requireConversationV2');
  if (value === undefined) return false;
  return value === true ? true : null;
}

function hashCreateRequest(
  stored: CloudWorktreeStoredCreateRequest,
  firstMessageDigest: string | null,
  expectedRootHeadSha?: string,
): string {
  const { checkout } = stored;
  return createHash('sha256')
    .update(
      stableStringify({
        externalId: stored.externalId,
        ...(stored.label === undefined ? {} : { label: stored.label }),
        checkout: {
          kind: checkout.kind,
          ...(checkout.branchName === undefined
            ? {}
            : { branchName: checkout.branchName }),
          ...(checkout.kind === 'new-branch' &&
          checkout.baseBranch !== undefined
            ? { baseBranch: checkout.baseBranch }
            : {}),
        },
        chatDefaults: stored.chatDefaults,
        ...(firstMessageDigest === null ? {} : { firstMessageDigest }),
        ...(expectedRootHeadSha === undefined ? {} : { expectedRootHeadSha }),
      }),
      'utf8',
    )
    .digest('hex');
}

function coreErrorCode(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && CORE_ERROR_CODE.test(value)
    ? value
    : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readChatIds(
  worktreeIds: readonly number[],
): Promise<ReadonlyMap<number, readonly string[]>> {
  const chats = await prisma.cloudChat.findMany({
    where: {
      cloudWorktreeId: { in: [...worktreeIds] },
      archivedAt: null,
      purgedAt: null,
    },
    select: { externalId: true, cloudWorktreeId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const byWorktree = new Map<number, string[]>();
  for (const chat of chats) {
    if (chat.cloudWorktreeId === null) continue;
    const ids = byWorktree.get(chat.cloudWorktreeId) ?? [];
    ids.push(chat.externalId);
    byWorktree.set(chat.cloudWorktreeId, ids);
  }
  return byWorktree;
}

async function readWorktreeDto(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeDto> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const chatIds = await readChatIds([row.id]);
  return toCloudWorktreeDto(
    row,
    row.cloudWorkspace.externalId,
    chatIds.get(row.id) ?? [],
  );
}

async function readFirstChatCreation(
  userId: number,
  row: WorktreeRow,
): Promise<CloudWorktreeCreationRead['creation']> {
  const claim = await prisma.cloudChat.findUnique({
    where: { externalId: row.rootChatExternalId },
    select: {
      cloudWorktreeId: true,
      archivedAt: true,
      purgedAt: true,
      provisioningState: true,
    },
  });
  if (claim === null || claim.cloudWorktreeId !== row.id) {
    return {
      pending:
        row.archivedAt === null &&
        (row.state === 'CREATING' || row.state === 'READY'),
      chat: null,
    };
  }
  if (
    claim.archivedAt !== null ||
    claim.purgedAt !== null ||
    claim.provisioningState === 'FAILED'
  ) {
    return { pending: false, chat: null };
  }
  try {
    const chat = await getChatSummary(userId, row.rootChatExternalId);
    return cloudWorktreeFirstMessagePending(row.firstMessage)
      ? { pending: true, chat: null }
      : { pending: false, chat };
  } catch (error) {
    if (error instanceof CloudNotFoundError)
      return { pending: true, chat: null };
    throw error;
  }
}

const provisioningBlock = z.object({
  sweep: z.object({
    jobsBackoff: z.object({
      job: z.enum(['provisioning', 'first-chat']),
      code: z.enum([
        'INSUFFICIENT_CREDITS',
        'OWN_KEY_COMPUTE_LIMIT',
        'model-policy-blocked',
        'model-policy-denied',
        'model-key-missing',
        'model-unavailable',
        'auto-routing-unavailable',
      ]),
      until: z.string(),
    }),
  }),
});

async function readWorktreeCreation(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeCreationRead> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const chatIds = await readChatIds([row.id]);
  const creation = await readFirstChatCreation(userId, row);
  const latest =
    creation.pending &&
    row.archivedAt === null &&
    provisioningBlock.safeParse(row.provisioningProgress).success
      ? await prisma.cloudWorktree.findUnique({
          where: {
            id: row.id,
            revision: row.revision,
            state: row.state,
            archivedAt: null,
            purgedAt: null,
            OR: [
              { jobLeaseToken: null },
              { jobLeaseExpiresAt: null },
              { jobLeaseExpiresAt: { lte: new Date() } },
            ],
          },
          select: {
            provisioningProgress: true,
            sandboxRecoveryNeededAt: true,
            recoveryProgress: true,
          },
        })
      : null;
  const block =
    latest === null
      ? undefined
      : provisioningBlock.safeParse(latest.provisioningProgress).data?.sweep
          .jobsBackoff;
  const blocked =
    block !== undefined &&
    Date.parse(block.until) > Date.now() &&
    ((row.state === 'CREATING' &&
      block.job === 'provisioning' &&
      (block.code === 'INSUFFICIENT_CREDITS' ||
        block.code === 'OWN_KEY_COMPUTE_LIMIT')) ||
      (row.state === 'READY' &&
        latest?.sandboxRecoveryNeededAt === null &&
        latest.recoveryProgress === null &&
        block.job === 'first-chat'));
  return {
    worktree: toCloudWorktreeDto(
      row,
      row.cloudWorkspace.externalId,
      chatIds.get(row.id) ?? [],
    ),
    creation: blocked
      ? {
          ...creation,
          blockedBy:
            block.code === 'OWN_KEY_COMPUTE_LIMIT'
              ? 'own-key-compute-limit'
              : block.code === 'INSUFFICIENT_CREDITS'
                ? 'insufficient-credits'
                : block.code,
        }
      : creation,
  };
}

async function reconcileWorktreeSetupForRead(
  core: Pick<CoreFacade, 'getSandbox'>,
  row: Awaited<ReturnType<typeof readOwnedWorktreeRow>>,
): Promise<void> {
  if (row === null) return;
  try {
    await reconcileWorktreeSetup(core, row);
  } catch (error) {
    log.warn('cloud worktree setup reconciliation deferred', {
      worktreeId: row.id,
      status: error instanceof CoreApiError ? error.status : null,
      code: error instanceof CoreApiError ? (error.code ?? null) : null,
      error: errorMessage(error),
    });
  }
}

async function readWorktreeSummary(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeSummaryDto> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  return toCloudWorktreeSummaryDto(row, row.cloudWorkspace.externalId);
}

interface WorktreeSourceRepository {
  readonly id: number;
  readonly externalId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly defaultBranch: string;
  readonly coreMountId: string;
}

type WorktreeSourceOrigin =
  | {
      readonly kind: 'manifest';
      readonly commitSha: string;
      readonly manifestHash: string | null;
    }
  | { readonly kind: 'composition'; readonly hash: string };

interface WorktreeSource {
  readonly origin: WorktreeSourceOrigin;
  readonly repositories: readonly WorktreeSourceRepository[];
}

function templateNotReady(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-template-not-ready');
}

function compositionOrigin(
  row: {
    readonly compositionSnapshot: unknown;
    readonly compositionHash: string | null;
  },
  repositories: readonly {
    readonly providerRepoId: string;
    readonly subdirectoryName: string;
  }[],
): WorktreeSourceOrigin | null {
  const snapshot = parseCloudWorkspaceCompositionSnapshot(
    row.compositionSnapshot,
  );
  if (
    snapshot === null ||
    row.compositionHash === null ||
    hashCloudWorkspaceComposition(snapshot) !== row.compositionHash ||
    snapshot.repositories.length !== repositories.length ||
    snapshot.repositories.some(
      (repository, index) =>
        repositories[index].providerRepoId !== repository.providerRepoId ||
        repositories[index].subdirectoryName !==
          cloudChildRepositorySubdirectory(repository.id),
    )
  ) {
    return null;
  }
  return { kind: 'composition', hash: row.compositionHash };
}

async function readWorktreeSource(
  workspace: OwnedWorkspace,
): Promise<WorktreeSource> {
  const row = await prisma.cloudWorkspace.findUnique({
    where: { id: workspace.id },
    select: {
      manifestCommitSha: true,
      manifestHash: true,
      repositoryManifestSnapshot: true,
      repositorySourceKind: true,
      compositionSnapshot: true,
      compositionHash: true,
    },
  });
  const repositories = await prisma.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspace.id },
    orderBy: { ordinal: 'asc' },
    select: {
      id: true,
      externalId: true,
      provider: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
      defaultBranch: true,
      subdirectoryName: true,
      coreProjectId: true,
      coreMountId: true,
    },
  });
  if (row === null) throw new CloudNotFoundError('workspace not found');
  const origin =
    row.repositorySourceKind === 'COMPOSITION'
      ? compositionOrigin(row, repositories)
      : manifestOrigin(row, repositories.length);
  if (origin === null) throw templateNotReady();
  const mounted: WorktreeSourceRepository[] = [];
  for (const repository of repositories) {
    if (
      repository.provider !== 'GITHUB' ||
      repository.host !== 'github.com' ||
      repository.coreProjectId === null ||
      repository.coreMountId === null
    ) {
      throw templateNotReady();
    }
    mounted.push({
      id: repository.id,
      externalId: repository.externalId,
      ownerLogin: repository.ownerLogin,
      repoName: repository.repoName,
      defaultBranch: repository.defaultBranch,
      coreMountId: repository.coreMountId,
    });
  }
  return { origin, repositories: mounted };
}

function manifestOrigin(
  row: {
    readonly manifestCommitSha: string | null;
    readonly manifestHash: string | null;
    readonly repositoryManifestSnapshot: unknown;
  },
  repositoryCount: number,
): WorktreeSourceOrigin | null {
  const snapshot = parseCloudManifestSnapshot(row.repositoryManifestSnapshot);
  const children = snapshot?.schemaVersion === 2 ? snapshot.repos.length : 0;
  if (
    row.manifestCommitSha === null ||
    snapshot === null ||
    snapshot.commitSha !== row.manifestCommitSha ||
    repositoryCount !== 1 + children ||
    (repositoryCount === 1) !== (snapshot.schemaVersion === 1)
  ) {
    return null;
  }
  return {
    kind: 'manifest',
    commitSha: row.manifestCommitSha,
    manifestHash: row.manifestHash,
  };
}

async function generateBranchName(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  workspaceId: number,
): Promise<string> {
  const worktrees = await listOwnedWorktrees(userId, workspaceId, {
    includeArchived: true,
  });
  const taken = new Set<string>();
  for (const worktree of worktrees) {
    for (const repository of worktree.repositories) {
      taken.add(repository.branchName);
      taken.add(repository.branchName.replace(/-\d+$/, ''));
    }
  }
  return makeDefaultWorktreeBranchName(
    pickUniqueAnimalName(taken),
    deps.now().getTime(),
  );
}

function baseBranchRefusal(reason: string): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-branch-invalid', {
    details: { reason },
  });
}

async function readGitHubAsUser<T>(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  read: (token: string) => Promise<T>,
  options: { readonly refuseForbidden?: boolean } = {},
): Promise<T | null> {
  const access = await deps.connection.requireGitHubCloudAccess(userId);
  try {
    return await read(access.accessToken);
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error;
    switch (error.kind) {
      case 'unauthorized':
        await deps.connection.markGitHubCloudNeedsReauth(
          userId,
          access.generation,
          'github-401',
        );
        throw new GitHubCloudConnectionError('github-cloud-needs-reauth');
      case 'rate-limited':
        throw new GitHubCloudConnectionError('github-rate-limited');
      case 'forbidden':
        if (options.refuseForbidden === true) {
          throw baseBranchRefusal('repository-unavailable');
        }
        return null;
      case 'not-found':
        return null;
      default:
        throw new GitHubCloudConnectionError('github-unavailable');
    }
  }
}

async function readBaseBranchHead(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  repository: WorktreeSourceRepository,
  baseBranch: string,
): Promise<GitHubBranchHead> {
  const head = await readGitHubAsUser(deps, userId, (token) =>
    deps.github.getBranchHead(
      token,
      repository.ownerLogin,
      repository.repoName,
      baseBranch,
    ),
  );
  if (head === null) throw baseBranchRefusal('base-branch-not-found');
  if (!COMMIT_SHA.test(head.commitSha) || !isGitBranchName(head.name)) {
    throw baseBranchRefusal('base-branch-unsupported');
  }
  return head;
}

async function assertBaseManifestUnchanged(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  source: WorktreeSource,
  manifestHash: string | null,
  commitSha: string,
): Promise<void> {
  const [root] = source.repositories;
  const manifest = await readGitHubAsUser(
    deps,
    userId,
    (token) =>
      deps.github.readManifest({
        token,
        owner: root.ownerLogin,
        repo: root.repoName,
        commitSha,
        multiRepo: true,
      }),
    { refuseForbidden: true },
  );
  const hash =
    manifest === null || !manifest.ok
      ? null
      : 'kind' in manifest
        ? manifest.hash
        : manifest.snapshot.hash;
  if (hash === null || hash !== manifestHash) {
    throw baseBranchRefusal('base-manifest-changed');
  }
}

async function assertBranchFree(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  source: WorktreeSource,
  branch: string,
  known: { readonly rootRead: boolean },
): Promise<void> {
  const [root] = source.repositories;
  if (!known.rootRead) {
    const visible = await readGitHubAsUser(
      deps,
      userId,
      (token) =>
        deps.github.getRepository(token, root.ownerLogin, root.repoName),
      { refuseForbidden: true },
    );
    if (visible === null) throw baseBranchRefusal('repository-unavailable');
  }
  for (const repository of source.repositories) {
    const taken = await readGitHubAsUser(
      deps,
      userId,
      (token) =>
        deps.github.getBranchHead(
          token,
          repository.ownerLogin,
          repository.repoName,
          branch,
        ),
      { refuseForbidden: true },
    );
    if (taken !== null) throw baseBranchRefusal('branch-exists');
  }
}

interface NewBranchBase {
  readonly baseRef: string;
  readonly baseSha: string;
}

async function resolveNewBranchBases(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  source: WorktreeSource,
  baseBranch: string | undefined,
): Promise<NewBranchBase[]> {
  const { origin } = source;
  const [root, ...children] = source.repositories;
  let base: NewBranchBase;
  if (baseBranch === undefined && origin.kind === 'manifest') {
    if (
      !COMMIT_SHA.test(origin.commitSha) ||
      !isGitBranchName(root.defaultBranch)
    ) {
      throw templateNotReady();
    }
    base = {
      baseRef: root.defaultBranch,
      baseSha: origin.commitSha,
    };
  } else {
    const head = await readBaseBranchHead(
      deps,
      userId,
      root,
      baseBranch ?? root.defaultBranch,
    );
    base = { baseRef: head.name, baseSha: head.commitSha };
    if (origin.kind === 'manifest' && children.length > 0) {
      await assertBaseManifestUnchanged(
        deps,
        userId,
        source,
        origin.manifestHash,
        head.commitSha,
      );
    }
  }
  const bases = [base];
  for (const child of children) {
    const head = await readBaseBranchHead(
      deps,
      userId,
      child,
      child.defaultBranch,
    );
    bases.push({ baseRef: head.name, baseSha: head.commitSha });
  }
  return bases;
}

interface WorktreeCheckout {
  readonly repository: WorktreeSourceRepository;
  readonly checkout: ResolvedCheckout;
}

async function resolveCheckouts(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  workspaceId: number,
  source: WorktreeSource,
  request: CloudWorktreeCreateRequest,
): Promise<readonly WorktreeCheckout[]> {
  if (request.checkout.kind === 'existing-branch') {
    return resolveExistingBranchCheckouts(
      deps,
      userId,
      source,
      request.checkout.branchName,
    );
  }
  const { branchName, baseBranch } = request.checkout;
  const bases = await resolveNewBranchBases(deps, userId, source, baseBranch);
  const children = source.repositories.slice(1);
  const newBranch =
    branchName ?? (await generateBranchName(deps, userId, workspaceId));
  if (bases.some((candidate) => candidate.baseRef === newBranch)) {
    throw baseBranchRefusal('branch-is-base');
  }
  if (branchName !== undefined && children.length > 0) {
    await assertBranchFree(deps, userId, source, newBranch, {
      rootRead:
        baseBranch !== undefined || source.origin.kind === 'composition',
    });
  }
  return source.repositories.map((repository, index) => ({
    repository,
    checkout: { kind: 'new-branch', newBranch, ...bases[index] },
  }));
}

async function resolveExistingBranchCheckouts(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  source: WorktreeSource,
  branchName: string,
): Promise<readonly WorktreeCheckout[]> {
  const [root, ...children] = source.repositories;
  if (!isGitBranchName(root.defaultBranch)) {
    throw baseBranchRefusal('base-branch-unsupported');
  }
  const rootHead = await readGitHubAsUser(
    deps,
    userId,
    (token) =>
      deps.github.getBranchHead(
        token,
        root.ownerLogin,
        root.repoName,
        branchName,
      ),
    { refuseForbidden: true },
  );
  if (rootHead === null) {
    throw baseBranchRefusal('base-branch-not-found');
  }
  if (!COMMIT_SHA.test(rootHead.commitSha) || !isGitBranchName(rootHead.name)) {
    throw baseBranchRefusal('base-branch-unsupported');
  }

  if (source.origin.kind === 'manifest' && children.length > 0) {
    await assertBaseManifestUnchanged(
      deps,
      userId,
      source,
      source.origin.manifestHash,
      rootHead.commitSha,
    );
  }

  const checkouts: WorktreeCheckout[] = [
    {
      repository: root,
      checkout: {
        kind: 'existing-branch',
        branchName: rootHead.name,
        baseRef: root.defaultBranch,
        baseSha: rootHead.commitSha,
      },
    },
  ];

  for (const repository of children) {
    if (!isGitBranchName(repository.defaultBranch)) {
      throw baseBranchRefusal('base-branch-unsupported');
    }
    const branchHead = await readGitHubAsUser(
      deps,
      userId,
      (token) =>
        deps.github.getBranchHead(
          token,
          repository.ownerLogin,
          repository.repoName,
          branchName,
        ),
      { refuseForbidden: true },
    );
    if (branchHead !== null) {
      if (
        !COMMIT_SHA.test(branchHead.commitSha) ||
        !isGitBranchName(branchHead.name)
      ) {
        throw baseBranchRefusal('base-branch-unsupported');
      }
      checkouts.push({
        repository,
        checkout: {
          kind: 'existing-branch',
          branchName: branchHead.name,
          baseRef: repository.defaultBranch,
          baseSha: branchHead.commitSha,
        },
      });
      continue;
    }

    const defaultHead = await readBaseBranchHead(
      deps,
      userId,
      repository,
      repository.defaultBranch,
    );
    checkouts.push({
      repository,
      checkout: {
        kind: 'new-branch',
        newBranch: branchName,
        baseRef: defaultHead.name,
        baseSha: defaultHead.commitSha,
      },
    });
  }
  return checkouts;
}

function effectivePorts(workspace: OwnedWorkspace): readonly number[] | null {
  return workspace.hostModeEnabled && workspace.hostPorts.length > 0
    ? workspace.hostPorts
    : null;
}

interface ProvisioningContext {
  readonly userId: number;
  readonly workspace: OwnedWorkspace;
  readonly worktreeId: number;
  readonly worktreeExternalId: string;
  readonly deadline: number;
}

interface ProvisioningJob {
  readonly deps: CloudWorktreeServiceDependencies;
  readonly ctx: ProvisioningContext;
  readonly token: string;
  guard: WorktreeJobGuard;
  renewedAt: number;
}

interface ProvisioningFailure {
  readonly step: 'sandbox' | 'setup' | 'git-status';
  readonly reason: string;
  readonly coreCode: string | null;
  readonly output: string | null;
  readonly checkout?: 'FAILED' | 'MISSING';
  readonly unprovenSandboxId?: string;
}

const MAX_UNPROVEN_SANDBOX_IDS = 16;

function readUnprovenSandboxIds(progress: Prisma.JsonValue | null): string[] {
  if (typeof progress !== 'object' || progress === null) return [];
  if (Array.isArray(progress)) return [];
  const ids: unknown = Reflect.get(progress, 'unprovenSandboxIds');
  if (!Array.isArray(ids)) return [];
  const kept: readonly unknown[] = ids;
  return kept.filter(
    (id): id is string =>
      typeof id === 'string' && id.length > 0 && id.length <= 128,
  );
}

const PROVISIONING_PROGRESS_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'step',
  'sandboxName',
  'failure',
  'unprovenSandboxIds',
]);

interface KeptProvisioningProgress {
  readonly unprovenSandboxIds: readonly string[];
  readonly carried: Prisma.InputJsonObject;
}

function provisioningProgressJson(
  step: 'sandbox' | 'setup' | 'git-status' | 'first-chat',
  sandboxName: string,
  failure: Pick<ProvisioningFailure, 'reason' | 'coreCode'> | null,
  kept: KeptProvisioningProgress,
): Prisma.InputJsonObject {
  const { unprovenSandboxIds, carried } = kept;
  return {
    ...carried,
    version: 1,
    step,
    sandboxName,
    ...(failure === null
      ? {}
      : { failure: { reason: failure.reason, coreCode: failure.coreCode } }),
    ...(unprovenSandboxIds.length === 0
      ? {}
      : {
          unprovenSandboxIds: [...new Set(unprovenSandboxIds)].slice(
            -MAX_UNPROVEN_SANDBOX_IDS,
          ),
        }),
  };
}

function carriedProgressFields(
  progress: Prisma.JsonValue | null,
): Prisma.InputJsonObject {
  if (
    typeof progress !== 'object' ||
    progress === null ||
    Array.isArray(progress)
  ) {
    return {};
  }
  const carried: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [field, value] of Object.entries(progress)) {
    if (PROVISIONING_PROGRESS_FIELDS.has(field) || value === undefined) {
      continue;
    }
    carried[field] = value;
  }
  return carried;
}

async function keptProvisioningProgressLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
): Promise<KeptProvisioningProgress> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { provisioningProgress: true },
  });
  const progress = row?.provisioningProgress ?? null;
  return {
    unprovenSandboxIds: readUnprovenSandboxIds(progress),
    carried: carriedProgressFields(progress),
  };
}

function jobSandboxName(job: ProvisioningJob): string {
  return worktreeSandboxName(
    job.ctx.worktreeExternalId,
    job.guard.sandboxRevision,
  );
}

async function sleepFor(
  deps: CloudWorktreeServiceDependencies,
  ms: number,
): Promise<void> {
  if (deps.sleep !== undefined) {
    await deps.sleep(ms);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function keepLease(job: ProvisioningJob): Promise<boolean> {
  const now = job.deps.now();
  if (now.getTime() - job.renewedAt < WORKTREE_JOB_LEASE_MS / 2) return true;
  const renewed = await renewWorktreeJobLease(
    job.ctx.worktreeId,
    job.token,
    now,
    WORKTREE_JOB_LEASE_MS,
  );
  if (renewed) job.renewedAt = now.getTime();
  return renewed;
}

async function assertWorktreeProvisioningLeaseHeld(
  guard: WorktreeJobGuard,
): Promise<void> {
  const held = await prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    return holdsWorktreeJobGuardLocked(tx, guard);
  });
  if (!held || guard.coreSandboxId !== null) throw new WorktreeJobGuardError();
}

async function failProvisioning(
  job: ProvisioningJob,
  failure: ProvisioningFailure,
): Promise<void> {
  const diagnostic = sanitizeDiagnostic(failure.output);
  const coreCode = coreErrorCode(failure.coreCode);
  const repositories = await prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: job.ctx.worktreeId },
    select: { id: true },
  });
  await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.ctx.workspace.id);
    await lockCloudWorktree(tx, job.ctx.worktreeId, job.ctx.workspace.id);
    const kept = await keptProvisioningProgressLocked(tx, job.ctx.worktreeId);
    const moved = await transitionWorktreeStateLocked(
      tx,
      job.guard,
      ['CREATING'],
      'FAILED',
      {
        stateErrorCode: 'cloud-worktree-provisioning-failed',
        stateErrorMessage: diagnostic ?? failure.reason,
        provisioningProgress: provisioningProgressJson(
          failure.step,
          jobSandboxName(job),
          { reason: failure.reason, coreCode },
          failure.unprovenSandboxId === undefined
            ? kept
            : {
                ...kept,
                unprovenSandboxIds: [
                  ...kept.unprovenSandboxIds,
                  failure.unprovenSandboxId,
                ],
              },
        ),
      },
    );
    if (!moved || failure.checkout === undefined) return;
    for (const repository of repositories) {
      await recordWorktreeCheckoutLocked(tx, job.guard, repository.id, {
        checkoutState: failure.checkout,
        checkoutErrorCode: coreCode ?? 'SANDBOX_PROJECT_SETUP_FAILED',
        checkoutErrorMessage: diagnostic,
      });
    }
  });
  log.warn('cloud worktree provisioning failed', {
    worktreeId: job.ctx.worktreeId,
    step: failure.step,
    reason: failure.reason,
    coreCode,
  });
}

async function releaseUnusedClaim(
  worktreeId: number,
  provisioningToken: string,
  claimedAt: Date,
): Promise<void> {
  try {
    await releaseRejectedWorktreeSandboxAdmission({
      worktreeId,
      provisioningToken,
      claimedAt,
    });
  } catch (error) {
    log.warn('cloud worktree sandbox claim release deferred', {
      worktreeId,
      error: errorMessage(error),
    });
  }
}

function ownSandboxNamePrefix(job: ProvisioningJob): string {
  return `worktree:${job.ctx.worktreeExternalId}:`;
}

async function deleteUnownedWorktreeSandbox(
  job: ProvisioningJob,
  sandbox: { readonly externalId: string; readonly name: string },
): Promise<void> {
  if (!sandbox.name.startsWith(ownSandboxNamePrefix(job))) {
    throw new Error('Only a sandbox named for this worktree is cleaned up.');
  }
  if (
    await retainWorktreeSandboxForCleanup(
      job.ctx.worktreeId,
      sandbox.externalId,
    )
  ) {
    return;
  }
  try {
    await job.deps.core.deleteSandbox(
      job.ctx.workspace.coreContextAccountId,
      sandbox.externalId,
    );
  } catch (error) {
    const recorded = await recordLateWorktreeResourceForPurge(
      job.ctx.worktreeId,
      { sandboxId: sandbox.externalId },
    ).catch((): boolean => false);
    log.error('unowned cloud worktree sandbox could not be deleted', {
      worktreeId: job.ctx.worktreeId,
      sandboxId: sandbox.externalId,
      recordedForPurge: recorded,
      error: errorMessage(error),
    });
  }
}

async function retainConflictingSandbox(
  job: ProvisioningJob,
  name: string,
): Promise<void> {
  let sandboxes: Awaited<ReturnType<CloudWorktreeCorePort['listSandboxes']>>;
  try {
    sandboxes = await job.deps.core.listSandboxes(
      job.ctx.workspace.coreContextAccountId,
    );
  } catch (error) {
    log.warn('conflicting cloud worktree sandbox not listed', {
      worktreeId: job.ctx.worktreeId,
      error: errorMessage(error),
    });
    return;
  }
  for (const sandbox of sandboxes) {
    if (sandbox.name === name && sandbox.status !== 'DELETED') {
      await deleteUnownedWorktreeSandbox(job, sandbox);
    }
  }
}

type SandboxDispatch =
  | { readonly kind: 'not-dispatched'; readonly error: unknown }
  | {
      readonly kind: 'created';
      readonly sandbox: { readonly externalId: string; readonly name: string };
    }
  | { readonly kind: 'rejected'; readonly code: string | null }
  | { readonly kind: 'conflict'; readonly code: string | null }
  | { readonly kind: 'ambiguous'; readonly error: unknown };

async function dispatchWorktreeSandbox(
  job: ProvisioningJob,
  spec: CloudWorktreeProvisioningSpecV1,
  name: string,
): Promise<SandboxDispatch> {
  let workspace: OwnedWorkspace;
  try {
    workspace = await getOwnedWorkspace(
      job.ctx.userId,
      job.ctx.workspace.externalId,
    );
    assertCloudWorktreeMintable(workspace);
    if (workspace.repositorySandboxTemplateId !== spec.templateId) {
      throw templateNotReady();
    }
    await assertCloudFunding({
      userId: job.ctx.userId,
      ownerOrganization: workspace.ownerOrganization,
      need: { kind: 'compute' },
    });
    await assertWorktreeProvisioningLeaseHeld(job.guard);
  } catch (error) {
    return { kind: 'not-dispatched', error };
  }
  try {
    const sandbox = await job.deps.core.createSandbox(
      workspace.coreContextAccountId,
      {
        name,
        sandboxTemplateId: spec.templateId,
        launchMode: 'IMMEDIATE',
        workspaceRuntime: spec.workspaceRuntime,
        projectCheckoutOverrides: toCoreCheckoutOverrides(spec, {
          kind: 'original',
        }),
        envPlaintext: spec.envPlaintext,
        ...(spec.ports === null ? {} : { ports: spec.ports }),
      },
    );
    return { kind: 'created', sandbox };
  } catch (error) {
    if (!(error instanceof CoreApiError)) return { kind: 'ambiguous', error };
    if (DEFINITIVE_REFUSALS.includes(error.status)) {
      return { kind: 'rejected', code: error.code ?? null };
    }
    if (error.status === 409) {
      return { kind: 'conflict', code: error.code ?? null };
    }
    return { kind: 'ambiguous', error };
  }
}

async function stopCancelledSandbox(
  job: ProvisioningJob,
  sandboxId: string,
): Promise<void> {
  try {
    await job.deps.core.stopSandbox(
      job.ctx.workspace.coreContextAccountId,
      sandboxId,
    );
  } catch (error) {
    log.warn('cancelled cloud worktree sandbox not stopped', {
      worktreeId: job.ctx.worktreeId,
      sandboxId,
      error: errorMessage(error),
    });
  }
}

async function recordSandbox(
  job: ProvisioningJob,
  sandbox: { readonly externalId: string; readonly name: string },
  name: string,
  token: string,
): Promise<boolean> {
  if (sandbox.name !== name) {
    const ours = sandbox.name.startsWith(ownSandboxNamePrefix(job));
    if (ours) {
      await deleteUnownedWorktreeSandbox(job, sandbox);
    } else {
      log.error('cloud worktree sandbox create answered an unproven sandbox', {
        worktreeId: job.ctx.worktreeId,
        sandboxId: sandbox.externalId,
        sandboxName: sandbox.name,
        expectedName: name,
      });
    }
    await failProvisioning(job, {
      step: 'sandbox',
      reason: 'sandbox-mismatch',
      coreCode: null,
      output: null,
      ...(ours ? {} : { unprovenSandboxId: sandbox.externalId }),
    });
    return false;
  }
  const recorded: WorktreeJobGuard = {
    ...job.guard,
    coreSandboxId: sandbox.externalId,
  };
  const outcome = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.ctx.workspace.id);
    await lockCloudWorktree(tx, job.ctx.worktreeId, job.ctx.workspace.id);
    const wrote = await recordWorktreeSandboxLocked(
      tx,
      job.ctx.worktreeId,
      sandbox.externalId,
      token,
      job.guard,
    );
    if (!wrote) return 'unrecorded';
    return (await completeWorktreeProvisioningLocked(
      tx,
      job.ctx.worktreeId,
      token,
      recorded,
    ))
      ? 'settled'
      : 'recorded';
  });
  if (outcome === 'unrecorded') {
    const row = await prisma.cloudWorktree.findUnique({
      where: { id: job.ctx.worktreeId },
      select: {
        coreSandboxId: true,
        coreProvisioningClaims: true,
        sandboxRevision: true,
        archivedAt: true,
        purgedAt: true,
      },
    });
    const retained = row !== null && row.archivedAt !== null;
    const guardedByClaim =
      !retained &&
      row !== null &&
      row.purgedAt === null &&
      row.coreSandboxId === null &&
      row.sandboxRevision === job.guard.sandboxRevision &&
      row.coreProvisioningClaims.includes(token);
    if (!guardedByClaim) await deleteUnownedWorktreeSandbox(job, sandbox);
    if (retained) await stopCancelledSandbox(job, sandbox.externalId);
    throw new WorktreeJobGuardError();
  }
  job.guard = recorded;
  return outcome === 'settled';
}

async function mintWorktreeSandbox(job: ProvisioningJob): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.ctx.worktreeId },
  });
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const spec = parseCloudWorktreeSpec(row.provisioningSpec);
  if (spec === null) {
    throw new CloudWorktreeUnreadableStateError('provisioning-spec-unreadable');
  }
  const name = jobSandboxName(job);
  let token = currentWorktreeSandboxClaims(row).at(-1);
  let claimedAt = row.sandboxMintedAt;
  const fresh = token === undefined;
  if (token === undefined) {
    claimedAt = job.deps.now();
    const admission = await claimWorktreeSandboxAdmission({
      accountId: job.ctx.workspace.accountId,
      worktreeId: job.ctx.worktreeId,
      claimedAt,
      limit: MAX_FRESH_SANDBOXES_PER_WINDOW,
      windowMs: CLOUD_SANDBOX_TIMEOUT_MS,
      staleMs: WORKTREE_SANDBOX_CLAIM_STALE_MS,
    });
    if (admission.retryAfterSeconds !== undefined) {
      throw new CloudWorktreeError('cloud-worktree-capacity', {
        retryAfterSeconds: admission.retryAfterSeconds,
      });
    }
    if (!admission.claimed || admission.provisioningToken === undefined) {
      return false;
    }
    token = admission.provisioningToken;
  }

  if (!fresh) {
    let failure: ProvisioningFailure | undefined;
    try {
      await assertWorktreeProvisioningLeaseHeld(job.guard);
      const sandboxes = await job.deps.core.listSandboxes(
        job.ctx.workspace.coreContextAccountId,
      );
      const existing = sandboxes.find((sandbox) => sandbox.name === name);
      if (existing) {
        await assertWorktreeProvisioningLeaseHeld(job.guard);
        const detail = await job.deps.core.getSandbox(
          job.ctx.workspace.coreContextAccountId,
          existing.externalId,
        );
        const verdict = sandboxVerdict(detail, null);
        if (verdict.kind === 'failed') failure = verdict.failure;
      }
    } catch (error) {
      if (error instanceof WorktreeJobGuardError) throw error;
      log.warn('cloud worktree sandbox claim not readable', {
        worktreeId: job.ctx.worktreeId,
        error: errorMessage(error),
      });
      return false;
    }
    if (failure) {
      await failProvisioning(job, failure);
      return false;
    }
  }

  const outcome = await dispatchWorktreeSandbox(job, spec, name);
  switch (outcome.kind) {
    case 'not-dispatched':
      if (
        fresh &&
        claimedAt !== null &&
        !(outcome.error instanceof WorktreeJobGuardError)
      ) {
        await releaseUnusedClaim(job.ctx.worktreeId, token, claimedAt);
      }
      throw outcome.error;
    case 'created':
      return recordSandbox(job, outcome.sandbox, name, token);
    case 'rejected':
      if (fresh && claimedAt !== null) {
        await releaseUnusedClaim(job.ctx.worktreeId, token, claimedAt);
      }
      await failProvisioning(job, {
        step: 'sandbox',
        reason: 'sandbox-rejected',
        coreCode: outcome.code,
        output: null,
      });
      return false;
    case 'conflict':
      await retainConflictingSandbox(job, name);
      await failProvisioning(job, {
        step: 'sandbox',
        reason: 'sandbox-conflict',
        coreCode: outcome.code,
        output: null,
      });
      return false;
    case 'ambiguous':
      log.warn('cloud worktree sandbox create unresolved', {
        worktreeId: job.ctx.worktreeId,
        sandboxName: name,
        error: errorMessage(outcome.error),
      });
      return false;
  }
}

async function settleRecordedSandboxClaims(
  job: ProvisioningJob,
): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.ctx.worktreeId },
  });
  if (row === null) return false;
  const pending = currentWorktreeSandboxClaims(row);
  if (pending.length === 0) return true;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.ctx.workspace.id);
    await lockCloudWorktree(tx, job.ctx.worktreeId, job.ctx.workspace.id);
    let settled = true;
    for (const token of pending) {
      settled =
        (await completeWorktreeProvisioningLocked(
          tx,
          job.ctx.worktreeId,
          token,
          job.guard,
        )) && settled;
    }
    return settled;
  });
}

type WorktreeSandboxDetail = Awaited<
  ReturnType<CloudWorktreeCorePort['getSandbox']>
>;

type SandboxVerdict =
  | { readonly kind: 'ready' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'asleep' }
  | { readonly kind: 'failed'; readonly failure: ProvisioningFailure };

function sandboxVerdict(
  detail: WorktreeSandboxDetail,
  repoId: string | null,
): SandboxVerdict {
  if (detail.status === 'DELETED') {
    return {
      kind: 'failed',
      failure: {
        step: 'sandbox',
        reason: 'sandbox-lost',
        coreCode: null,
        output: null,
        checkout: 'MISSING',
      },
    };
  }
  if (detail.status === 'FAILED') {
    return {
      kind: 'failed',
      failure: {
        step: 'sandbox',
        reason: 'sandbox-failed',
        coreCode: detail.errorCode,
        output: detail.errorMessage,
        checkout: 'FAILED',
      },
    };
  }
  const failedMount =
    detail.projectMounts.find(
      (mount) => mount.externalId === repoId && mount.status === 'FAILED',
    ) ?? detail.projectMounts.find((mount) => mount.status === 'FAILED');
  if (failedMount !== undefined) {
    const missing = failedMount.errorCode === 'SANDBOX_CHECKOUT_MISSING';
    return {
      kind: 'failed',
      failure: {
        step: 'setup',
        reason: missing ? 'checkout-missing' : 'setup-failed',
        coreCode: failedMount.errorCode,
        output: failedMount.errorMessage,
        checkout: missing ? 'MISSING' : 'FAILED',
      },
    };
  }
  if (detail.status === 'STOPPED') return { kind: 'asleep' };
  if (
    detail.status === 'READY' &&
    detail.projectMounts.every((mount) => mount.status === 'READY')
  ) {
    return { kind: 'ready' };
  }
  return { kind: 'starting' };
}

type RepositoryMount =
  | { readonly kind: 'found'; readonly repoId: string }
  | { readonly kind: 'refused'; readonly failure: ProvisioningFailure };

function worktreeRepositoryMount(
  detail: WorktreeSandboxDetail,
): RepositoryMount {
  const owned = detail.projectMounts.filter(
    (mount) => mount.refreshPolicy === 'USER_OWNED',
  );
  const [only] = owned;
  if (owned.length === 1 && only !== undefined) {
    return { kind: 'found', repoId: only.externalId };
  }
  return {
    kind: 'refused',
    failure:
      owned.length === 0
        ? {
            step: 'sandbox',
            reason: 'repository-mount-missing',
            coreCode: 'GIT_SANDBOX_UNSUPPORTED',
            output: null,
            checkout: 'MISSING',
          }
        : {
            step: 'sandbox',
            reason: 'repository-mount-ambiguous',
            coreCode: 'GIT_REPOSITORY_REQUIRED',
            output: null,
            checkout: 'FAILED',
          },
  };
}

interface ObservedRepository {
  readonly id: number;
  readonly subdirectoryName: string;
  coreRepoId: string | null;
}

type RepositoryMounts =
  | { readonly kind: 'found'; readonly repoIds: readonly string[] }
  | { readonly kind: 'refused'; readonly failure: ProvisioningFailure };

function worktreeRepositoryMounts(
  detail: WorktreeSandboxDetail,
  repositories: readonly ObservedRepository[],
): RepositoryMounts {
  if (repositories.length === 1) {
    const mount = worktreeRepositoryMount(detail);
    return mount.kind === 'found'
      ? { kind: 'found', repoIds: [mount.repoId] }
      : mount;
  }
  const repoIds: string[] = [];
  for (const repository of repositories) {
    const mount = mountForRepository(detail, repository.subdirectoryName);
    if (mount === null) {
      return {
        kind: 'refused',
        failure: {
          step: 'sandbox',
          reason: 'repository-mount-missing',
          coreCode: 'GIT_SANDBOX_UNSUPPORTED',
          output: null,
          checkout: 'MISSING',
        },
      };
    }
    repoIds.push(mount.externalId);
  }
  return { kind: 'found', repoIds };
}

async function recordRepositoryMount(
  job: ProvisioningJob,
  repository: ObservedRepository,
  repoId: string,
): Promise<void> {
  if (repository.coreRepoId === repoId) return;
  const recorded = await prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, job.ctx.worktreeId, null);
    return recordWorktreeRepositoryMountLocked(
      tx,
      job.guard,
      repository.id,
      repoId,
    );
  });
  if (!recorded) throw new WorktreeJobGuardError();
  repository.coreRepoId = repoId;
}

const TRANSIENT_CONFLICT_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
  'SANDBOX_PROVIDER_GENERATION_MISMATCH',
  'SANDBOX_NOT_READY_FOR_GIT_OPERATION',
  'GIT_REPOSITORY_NOT_READY',
]);

const MISSING_CHECKOUT_CODES: ReadonlySet<string> = new Set([
  'GIT_CHECKOUT_MISSING',
  'GIT_SANDBOX_UNSUPPORTED',
  'GIT_REPOSITORY_NOT_FOUND',
]);

function classifyCoreReadError(
  error: unknown,
): 'transient' | 'definitive' | 'unexpected' {
  if (
    !(error instanceof CoreApiError) ||
    error.code === CORE_CONTRACT_VIOLATION
  ) {
    return 'unexpected';
  }
  if (
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  ) {
    return 'transient';
  }
  if (
    error.status === 409 &&
    error.code !== undefined &&
    TRANSIENT_CONFLICT_CODES.has(error.code)
  ) {
    return 'transient';
  }
  return 'definitive';
}

function logCoreReadError(
  job: ProvisioningJob,
  step: ProvisioningFailure['step'],
  error: unknown,
  kind: ReturnType<typeof classifyCoreReadError>,
): void {
  const meta = {
    worktreeId: job.ctx.worktreeId,
    step,
    kind,
    status: error instanceof CoreApiError ? error.status : null,
    code: error instanceof CoreApiError ? (error.code ?? null) : null,
    error: errorMessage(error),
  };
  if (kind === 'unexpected') {
    log.error('cloud worktree provisioning read failed unexpectedly', meta);
  } else {
    log.warn('cloud worktree provisioning read failed', meta);
  }
}

function refusedRead(
  step: ProvisioningFailure['step'],
  reason: string,
  error: unknown,
  checkout: 'FAILED' | 'MISSING',
): ProvisioningFailure {
  return {
    step,
    reason,
    coreCode: error instanceof CoreApiError ? (error.code ?? null) : null,
    output: errorMessage(error),
    checkout,
  };
}

type SandboxRead =
  | { readonly kind: 'read'; readonly detail: WorktreeSandboxDetail }
  | { readonly kind: 'transient' }
  | { readonly kind: 'failed'; readonly failure: ProvisioningFailure };

async function readWorktreeSandbox(job: ProvisioningJob): Promise<SandboxRead> {
  const sandboxId = job.guard.coreSandboxId;
  if (sandboxId === null) throw new WorktreeJobGuardError();
  await assertWorktreeJobGuardHeld(job.guard);
  try {
    return {
      kind: 'read',
      detail: await job.deps.core.getSandbox(
        job.ctx.workspace.coreContextAccountId,
        sandboxId,
      ),
    };
  } catch (error) {
    const kind = classifyCoreReadError(error);
    logCoreReadError(job, 'sandbox', error, kind);
    if (kind === 'unexpected') throw error;
    if (kind === 'transient') return { kind: 'transient' };
    if (error instanceof CoreApiError && error.status === 404) {
      return {
        kind: 'failed',
        failure: {
          step: 'sandbox',
          reason: 'sandbox-lost',
          coreCode: error.code ?? null,
          output: null,
          checkout: 'MISSING',
        },
      };
    }
    return {
      kind: 'failed',
      failure: refusedRead('sandbox', 'sandbox-read-refused', error, 'FAILED'),
    };
  }
}

type GitObservation =
  | {
      readonly kind: 'ok';
      readonly branch: string | null;
      readonly headSha: string;
      readonly upstream: string | null;
      readonly generation: string;
    }
  | { readonly kind: 'not-ready' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'failed'; readonly failure: ProvisioningFailure };

type GitCheckout = Extract<GitObservation, { kind: 'ok' }>;

async function controlSession(
  job: ProvisioningJob,
): Promise<{ readonly sessionId: string } | GitObservation> {
  try {
    return await ensureWorktreeGitSession(job.ctx.worktreeId, job.guard);
  } catch (error) {
    if (!(error instanceof WorktreeGitSessionError)) {
      log.error('cloud worktree git session failed unexpectedly', {
        worktreeId: job.ctx.worktreeId,
        error: errorMessage(error),
      });
      throw error;
    }
    const meta = {
      worktreeId: job.ctx.worktreeId,
      reason: error.reason,
      error: errorMessage(error.cause ?? error),
    };
    switch (error.reason) {
      case 'start-unresolved':
      case 'account-unavailable':
        log.warn('cloud worktree git session not ready', meta);
        return { kind: 'not-ready' };
      case 'start-rejected':
        log.warn('cloud worktree git session refused', meta);
        return {
          kind: 'failed',
          failure: refusedRead(
            'git-status',
            'git-session-rejected',
            error.cause,
            'FAILED',
          ),
        };
      case 'stale-guard':
      case 'lost-race':
      case 'no-sandbox':
      case 'not-found':
      case 'not-startable':
        log.warn('cloud worktree git session stopped the job', meta);
        return { kind: 'stop' };
      case 'foreign-guard':
        log.error('cloud worktree git session got a foreign guard', meta);
        throw error;
    }
  }
}

async function observeWorktreeGitStatus(
  job: ProvisioningJob,
  repoId: string,
  wake = false,
): Promise<GitObservation> {
  const session = await controlSession(job);
  if (!('sessionId' in session)) return session;
  await assertWorktreeJobGuardHeld(job.guard);
  let status: CoreGitStatus;
  try {
    status = await job.deps.core.getSessionGitStatus(
      job.ctx.workspace.coreContextAccountId,
      session.sessionId,
      { key: 'cloud', wake, repoId },
    );
  } catch (error) {
    return gitStatusReadFailure(job, error);
  }
  if (status.sandboxId !== job.guard.coreSandboxId) {
    log.warn('cloud worktree git status sampled another sandbox', {
      worktreeId: job.ctx.worktreeId,
      sandboxId: status.sandboxId,
    });
    return { kind: 'not-ready' };
  }
  return observedCheckout(
    status.repositories.find((repository) => repository.repoId === repoId),
    status.generation,
  );
}

function gitStatusReadFailure(
  job: ProvisioningJob,
  error: unknown,
): GitObservation {
  const kind = classifyCoreReadError(error);
  logCoreReadError(job, 'git-status', error, kind);
  if (kind === 'unexpected') throw error;
  if (kind === 'transient') return { kind: 'not-ready' };
  const missing =
    error instanceof CoreApiError &&
    error.code !== undefined &&
    MISSING_CHECKOUT_CODES.has(error.code);
  return {
    kind: 'failed',
    failure: refusedRead(
      'git-status',
      missing ? 'checkout-unreadable' : 'git-status-refused',
      error,
      missing ? 'MISSING' : 'FAILED',
    ),
  };
}

function gitStatusFailure(
  reason: string,
  coreCode: string,
  output: string | null,
  checkout: 'FAILED' | 'MISSING',
): GitObservation {
  return {
    kind: 'failed',
    failure: { step: 'git-status', reason, coreCode, output, checkout },
  };
}

function observedCheckout(
  entry: CoreGitStatus['repositories'][number] | undefined,
  generation: string,
): GitObservation {
  if (entry === undefined) {
    return gitStatusFailure(
      'checkout-missing',
      'SANDBOX_CHECKOUT_MISSING',
      null,
      'MISSING',
    );
  }
  if (entry.state === 'ERROR') {
    if (NOT_READY_GIT_CODES.has(entry.error.code)) return { kind: 'not-ready' };
    return MISSING_CHECKOUT_CODES.has(entry.error.code)
      ? gitStatusFailure(
          'checkout-missing',
          entry.error.code,
          entry.error.message,
          'MISSING',
        )
      : gitStatusFailure(
          'git-status-failed',
          entry.error.code,
          entry.error.message,
          'FAILED',
        );
  }
  if (entry.headSha === null) {
    return gitStatusFailure('head-unborn', 'GIT_HEAD_UNBORN', null, 'FAILED');
  }
  return {
    kind: 'ok',
    branch: entry.branch,
    headSha: entry.headSha,
    upstream: entry.upstream,
    generation,
  };
}

async function publishReady(
  job: ProvisioningJob,
  checkouts: ReadonlyMap<number, GitCheckout>,
  generation: string,
  setups: ReadonlyMap<number, CloudWorktreeDto['setup']>,
): Promise<void> {
  const setup = aggregateRepositorySetup(
    [...setups.values()].map((value) => value ?? null),
  );
  const setupBlocked = setup?.status === 'blocked';
  const repositories = await prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: job.ctx.worktreeId },
    select: { id: true, externalId: true, branchName: true },
  });
  const portsIntent = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.ctx.workspace.id);
    await lockCloudWorktree(tx, job.ctx.worktreeId, job.ctx.workspace.id);
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: job.ctx.workspace.id },
      select: { archivedAt: true, purgedAt: true },
    });
    const worktree = await tx.cloudWorktree.findUnique({
      where: { id: job.ctx.worktreeId },
      select: { archivedAt: true, purgedAt: true, provisioningSpec: true },
    });
    if (
      workspace === null ||
      workspace.archivedAt !== null ||
      workspace.purgedAt !== null ||
      worktree === null ||
      worktree.archivedAt !== null ||
      worktree.purgedAt !== null
    ) {
      return null;
    }
    const moved = await transitionWorktreeStateLocked(
      tx,
      job.guard,
      ['CREATING'],
      setupBlocked ? 'FAILED' : 'READY',
      {
        stateErrorCode: setupBlocked
          ? 'cloud-worktree-provisioning-failed'
          : null,
        stateErrorMessage: null,
        lastProviderSessionId: generation,
        provisioningProgress: {
          ...provisioningProgressJson(
            'first-chat',
            jobSandboxName(job),
            null,
            await keptProvisioningProgressLocked(tx, job.ctx.worktreeId),
          ),
          repositorySetups: Object.fromEntries(
            repositories.map((repository) => {
              const value = setups.get(repository.id);
              return [
                repository.externalId,
                value == null ? null : { ...value },
              ];
            }),
          ),
          setup: setup == null ? null : { ...setup },
          setupBinding: {
            sandboxId: job.guard.coreSandboxId,
            sandboxRevision: job.guard.sandboxRevision,
          },
        },
      },
    );
    if (!moved) return null;
    for (const repository of repositories) {
      const observation = checkouts.get(repository.id);
      if (observation === undefined) {
        throw new Error('Cloud worktree repository checkout was not observed.');
      }
      await recordWorktreeCheckoutLocked(tx, job.guard, repository.id, {
        checkoutState: 'READY',
        checkoutErrorCode: null,
        checkoutErrorMessage: null,
        headSha: observation.headSha,
        branchName:
          observation.branch !== null && observation.branch.length <= 255
            ? observation.branch
            : repository.branchName,
        upstreamRef:
          observation.upstream !== null && observation.upstream.length <= 512
            ? observation.upstream
            : null,
      });
    }
    if (setupBlocked) return null;
    const spec = parseCloudWorktreeSpec(worktree.provisioningSpec);
    return spec === null
      ? null
      : recordWorktreeHostPortsIntentLocked(
          tx,
          job.ctx.workspace.id,
          spec.ports,
        );
  });
  if (portsIntent !== null) await convergeReadyHostPorts(job, portsIntent);
}

async function convergeReadyHostPorts(
  job: ProvisioningJob,
  intent: WorktreeHostPortsIntent,
): Promise<void> {
  const sandboxId = job.guard.coreSandboxId;
  if (sandboxId === null) return;
  await convergeWorktreeSandboxDesiredHostPorts({
    workspaceId: job.ctx.workspace.id,
    frozenPorts: intent.frozenPorts,
    markerGeneration: intent.markerGeneration,
    declare: async (ports) => {
      await assertWorktreeJobGuardHeld(job.guard);
      await job.deps.core.updateSandboxPorts(
        job.ctx.workspace.coreContextAccountId,
        sandboxId,
        ports === null ? null : [...ports],
      );
    },
  });
}

async function settleObservation(
  job: ProvisioningJob,
  observation: Exclude<GitObservation, GitCheckout>,
): Promise<boolean> {
  switch (observation.kind) {
    case 'failed':
      await failProvisioning(job, observation.failure);
      return true;
    case 'stop':
      return true;
    case 'not-ready':
      return false;
  }
}

async function observeAndPublish(
  job: ProvisioningJob,
  repositories: readonly ObservedRepository[],
  repoIds: readonly string[],
  detail: WorktreeSandboxDetail,
): Promise<boolean> {
  const checkouts = new Map<number, GitCheckout>();
  for (const [index, repoId] of repoIds.entries()) {
    const observation = await observeWorktreeGitStatus(job, repoId);
    if (observation.kind !== 'ok') return settleObservation(job, observation);
    checkouts.set(repositories[index].id, observation);
  }
  const root = checkouts.get(repositories[0].id);
  if (root === undefined) throw new Error('Cloud worktree has no root.');
  await publishReady(
    job,
    checkouts,
    root.generation,
    new Map(
      repositories.map((repository, index) => [
        repository.id,
        setupFromSandbox(detail, repoIds[index]),
      ]),
    ),
  );
  return true;
}

async function pollWorktreeReadiness(
  job: ProvisioningJob,
  repositories: readonly ObservedRepository[],
  wake: { done: boolean },
): Promise<boolean> {
  const read = await readWorktreeSandbox(job);
  if (read.kind === 'failed') {
    await failProvisioning(job, read.failure);
    return true;
  }
  if (read.kind === 'transient') return false;
  const mounts = worktreeRepositoryMounts(read.detail, repositories);
  if (mounts.kind === 'found') {
    for (const [index, repoId] of mounts.repoIds.entries()) {
      await recordRepositoryMount(job, repositories[index], repoId);
    }
  }
  const verdict = sandboxVerdict(
    read.detail,
    mounts.kind === 'found' ? mounts.repoIds[0] : null,
  );
  if (verdict.kind === 'failed') {
    await failProvisioning(job, verdict.failure);
    return true;
  }
  if (mounts.kind === 'refused') {
    await failProvisioning(job, mounts.failure);
    return true;
  }
  const [rootRepoId] = mounts.repoIds;
  switch (verdict.kind) {
    case 'ready':
      return observeAndPublish(job, repositories, mounts.repoIds, read.detail);
    case 'asleep': {
      if (wake.done) return false;
      wake.done = true;
      const woken = await observeWorktreeGitStatus(job, rootRepoId, true);
      return woken.kind === 'ok' ? false : settleObservation(job, woken);
    }
    case 'starting':
      return false;
  }
}

async function awaitWorktreeReadiness(job: ProvisioningJob): Promise<void> {
  const repositories: ObservedRepository[] = (
    await readWorktreeRepositoryMounts(job.ctx.worktreeId)
  ).map((row) => ({ ...row }));
  if (repositories.length === 0) {
    throw new Error('Cloud worktree has no repository to provision.');
  }
  const wake = { done: false };
  while (await keepLease(job)) {
    if (await pollWorktreeReadiness(job, repositories, wake)) return;
    if (job.deps.now().getTime() + POLL_INTERVAL_MS > job.ctx.deadline) return;
    await sleepFor(job.deps, POLL_INTERVAL_MS);
  }
}

async function runProvisioningJob(
  deps: CloudWorktreeServiceDependencies,
  ctx: ProvisioningContext,
  lease: { readonly token: string; readonly guard: WorktreeJobGuard },
): Promise<void> {
  const job: ProvisioningJob = {
    deps,
    ctx,
    token: lease.token,
    guard: lease.guard,
    renewedAt: deps.now().getTime(),
  };
  try {
    if (job.guard.coreSandboxId === null) {
      if (!(await mintWorktreeSandbox(job))) return;
    } else {
      await assertCloudFunding({
        userId: ctx.userId,
        ownerOrganization: ctx.workspace.ownerOrganization,
        need: { kind: 'compute' },
      });
      if (!(await settleRecordedSandboxClaims(job))) return;
    }
    await awaitWorktreeReadiness(job);
  } catch (error) {
    if (error instanceof CloudBillingError) {
      await stopUnfundedSandbox(deps, ctx, job.guard);
    }
    if (!(error instanceof WorktreeJobGuardError)) throw error;
  } finally {
    try {
      await releaseWorktreeJobLease(ctx.worktreeId, lease.token);
    } catch (error) {
      log.warn('cloud worktree job lease release deferred', {
        worktreeId: ctx.worktreeId,
        error: errorMessage(error),
      });
    }
  }
}

async function restartFailedProvisioning(
  deps: CloudWorktreeServiceDependencies,
  row: WorktreeRow,
): Promise<{
  readonly token: string;
  readonly guard: WorktreeJobGuard;
} | null> {
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const established = await establishWorktreeJobLocked(tx, row.id, {
      from: ['FAILED'],
      to: 'CREATING',
      now: deps.now(),
      ttlMs: WORKTREE_JOB_LEASE_MS,
      data: { stateErrorCode: null, stateErrorMessage: null },
    });
    if (established === null) return null;
    await clearCloudWorktreeJobBackoff(tx, row.id);
    let { guard } = established;
    const current = await tx.cloudWorktree.findUnique({
      where: { id: row.id },
    });
    if (current === null) return null;
    if (
      current.coreSandboxId !== null ||
      currentWorktreeSandboxClaims(current).length > 0
    ) {
      const next = await allocateWorktreeSandboxRevisionLocked(
        tx,
        guard,
        deps.now(),
        CLOUD_SANDBOX_TIMEOUT_MS,
      );
      if (next === null) {
        throw new Error('Cloud worktree sandbox revision could not move.');
      }
      guard = next;
    }
    for (const repository of row.repositories) {
      await recordWorktreeCheckoutLocked(tx, guard, repository.id, {
        checkoutState: 'PENDING',
        checkoutErrorCode: null,
        checkoutErrorMessage: null,
        headSha: null,
      });
    }
    return { token: established.token, guard };
  });
}

function recoverableFirstChatFailure(error: unknown): boolean {
  if (error instanceof CoreApiError) {
    return (
      error.status === 0 ||
      error.status === 408 ||
      error.status === 409 ||
      error.status === 429 ||
      error.status >= 500
    );
  }
  return (
    error instanceof CloudConversationV2UnavailableError ||
    error instanceof CloudProvisioningError ||
    error instanceof CloudAccountProvisioningError ||
    error instanceof CloudWorkspaceDefaultsConflictError
  );
}

async function pendingResult(
  ctx: ProvisioningContext,
): Promise<CloudWorktreeCreateResult> {
  return {
    pending: true,
    worktree: await readWorktreeDto(ctx.userId, ctx.worktreeExternalId),
    chat: null,
  };
}

function firstChatCreateOptions(
  row: WorktreeRow,
  defaults: CloudWorktreeFirstChatInput,
  owner: CurrentCanopyApiUser,
  requireConversationV2: boolean,
): CreateChatWithWorkspaceDefaultsOptions {
  const { catalogBrand, modelSelectionMode } = defaults;
  return {
    requestSelections: defaults.pluginSelections,
    agentActionsEnabled: async () =>
      !owner.isAnonymous && (await isCloudAgentActionsEnabledForApiUser(owner)),
    resolveProducerContext: async () =>
      catalogBrand === undefined
        ? null
        : { user: owner, brandExternalId: catalogBrand },
    chat: {
      externalId: row.rootChatExternalId,
      worktreeId: row.externalId,
      ...(defaults.title === undefined ? {} : { title: defaults.title }),
      ...(defaults.modelDefinitionId === undefined
        ? {}
        : { modelDefinitionId: defaults.modelDefinitionId }),
      ...(defaults.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: defaults.thinkingLevel }),
      ...(defaults.fastMode === undefined
        ? {}
        : { fastMode: defaults.fastMode }),
      ...(defaults.sidebarItemGroupId === undefined
        ? {}
        : { sidebarItemGroupId: defaults.sidebarItemGroupId }),
      ...(catalogBrand === undefined ? {} : { catalogBrand }),
      ...(requireConversationV2
        ? { requireConversationV2: true, requireExternalId: true }
        : {}),
      ...(modelSelectionMode === 'auto'
        ? {
            modelSelectionMode,
            assertAutoModelRoutingAvailable: async (): Promise<void> => {
              if (!(await isModelRoutingEnabledForApiUser(owner))) {
                throw firstChatBlocked(row, 'auto-routing-unavailable');
              }
            },
          }
        : {}),
      ownerIsGuest: owner.isAnonymous,
      billingOwnerEmail: owner.email,
      billingOwnerExternalId: owner.externalId,
    },
  };
}

type FirstChatBlock = 'capability-brand-missing' | 'auto-routing-unavailable';

async function firstChatBlock(
  user: CloudRepositoryUser,
  workspace: OwnedWorkspace,
  defaults: CloudWorktreeFirstChatInput,
): Promise<FirstChatBlock | null> {
  if (defaults.modelSelectionMode === 'auto') {
    const owner = await getCanopyApiUserById(user.id);
    if (owner === null || !(await isModelRoutingEnabledForApiUser(owner))) {
      return 'auto-routing-unavailable';
    }
  }
  if (defaults.catalogBrand === undefined) {
    const capabilityDefaults = await getWorkspaceCapabilityDefaults(
      user.id,
      workspace.externalId,
      undefined,
      { withOrganizationDefaults: true },
    );
    const owner = await getCanopyApiUserById(user.id);
    const agentActionsEnabled =
      owner !== null &&
      !owner.isAnonymous &&
      (await isCloudAgentActionsEnabledForApiUser(owner));
    if (
      agentActionsEnabled ||
      chatCreateNeedsCapabilityBundle(
        capabilityDefaults,
        defaults.pluginSelections,
      )
    ) {
      return 'capability-brand-missing';
    }
  }
  const workOwner = verifiedWorkOwnerForWorkspace(workspace.ownerOrganization);
  const policyOwner = await resolvePolicyOwner(user, workOwner);
  const requested = await requestedChatModelDefinitionId(
    user.id,
    workspace,
    defaults,
    policyOwner,
  );
  if (requested !== undefined) {
    await assertCloudModelSelectableForUser(
      user.id,
      requested,
      policyOwner,
      workOwner,
    );
  } else {
    await assertCloudGatewayModelAllowed(user.id, workOwner, undefined);
  }
  return null;
}

function firstChatBlocked(
  row: WorktreeRow,
  reason: FirstChatBlock,
): CloudWorktreeError {
  log.warn('cloud worktree first chat blocked', {
    worktreeId: row.id,
    chatExternalId: row.rootChatExternalId,
    reason,
  });
  return new CloudWorktreeError('cloud-worktree-provisioning-failed', {
    details: { reason },
  });
}

async function completeFirstChatHeld(
  deps: CloudWorktreeServiceDependencies,
  ctx: ProvisioningContext,
  row: WorktreeRow,
  guard: WorktreeJobGuard,
): Promise<CloudWorktreeCreateResult> {
  const defaults = readStoredFirstChatDefaults(row.createRequest);
  const requireConversationV2 = readStoredRequireConversationV2(
    row.createRequest,
  );
  if (
    defaults === null ||
    defaults.externalId !== row.rootChatExternalId ||
    requireConversationV2 === null
  ) {
    throw new CloudWorktreeUnreadableStateError(
      'first-chat-defaults-unreadable',
    );
  }
  const owner = await getCanopyApiUserById(ctx.userId);
  if (owner === null) throw new CloudNotFoundError('worktree not found');
  let outcome: CreateChatWithWorkspaceDefaultsResult;
  try {
    outcome = await createChatWithWorkspaceDefaults(
      ctx.userId,
      ctx.workspace.externalId,
      firstChatCreateOptions(row, defaults, owner, requireConversationV2),
    );
  } catch (error) {
    if (error instanceof CloudBillingError) {
      await stopUnfundedSandbox(deps, ctx, guard);
    }
    if (!recoverableFirstChatFailure(error)) throw error;
    log.warn('cloud worktree first chat deferred', {
      worktreeId: row.id,
      chatExternalId: row.rootChatExternalId,
      error: errorMessage(error),
    });
    return pendingResult(ctx);
  }
  if (outcome.kind !== 'created') {
    throw firstChatBlocked(row, 'capability-brand-missing');
  }
  const chat: CloudChatSummary = outcome.created.chat;
  await assertWorktreeJobGuardHeld(guard);
  const delivery = await deliverCloudWorktreeFirstMessage({
    worktreeId: row.id,
    ownerUserId: ctx.userId,
    chatExternalId: row.rootChatExternalId,
    coreAgentSessionId: chat.coreAgentSessionId,
    send: deps.sendFirstMessage ?? sendCloudWorktreeFirstMessage,
  });
  if (delivery.pending) return pendingResult(ctx);
  return {
    pending: false,
    worktree: await readWorktreeDto(ctx.userId, ctx.worktreeExternalId),
    chat,
  };
}

async function stopUnfundedSandbox(
  deps: CloudWorktreeServiceDependencies,
  ctx: ProvisioningContext,
  guard: WorktreeJobGuard,
): Promise<void> {
  if (guard.coreSandboxId === null) return;
  await assertWorktreeJobGuardHeld(guard);
  await deps.core.stopSandbox(
    ctx.workspace.coreContextAccountId,
    guard.coreSandboxId,
  );
}

type OnCreateLease = (
  job: 'provisioning' | 'first-chat',
  retryToken: string | null,
) => void;

async function completeFirstChat(
  deps: CloudWorktreeServiceDependencies,
  ctx: ProvisioningContext,
  row: WorktreeRow,
  onLease?: OnCreateLease,
): Promise<CloudWorktreeCreateResult> {
  const lease = await acquireWorktreeJobLease(
    row.id,
    deps.now(),
    WORKTREE_JOB_LEASE_MS,
    onLease === undefined ? 'manual-create' : undefined,
  );
  if (!('token' in lease)) return pendingResult(ctx);
  try {
    onLease?.('first-chat', lease.retryToken);
    await assertWorktreeJobGuardHeld(lease.guard);
    return await completeFirstChatHeld(deps, ctx, row, lease.guard);
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) return await pendingResult(ctx);
    throw error;
  } finally {
    await releaseWorktreeJobLease(row.id, lease.token);
  }
}

function assertProvisionable(row: WorktreeRow): void {
  if (row.archivedAt !== null || row.state === 'ARCHIVED') {
    throw new CloudWorktreeError('cloud-worktree-archived');
  }
  if (row.state === 'ARCHIVING') {
    throw new CloudWorktreeError('cloud-worktree-archiving');
  }
}

async function advance(
  deps: CloudWorktreeServiceDependencies,
  ctx: ProvisioningContext,
  entry: 'create' | 'retry',
  onLease?: OnCreateLease,
): Promise<CloudWorktreeCreateResult> {
  const row = await readOwnedWorktreeRow(ctx.userId, ctx.worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  assertProvisionable(row);
  if (row.state === 'FAILED') {
    if (entry === 'create') {
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    }
    const lease = await restartFailedProvisioning(deps, row);
    if (lease !== null) await runProvisioningJob(deps, ctx, lease);
  } else if (row.state === 'CREATING') {
    const lease = await acquireWorktreeJobLease(
      row.id,
      deps.now(),
      WORKTREE_JOB_LEASE_MS,
      onLease === undefined ? 'manual-create' : undefined,
    );
    if ('token' in lease) {
      onLease?.('provisioning', lease.retryToken);
      await runProvisioningJob(deps, ctx, lease);
    }
  }

  await getOwnedWorkspace(ctx.userId, ctx.workspace.externalId);
  const current = await readOwnedWorktreeRow(
    ctx.userId,
    ctx.worktreeExternalId,
  );
  if (current === null) throw new CloudNotFoundError('worktree not found');
  assertProvisionable(current);
  if (current.state === 'FAILED') {
    throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
  }
  if (current.state === 'READY') {
    return completeFirstChat(deps, ctx, current, onLease);
  }
  return pendingResult(ctx);
}

async function readClaimedWorktree(externalId: string): Promise<{
  readonly id: number;
  readonly cloudWorkspaceId: number;
  readonly createRequestHash: string;
  readonly archivedAt: Date | null;
  readonly purgedAt: Date | null;
} | null> {
  return prisma.cloudWorktree.findUnique({
    where: { externalId },
    select: {
      id: true,
      cloudWorkspaceId: true,
      createRequestHash: true,
      archivedAt: true,
      purgedAt: true,
    },
  });
}

function idempotencyConflict(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-idempotency-conflict');
}

function assertReplayable(
  claimed: NonNullable<Awaited<ReturnType<typeof readClaimedWorktree>>>,
  workspaceId: number,
  requestHash: string,
): void {
  if (claimed.cloudWorkspaceId !== workspaceId) {
    throw new CloudNotFoundError('worktree not found');
  }
  if (
    claimed.createRequestHash !== requestHash ||
    claimed.archivedAt !== null ||
    claimed.purgedAt !== null
  ) {
    throw idempotencyConflict();
  }
}

function assertCreationAdmitted(
  deps: CloudWorktreeServiceDependencies,
  user: CloudRepositoryUser,
): void {
  if (!deps.creationReady() || user.isAnonymous || !isCloudGitEnabled()) {
    throw new CloudWorktreeError('cloud-worktree-disabled');
  }
}

async function createWorktree(
  deps: CloudWorktreeServiceDependencies,
  user: CloudRepositoryUser,
  workspaceExternalId: string,
  body: CloudWorktreeCreateRequest,
  chatInput: CloudWorktreeFirstChatInput,
  firstMessageInput: CloudWorktreeFirstMessageInput | undefined,
  serverOptions?: CloudWorktreeServerCreateOptions,
): Promise<CloudWorktreeCreateResult> {
  const parsed = parseCloudWorktreeCreateRequest(body);
  if (!parsed.ok) throw new CloudWorktreeError(parsed.code);
  const request = parsed.value;
  const defaults = parseFirstChatInput(chatInput);
  if (defaults === null) throw requestInvalid();
  const parsedFirstMessage =
    firstMessageInput === undefined
      ? null
      : parseCloudWorktreeFirstMessageInput(firstMessageInput);
  if (firstMessageInput !== undefined && parsedFirstMessage === null) {
    throw requestInvalid();
  }
  const firstMessage: CloudWorktreeFirstMessageInput | null =
    parsedFirstMessage === null
      ? null
      : serverOptions?.firstMessageOrigin === undefined
        ? parsedFirstMessage
        : {
            ...parsedFirstMessage,
            origin: serverOptions.firstMessageOrigin,
          };
  const stored: CloudWorktreeStoredCreateRequest = {
    ...request,
    chatDefaults: firstChatDefaultsJson(
      defaults,
      serverOptions?.requireConversationV2,
    ),
  };
  const requestHash = hashCreateRequest(
    stored,
    firstMessage === null
      ? null
      : cloudWorktreeFirstMessageDigest(firstMessage),
    serverOptions?.expectedRootHeadSha,
  );
  let workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
  try {
    workspace = await getOwnedWorkspace(user.id, workspaceExternalId);
  } catch (error) {
    if (error instanceof CloudNotFoundError) {
      await assertCloudWorktreeNotMoved(
        user.id,
        request.externalId,
        workspaceExternalId,
      );
    }
    throw error;
  }
  const deadline = deps.now().getTime() + PROVISIONING_BUDGET_MS;

  const claimed = await readClaimedWorktree(request.externalId);
  if (claimed !== null) {
    if (claimed.cloudWorkspaceId !== workspace.id) {
      await assertCloudWorktreeNotMoved(
        user.id,
        request.externalId,
        workspace.externalId,
      );
    }
    assertReplayable(claimed, workspace.id, requestHash);
    return advance(
      deps,
      {
        userId: user.id,
        workspace,
        worktreeId: claimed.id,
        worktreeExternalId: request.externalId,
        deadline,
      },
      'create',
    );
  }

  await selectNewChatProtocolVersion(workspace.coreContextAccountId);

  assertCreationAdmitted(deps, user);
  assertCloudWorktreeMintable(workspace);
  await assertWorktreeComputeFundable(user.id, workspace.ownerOrganization);
  const block = await firstChatBlock(user, workspace, defaults);
  if (block !== null) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid', {
      details: { reason: block },
    });
  }
  const source = await readWorktreeSource(workspace);
  const checkouts = await resolveCheckouts(
    deps,
    user.id,
    workspace.id,
    source,
    request,
  );
  const rootCheckout = checkouts[0]?.checkout;
  if (
    serverOptions?.expectedRootHeadSha !== undefined &&
    (request.checkout.kind !== 'existing-branch' ||
      rootCheckout?.kind !== 'existing-branch' ||
      rootCheckout.baseSha !== serverOptions.expectedRootHeadSha)
  ) {
    throw new CloudWorktreeError('cloud-worktree-branch-moved');
  }
  const spec = buildCloudWorktreeSpec({
    workspace: {
      externalId: workspace.externalId,
      coreSandboxTemplateId: workspace.repositorySandboxTemplateId,
      sandboxTemplateRevision: workspace.repositorySandboxTemplateRevision,
      ...(source.origin.kind === 'manifest'
        ? { manifestCommitSha: source.origin.commitSha }
        : { manifestCommitSha: null, compositionHash: source.origin.hash }),
    },
    repositories: checkouts.map(({ repository, checkout }) => ({
      externalId: repository.externalId,
      coreMountId: repository.coreMountId,
      checkout,
    })),
    ports: effectivePorts(workspace),
  });
  const claim = await claimCloudWorktree({
    workspaceId: workspace.id,
    externalId: request.externalId,
    requestHash,
    createRequest: stored,
    rootChatExternalId: defaults.externalId,
    ...(firstMessage === null
      ? {}
      : { firstMessage: heldCloudWorktreeFirstMessage(firstMessage) }),
    label: request.label ?? null,
    spec,
    specHash: hashCloudWorktreeSpec(spec),
    repositories: checkouts.map(({ repository }, index) => ({
      workspaceRepositoryId: repository.id,
      coreMountId: repository.coreMountId,
      checkout: spec.mounts[index].checkout,
    })),
  });
  if (claim.kind === 'conflict') {
    const holder = await readClaimedWorktree(request.externalId);
    if (holder !== null && holder.cloudWorkspaceId !== workspace.id) {
      await assertCloudWorktreeNotMoved(
        user.id,
        request.externalId,
        workspace.externalId,
      );
      throw new CloudNotFoundError('worktree not found');
    }
    throw idempotencyConflict();
  }
  return advance(
    deps,
    {
      userId: user.id,
      workspace,
      worktreeId: claim.worktree.id,
      worktreeExternalId: request.externalId,
      deadline,
    },
    'create',
  );
}

function sweptCreateOutcome(
  error: CloudWorktreeError,
): CloudWorktreeProvisioningOutcome {
  switch (error.code) {
    case 'cloud-worktree-archived':
      return { kind: 'skipped', reason: 'retained' };
    case 'cloud-worktree-archiving':
      return { kind: 'skipped', reason: 'not-provisioning' };
    case 'cloud-worktree-capacity':
    case 'cloud-worktree-provisioning-in-progress':
    case 'cloud-worktree-changed':
      return { kind: 'pending' };
    default:
      return { kind: 'failed', code: error.code };
  }
}

function sweptCreateBlock(error: unknown): string | null {
  if (error instanceof CloudWorktreeUnreadableStateError) return error.reason;
  if (error instanceof CloudBillingError) return error.code;
  if (error instanceof ModelPolicyDeniedError) {
    if (error.code === 'model_policy_blocked') return 'model-policy-blocked';
    if (
      error.code === 'gateway_key_missing' ||
      error.code === 'provider_key_missing'
    ) {
      return 'model-key-missing';
    }
    return 'model-policy-denied';
  }
  if (error instanceof CloudModelLockedError) return 'model-policy-denied';
  if (error instanceof CloudInvalidModelError) return 'model-unavailable';
  if (
    error instanceof CloudModelRoutingUnavailableError ||
    (error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-provisioning-failed' &&
      error.details?.reason === 'auto-routing-unavailable')
  ) {
    return 'auto-routing-unavailable';
  }
  return null;
}

async function resumeProvisioning(
  deps: CloudWorktreeServiceDependencies,
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<CloudWorktreeProvisioningOutcome> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      externalId: true,
      state: true,
      archivedAt: true,
      purgedAt: true,
      cloudWorkspace: {
        select: {
          externalId: true,
          purgedAt: true,
          account: { select: { userId: true } },
        },
      },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null
  ) {
    return { kind: 'skipped', reason: 'not-found' };
  }
  if (row.archivedAt !== null) return { kind: 'skipped', reason: 'retained' };
  if (row.state !== 'CREATING' && row.state !== 'READY') {
    return { kind: 'skipped', reason: 'not-provisioning' };
  }
  const userId = row.cloudWorkspace.account.userId;
  let job: 'provisioning' | 'first-chat' = 'provisioning';
  let retryToken: string | null | undefined;
  try {
    const workspace = await getOwnedWorkspace(
      userId,
      row.cloudWorkspace.externalId,
    );
    const result = await advance(
      deps,
      {
        userId,
        workspace,
        worktreeId,
        worktreeExternalId: row.externalId,
        deadline: Math.min(
          options.deadlineMs,
          deps.now().getTime() + PROVISIONING_BUDGET_MS,
        ),
      },
      'create',
      (claimedJob, token) => {
        job = claimedJob;
        retryToken = token;
      },
    );
    return result.pending ? { kind: 'pending' } : { kind: 'completed' };
  } catch (error) {
    if (error instanceof CloudNotFoundError) {
      return { kind: 'skipped', reason: 'not-found' };
    }
    const block = sweptCreateBlock(error);
    if (block !== null)
      return {
        kind: 'blocked',
        reason: block,
        job,
        retryToken,
        ...(error instanceof CloudOwnKeyLimitError && {
          resetsAt: error.resetsAt,
        }),
      };
    if (error instanceof CloudWorktreeError) return sweptCreateOutcome(error);
    throw error;
  }
}

function validLifecycleRequest(
  request: CloudWorktreeLifecycleRequest,
): CloudWorktreeLifecycleRequest {
  const { state, expectedRevision, cancelProvisioning } = request;
  const aggregate = request.expectedAggregateRevision;
  if (
    !['active', 'archived', 'deleted', 'purged'].includes(state) ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    (aggregate !== undefined &&
      (!Number.isSafeInteger(aggregate) || aggregate < 0)) ||
    (cancelProvisioning !== undefined &&
      typeof cancelProvisioning !== 'boolean') ||
    (cancelProvisioning === true && state !== 'archived' && state !== 'deleted')
  ) {
    throw requestInvalid();
  }
  return {
    state,
    expectedRevision,
    ...(cancelProvisioning === true ? { cancelProvisioning } : {}),
    ...(aggregate === undefined
      ? {}
      : { expectedAggregateRevision: aggregate }),
  };
}

function claimedSandboxNames(row: WorktreeRow): ReadonlySet<string> {
  const names = new Set<string>();
  for (const token of pendingWorktreeSandboxClaims(row)) {
    const revision = readSandboxClaimRevision(token);
    if (revision !== null) {
      names.add(worktreeSandboxName(row.externalId, revision));
    }
  }
  return names;
}

async function retainClaimedSandboxes(
  deps: CloudWorktreeServiceDependencies,
  accountId: string,
  row: WorktreeRow,
  signal?: AbortSignal,
): Promise<void> {
  const names = claimedSandboxNames(row);
  if (names.size === 0) return;
  try {
    const sandboxes = await cancellationCoreRead(
      () => deps.core.listSandboxes(accountId),
      signal,
    );
    for (const sandbox of sandboxes) {
      if (
        names.has(sandbox.name) &&
        sandbox.status !== 'DELETED' &&
        sandbox.externalId !== row.coreSandboxId
      ) {
        if (
          signal?.aborted ||
          !(await stillCancelledAt(row.id, row.lifecycleRevision))
        )
          return;
        await retainWorktreeSandboxForCleanup(row.id, sandbox.externalId);
      }
    }
  } catch (error) {
    log.warn('cancelled cloud worktree sandboxes not listed', {
      worktreeId: row.id,
      error: errorMessage(error),
    });
  }
}

async function cancellationCoreRead<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal === undefined) return read();
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function stillCancelledAt(
  worktreeId: number,
  lifecycleRevision: number,
): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      archivedAt: true,
      purgedAt: true,
      lifecycleRevision: true,
      state: true,
      corePurgedAt: true,
      cloudWorkspace: { select: { purgedAt: true } },
    },
  });
  return (
    row !== null &&
    row.archivedAt !== null &&
    row.purgedAt === null &&
    row.corePurgedAt === null &&
    row.cloudWorkspace.purgedAt === null &&
    row.state !== 'ARCHIVED' &&
    row.lifecycleRevision === lifecycleRevision
  );
}

async function stopWorktreeSandboxes(
  deps: CloudWorktreeServiceDependencies,
  accountId: string,
  worktreeId: number,
  lifecycleRevision: number,
  signal?: AbortSignal,
): Promise<void> {
  const owned = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { coreSandboxId: true, retiredCoreSandboxIds: true },
  });
  if (owned === null) return;
  const sandboxIds = new Set(
    [owned.coreSandboxId, ...owned.retiredCoreSandboxIds].filter(
      (id): id is string => id !== null,
    ),
  );
  for (const sandboxId of sandboxIds) {
    if (signal?.aborted) return;
    if (!(await stillCancelledAt(worktreeId, lifecycleRevision))) return;
    try {
      await cancellationCoreRead(
        () =>
          deps.core.stopSandbox(
            accountId,
            sandboxId,
            signal === undefined ? undefined : { signal },
          ),
        signal,
      );
    } catch (error) {
      log.warn('cancelled cloud worktree sandbox not stopped', {
        worktreeId,
        sandboxId,
        error: errorMessage(error),
      });
    }
  }
}

async function reconcileCancelledWorktree(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  worktreeExternalId: string,
  signal?: AbortSignal,
): Promise<void> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (
    row === null ||
    row.purgedAt !== null ||
    row.corePurgedAt !== null ||
    row.archivedAt === null ||
    row.state === 'ARCHIVED'
  ) {
    return;
  }
  const account = await prisma.cloudAccount.findUnique({
    where: { id: row.cloudWorkspace.accountId },
    select: { coreContextAccountId: true },
  });
  if (account === null || account.coreContextAccountId === '') return;
  await retainClaimedSandboxes(deps, account.coreContextAccountId, row, signal);
  await stopWorktreeSandboxes(
    deps,
    account.coreContextAccountId,
    row.id,
    row.lifecycleRevision,
    signal,
  );
}

async function verifyRestoredWorktree(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  worktreeExternalId: string,
): Promise<void> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return;
  try {
    const verification = await verifyCloudWorktreeSandboxJob(deps, row.id, {
      wake: false,
    });
    log.info('restored cloud worktree verified', {
      worktreeId: row.id,
      verification: verification.kind,
    });
  } catch (error) {
    log.warn('restored cloud worktree not verified', {
      worktreeId: row.id,
      error: errorMessage(error),
    });
  }
}

async function withdrawFirstMessageOf(
  userId: number,
  worktreeExternalId: string,
  mode: 'stop' | 'dismiss' | 'retire' | 'cancelled',
): ReturnType<typeof withdrawCloudWorktreeFirstMessage> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  const message = readCloudWorktreeFirstMessage(row.firstMessage);
  if (
    mode === 'cancelled' &&
    (message?.status === 'held' ||
      message?.status === 'sending' ||
      message?.status === 'failed') &&
    message.coreAgentSessionId !== undefined
  ) {
    await getCoreFacade().cancelAgentSession(
      row.cloudWorkspace.account.coreContextAccountId,
      message.coreAgentSessionId,
    );
  }
  return withdrawCloudWorktreeFirstMessage(row.id, mode);
}

async function setLifecycle(
  deps: CloudWorktreeServiceDependencies,
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeLifecycleRequest,
): Promise<CloudWorktreeLifecycleResult> {
  const change = validLifecycleRequest(request);
  const changed = await setWorktreeLifecycle(
    userId,
    worktreeExternalId,
    change,
    deps.now(),
  );
  if (changed && change.state !== 'active') {
    await withdrawFirstMessageOf(userId, worktreeExternalId, 'retire');
  }
  if (change.cancelProvisioning === true) {
    await reconcileCancelledWorktree(deps, userId, worktreeExternalId);
  }
  if (changed && change.state === 'active') {
    await verifyRestoredWorktree(deps, userId, worktreeExternalId);
  }
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return { worktree: null };
  const chatIds = await readChatIds([row.id]);
  return {
    worktree: toCloudWorktreeDto(
      row,
      row.cloudWorkspace.externalId,
      chatIds.get(row.id) ?? [],
    ),
  };
}

function normalizeMetadataPatch(
  patch: CloudWorktreeUpdatePatch,
): WorktreeMetadataPatch {
  let label: string | null | undefined;
  if (patch.label === null) {
    label = null;
  } else if (patch.label !== undefined) {
    label = normalizeCloudWorktreeLabel(patch.label);
    if (label === null) throw requestInvalid();
  }
  if (patch.hidden !== undefined && typeof patch.hidden !== 'boolean') {
    throw requestInvalid();
  }
  if (patch.baseBranch !== undefined && !isGitBranchName(patch.baseBranch)) {
    throw new CloudWorktreeError('cloud-worktree-branch-invalid');
  }
  if (patch.repoId !== undefined && patch.baseBranch === undefined) {
    throw requestInvalid();
  }
  const expected = patch.expectedAggregateRevision;
  if (
    expected !== undefined &&
    (!Number.isSafeInteger(expected) || expected < 0)
  ) {
    throw requestInvalid();
  }
  const normalized: WorktreeMetadataPatch = {
    ...(label === undefined ? {} : { label }),
    ...(patch.hidden === undefined ? {} : { hidden: patch.hidden }),
    ...(patch.baseBranch === undefined ? {} : { baseBranch: patch.baseBranch }),
    ...(patch.repoId === undefined ? {} : { repoId: patch.repoId }),
  };
  if (Object.keys(normalized).length === 0) throw requestInvalid();
  return expected === undefined
    ? normalized
    : { ...normalized, expectedAggregateRevision: expected };
}

export function createCloudWorktreeService(
  deps: CloudWorktreeServiceDependencies,
): CloudWorktreeService {
  return {
    createCloudWorktree(
      user,
      workspaceExternalId,
      request,
      chatDefaults,
      firstMessage,
      serverOptions,
    ) {
      return createWorktree(
        deps,
        user,
        workspaceExternalId,
        request,
        chatDefaults,
        firstMessage,
        serverOptions,
      );
    },

    async withdrawCloudWorktreeFirstMessage(
      userId,
      chatExternalId,
      mode = 'stop',
    ) {
      if (!isUuid(chatExternalId)) return null;
      const claimed = await prisma.cloudWorktree.findUnique({
        where: { rootChatExternalId: chatExternalId.toLowerCase() },
        select: { externalId: true },
      });
      if (claimed === null) return null;
      const withdrawn = await withdrawFirstMessageOf(
        userId,
        claimed.externalId,
        mode,
      );
      if (withdrawn === null) return null;
      return {
        ...withdrawn,
        worktree: await readWorktreeDto(userId, claimed.externalId),
      };
    },

    async retryCloudWorktreeProvisioning(userId, worktreeExternalId) {
      const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
      if (row === null) throw new CloudNotFoundError('worktree not found');
      if (
        parseWorktreeSetupStatus(row.provisioningProgress)?.status === 'blocked'
      )
        throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
      assertProvisionable(row);
      const workspace = await getOwnedWorkspace(
        userId,
        row.cloudWorkspace.externalId,
      );
      try {
        await assertWorktreeComputeFundable(
          userId,
          workspace.ownerOrganization,
        );
      } catch (error) {
        if (error instanceof CloudBillingError && row.coreSandboxId !== null) {
          const lease = await acquireWorktreeJobLease(
            row.id,
            deps.now(),
            WORKTREE_JOB_LEASE_MS,
            'manual-create',
          );
          if ('token' in lease) {
            try {
              await stopUnfundedSandbox(
                deps,
                {
                  userId,
                  workspace,
                  worktreeId: row.id,
                  worktreeExternalId: row.externalId,
                  deadline: deps.now().getTime() + PROVISIONING_BUDGET_MS,
                },
                lease.guard,
              );
            } catch (stopError) {
              if (!(stopError instanceof WorktreeJobGuardError))
                throw stopError;
            } finally {
              await releaseWorktreeJobLease(row.id, lease.token);
            }
          }
        }
        throw error;
      }
      return advance(
        deps,
        {
          userId,
          workspace,
          worktreeId: row.id,
          worktreeExternalId: row.externalId,
          deadline: deps.now().getTime() + PROVISIONING_BUDGET_MS,
        },
        'retry',
      );
    },

    async runCloudWorktreeSetup(
      userId,
      worktreeExternalId,
      repositoryId,
      attemptKey,
    ) {
      const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
      if (row === null) throw new CloudNotFoundError('worktree not found');
      assertProvisionable(row);
      if (
        parseWorktreeSetupStatus(row.provisioningProgress)?.status === 'blocked'
      )
        throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
      const workspace = await getOwnedWorkspace(
        userId,
        row.cloudWorkspace.externalId,
      );
      await assertWorktreeComputeFundable(userId, workspace.ownerOrganization);
      await reconcileWorktreeSetupForRead(deps.core, row);
      const current = await readOwnedWorktreeRow(userId, worktreeExternalId);
      if (current === null) throw new CloudNotFoundError('worktree not found');
      if (
        parseWorktreeSetupStatus(current.provisioningProgress)?.status ===
        'blocked'
      )
        return readWorktreeDto(userId, worktreeExternalId);
      let executionRow = row;
      const selected = current.repositories.find(
        (repository) =>
          repository.externalId ===
          (repositoryId ?? current.repositories[0]?.externalId),
      );
      const selectedSetup =
        selected === undefined
          ? null
          : projectRepositorySetup(current, selected.externalId);
      if (
        selected !== undefined &&
        current.coreSandboxId !== null &&
        current.state === 'READY' &&
        current.sandboxRecoveryNeededAt === null &&
        !hasWorktreeSetupAttempt(row) &&
        !hasWorktreeSetupAttempt(current) &&
        (selectedSetup?.manual ||
          selectedSetup?.status === 'succeeded' ||
          selectedSetup?.status === 'failed')
      ) {
        const detail = await deps.core.getSandbox(
          current.cloudWorkspace.account.coreContextAccountId,
          current.coreSandboxId,
          { signal: AbortSignal.timeout(5_000) },
        );
        if (detail.status === 'STOPPED' || detail.status === 'READY') {
          const verification = await verifyCloudWorktreeSandboxJob(
            deps,
            current.id,
            {
              wake: true,
              setupPreparation: true,
              signal: AbortSignal.timeout(30_000),
            },
          );
          if (verification.kind !== 'verified')
            throw new CloudWorktreeError(
              verification.kind === 'lost'
                ? 'cloud-worktree-provisioning-failed'
                : 'cloud-worktree-provisioning-in-progress',
            );
          const verified = await readOwnedWorktreeRow(
            userId,
            worktreeExternalId,
          );
          if (verified === null)
            throw new CloudNotFoundError('worktree not found');
          executionRow = verified;
        }
      }
      await retryWorktreeSetup(
        deps.core,
        executionRow,
        deps.now(),
        repositoryId,
        attemptKey,
      );
      return readWorktreeDto(userId, worktreeExternalId);
    },

    async cancelCloudWorktreeSetup(
      userId,
      worktreeExternalId,
      repositoryId,
      expectedRunKey,
    ) {
      const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
      if (row === null) throw new CloudNotFoundError('worktree not found');
      assertProvisionable(row);
      await getOwnedWorkspace(userId, row.cloudWorkspace.externalId);
      await cancelWorktreeSetup(
        deps.core,
        row,
        deps.now(),
        repositoryId,
        expectedRunKey,
      );
      return readWorktreeDto(userId, worktreeExternalId);
    },

    async getCloudWorktree(userId, worktreeExternalId) {
      const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
      await reconcileWorktreeSetupForRead(deps.core, row);
      return readWorktreeDto(userId, worktreeExternalId);
    },

    async getCloudWorktreeCreation(userId, worktreeExternalId) {
      const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
      await reconcileWorktreeSetupForRead(deps.core, row);
      return readWorktreeCreation(userId, worktreeExternalId);
    },

    getCloudWorktreeSummary(userId, worktreeExternalId) {
      return readWorktreeSummary(userId, worktreeExternalId);
    },

    async updateCloudWorktree(userId, worktreeExternalId, patch) {
      const normalized = normalizeMetadataPatch(patch);
      if (
        !(await updateWorktreeMetadata(userId, worktreeExternalId, normalized))
      ) {
        throw new CloudNotFoundError('worktree not found');
      }
      return readWorktreeDto(userId, worktreeExternalId);
    },

    setCloudWorktreeLifecycle(userId, worktreeExternalId, request) {
      return setLifecycle(deps, userId, worktreeExternalId, request);
    },

    async archiveCloudWorktree(userId, worktreeExternalId, request) {
      await startCloudWorktreeArchiveJob(deps, {
        userId,
        worktreeExternalId,
        expectedRevision: request.expectedRevision,
        ...(request.wake === undefined ? {} : { wake: request.wake }),
        ...(request.system === true ? { system: true } : {}),
        ...(request.expectedAggregateRevision === undefined
          ? {}
          : { expectedAggregateRevision: request.expectedAggregateRevision }),
      });
      await withdrawFirstMessageOf(userId, worktreeExternalId, 'retire');
      return jobResult(userId, worktreeExternalId);
    },

    async continueCloudWorktreeArchive(userId, worktreeExternalId, request) {
      await continueCloudWorktreeArchiveJob(deps, {
        userId,
        worktreeExternalId,
        expectedArchiveAttempt: request.expectedArchiveAttempt,
        expectedRevision: request.expectedRevision,
        ...(request.expectedAggregateRevision === undefined
          ? {}
          : { expectedAggregateRevision: request.expectedAggregateRevision }),
      });
      return jobResult(userId, worktreeExternalId);
    },

    async chooseCloudWorktreeArchive(userId, worktreeExternalId, request) {
      await chooseCloudWorktreeArchiveJob(deps, {
        userId,
        worktreeExternalId,
        expectedArchiveAttempt: request.expectedArchiveAttempt,
        choice: request.choice,
      });
      return jobResult(userId, worktreeExternalId);
    },

    resumeCloudWorktreeArchive(worktreeId, options) {
      return resumeCloudWorktreeArchiveJob(deps, worktreeId, options);
    },

    verifyCloudWorktreeSandbox(worktreeId, options) {
      return verifyCloudWorktreeSandboxJob(deps, worktreeId, options);
    },

    async recoverCloudWorktree(userId, worktreeExternalId, request) {
      await startCloudWorktreeRecoveryJob(deps, {
        userId,
        worktreeExternalId,
        source: request.source,
        expectedRevision: request.expectedRevision,
        ...(request.branchName === undefined
          ? {}
          : { branchName: request.branchName }),
      });
      return jobResult(userId, worktreeExternalId);
    },

    async chooseCloudWorktreeRecovery(userId, worktreeExternalId, request) {
      await chooseCloudWorktreeRecoveryJob(deps, {
        userId,
        worktreeExternalId,
        expectedRevision: request.expectedRevision,
        choice: request.choice,
      });
      return jobResult(userId, worktreeExternalId);
    },

    resumeCloudWorktreeRecovery(worktreeId, options) {
      return resumeCloudWorktreeRecoveryJob(deps, worktreeId, options);
    },

    resumeCloudWorktreeProvisioning(worktreeId, options) {
      return resumeProvisioning(deps, worktreeId, options);
    },

    async cleanupRetiredCloudWorktreeResources(worktreeId, options) {
      const target = await prisma.cloudWorktree.findUnique({
        where: { id: worktreeId },
        select: {
          externalId: true,
          archivedAt: true,
          purgedAt: true,
          state: true,
          corePurgedAt: true,
          cloudWorkspace: {
            select: { purgedAt: true, account: { select: { userId: true } } },
          },
        },
      });
      if (
        target === null ||
        target.purgedAt !== null ||
        target.corePurgedAt !== null ||
        target.cloudWorkspace.purgedAt !== null
      ) {
        return { deleted: 0, failed: 0 };
      }
      if (target.archivedAt !== null && target.state !== 'ARCHIVED') {
        const left = Math.floor(options.deadlineMs - deps.now().getTime());
        if (left > 0) {
          await reconcileCancelledWorktree(
            deps,
            target.cloudWorkspace.account.userId,
            target.externalId,
            AbortSignal.timeout(left),
          );
        }
        return { deleted: 0, failed: 0 };
      }
      return cleanupRetiredWorktreeResources(deps, worktreeId, options);
    },
  };
}

async function jobResult(
  userId: number,
  worktreeExternalId: string,
): Promise<{ readonly worktree: CloudWorktreeDto }> {
  return { worktree: await readWorktreeDto(userId, worktreeExternalId) };
}

export function createDefaultCloudWorktreeDependencies(): CloudWorktreeServiceDependencies {
  const core = getCoreFacade();
  return {
    core,
    github: {
      getBranchHead: getRepositoryBranchHead,
      getRepository: getUserRepository,
      readManifest: readCloudManifestSnapshot,
    },
    archiveSafety: harnessArchiveSafety() ?? createCoreArchiveSafety(core),
    assertArchiveWakeFundable: assertWorktreeComputeFundable,
    connection: { requireGitHubCloudAccess, markGitHubCloudNeedsReauth },
    creationReady: () => isCloudWorktreeCreationReady(),
    now: () => new Date(),
  };
}

let defaultService: CloudWorktreeService | null = null;

function service(): CloudWorktreeService {
  defaultService ??= createCloudWorktreeService(
    createDefaultCloudWorktreeDependencies(),
  );
  return defaultService;
}

export function createCloudWorktree(
  user: CloudRepositoryUser,
  workspaceExternalId: string,
  request: CloudWorktreeCreateRequest,
  chatDefaults: CloudWorktreeFirstChatInput,
  firstMessage?: CloudWorktreeFirstMessageInput,
  serverOptions?: CloudWorktreeServerCreateOptions,
): Promise<CloudWorktreeCreateResult> {
  return service().createCloudWorktree(
    user,
    workspaceExternalId,
    request,
    chatDefaults,
    firstMessage,
    serverOptions,
  );
}

export interface CloudProjectRunCheckout {
  readonly templateProjectId: string;
  readonly repository: string;
  readonly installationId: string;
  readonly mountPath: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

export async function resolveCloudProjectRunCheckouts(
  userId: number,
  workspaceExternalId: string,
): Promise<readonly CloudProjectRunCheckout[]> {
  const deps = createDefaultCloudWorktreeDependencies();
  const workspace = await getOwnedWorkspace(userId, workspaceExternalId);
  const source = await readWorktreeSource(workspace);
  const bases = await resolveNewBranchBases(deps, userId, source, undefined);
  const rows = await prisma.cloudWorkspaceRepository.findMany({
    where: {
      id: { in: source.repositories.map((repository) => repository.id) },
    },
    select: { id: true, installationId: true, subdirectoryName: true },
  });
  return source.repositories.map((repository, index) => {
    const row = rows.find((candidate) => candidate.id === repository.id);
    const base = bases[index];
    if (row === undefined || base === undefined) throw templateNotReady();
    return {
      templateProjectId: repository.coreMountId,
      repository: `${repository.ownerLogin}/${repository.repoName}`,
      installationId: row.installationId,
      mountPath: row.subdirectoryName,
      baseRef: base.baseRef,
      baseSha: base.baseSha,
    };
  });
}

export async function readCloudRunProjectFile(
  userId: number,
  repository: { readonly ownerLogin: string; readonly repoName: string },
  path: string,
  commitSha: string,
): Promise<Uint8Array | null> {
  const deps = createDefaultCloudWorktreeDependencies();
  const content = await readGitHubAsUser(deps, userId, (token) =>
    getRepositoryFileContent(
      token,
      repository.ownerLogin,
      repository.repoName,
      path,
      commitSha,
    ),
  );
  return content?.kind === 'file' ? content.bytes : null;
}

export function withdrawCloudWorktreeFirstMessageForChat(
  userId: number,
  chatExternalId: string,
  mode?: 'stop' | 'dismiss' | 'cancelled',
): ReturnType<CloudWorktreeService['withdrawCloudWorktreeFirstMessage']> {
  return service().withdrawCloudWorktreeFirstMessage(
    userId,
    chatExternalId,
    mode,
  );
}

export function retryCloudWorktreeProvisioning(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeCreateResult> {
  return service().retryCloudWorktreeProvisioning(userId, worktreeExternalId);
}

export function runCloudWorktreeSetup(
  userId: number,
  worktreeExternalId: string,
  repositoryId?: string,
  attemptKey?: string,
): Promise<CloudWorktreeDto> {
  return service().runCloudWorktreeSetup(
    userId,
    worktreeExternalId,
    repositoryId,
    attemptKey,
  );
}

export function cancelCloudWorktreeSetup(
  userId: number,
  worktreeExternalId: string,
  repositoryId?: string,
  expectedRunKey?: string,
): Promise<CloudWorktreeDto> {
  return service().cancelCloudWorktreeSetup(
    userId,
    worktreeExternalId,
    repositoryId,
    expectedRunKey,
  );
}

export function getCloudWorktree(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeDto> {
  return service().getCloudWorktree(userId, worktreeExternalId);
}

export function getCloudWorktreeCreation(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeCreationRead> {
  return service().getCloudWorktreeCreation(userId, worktreeExternalId);
}

export function getCloudWorktreeSummary(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeSummaryDto> {
  return service().getCloudWorktreeSummary(userId, worktreeExternalId);
}

export function updateCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  patch: CloudWorktreeUpdatePatch,
): Promise<CloudWorktreeDto> {
  return service().updateCloudWorktree(userId, worktreeExternalId, patch);
}

export function archiveCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeArchiveRequest,
): Promise<CloudWorktreeArchiveResult> {
  return service().archiveCloudWorktree(userId, worktreeExternalId, request);
}

export function continueCloudWorktreeArchive(
  userId: number,
  worktreeExternalId: string,
  request: Pick<
    CloudWorktreeArchiveContinuation,
    'expectedArchiveAttempt' | 'expectedRevision' | 'expectedAggregateRevision'
  >,
): Promise<CloudWorktreeArchiveResult> {
  return service().continueCloudWorktreeArchive(
    userId,
    worktreeExternalId,
    request,
  );
}

export function chooseCloudWorktreeArchive(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeArchiveChoiceInput,
): Promise<CloudWorktreeArchiveResult> {
  return service().chooseCloudWorktreeArchive(
    userId,
    worktreeExternalId,
    request,
  );
}

export function resumeCloudWorktreeArchive(
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<CloudWorktreeArchiveOutcome> {
  return service().resumeCloudWorktreeArchive(worktreeId, options);
}

export function advanceCloudWorktreeArchive(
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly guard: WorktreeJobGuard },
): Promise<CloudWorktreeArchiveOutcome> {
  return advanceCloudWorktreeArchiveJob(
    createDefaultCloudWorktreeDependencies(),
    worktreeId,
    options,
  );
}

export function setCloudWorktreeLifecycle(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeLifecycleRequest,
): Promise<CloudWorktreeLifecycleResult> {
  return service().setCloudWorktreeLifecycle(
    userId,
    worktreeExternalId,
    request,
  );
}

export function verifyCloudWorktreeSandbox(
  worktreeId: number,
  options: { readonly wake: boolean; readonly signal?: AbortSignal },
): Promise<CloudWorktreeVerification> {
  return service().verifyCloudWorktreeSandbox(worktreeId, options);
}

export function verifyRestoredCloudWorktree(
  userId: number,
  worktreeExternalId: string,
): Promise<void> {
  return verifyRestoredWorktree(
    createDefaultCloudWorktreeDependencies(),
    userId,
    worktreeExternalId,
  );
}

export function recoverCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeRecoverRequest,
): Promise<CloudWorktreeRecoveryResult> {
  return service().recoverCloudWorktree(userId, worktreeExternalId, request);
}

export function chooseCloudWorktreeRecovery(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeRecoveryChoiceInput,
): Promise<CloudWorktreeRecoveryResult> {
  return service().chooseCloudWorktreeRecovery(
    userId,
    worktreeExternalId,
    request,
  );
}

export function resumeCloudWorktreeRecovery(
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<CloudWorktreeRecoveryOutcome> {
  return service().resumeCloudWorktreeRecovery(worktreeId, options);
}

export function advanceCloudWorktreeRecovery(
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly guard: WorktreeJobGuard },
): Promise<CloudWorktreeRecoveryOutcome> {
  return advanceCloudWorktreeRecoveryJob(
    createDefaultCloudWorktreeDependencies(),
    worktreeId,
    options,
  );
}

async function cleanRefsThroughPurge(input: {
  readonly worktreeExternalId: string;
  readonly deadlineMs: number;
}): Promise<void> {
  const { purgeCorePendingItems } = await import('./cloud-trash-purge-service');
  await purgeCorePendingItems({
    targetExternalId: input.worktreeExternalId,
    deadlineMs: input.deadlineMs,
    limit: 4,
  });
}

async function refreshPullRequestsForSweep(
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<{ readonly kind: string; readonly code?: string }> {
  const { refreshCloudPullRequestForSweep } =
    await import('./cloud-pull-requests');
  return refreshCloudPullRequestForSweep(worktreeId, options);
}

function reconcilePorts(): CloudWorktreeReconcilePorts {
  return {
    ...cloudWorktreeReconcileStore,
    jobs: service(),
    cleanRefs: cleanRefsThroughPurge,
    renameBranches: (worktreeId, options) =>
      advanceWorktreeBranchRenames(worktreeId, options),
    refreshPullRequests: refreshPullRequestsForSweep,
    now: () => new Date(),
  };
}

export function reconcileCloudWorktreeJobs(options: {
  readonly deadlineMs: number;
}): Promise<CloudWorktreeReconcileResult> {
  return runCloudWorktreeReconciliation(reconcilePorts(), options);
}

export function sweepWorktreeSandboxLoss(options: {
  readonly deadlineMs: number;
}): Promise<CloudWorktreeLossSweepResult> {
  return runWorktreeSandboxLossSweep(reconcilePorts(), options);
}

export async function runWorktreeCronPhase(
  routeDeadlineMs: number,
): Promise<CloudWorktreeCronPhaseResult> {
  const phase = await runCloudWorktreeCronPhase(
    {
      reconcileJobs: reconcileCloudWorktreeJobs,
      sweepLoss: sweepWorktreeSandboxLoss,
    },
    routeDeadlineMs,
  );
  try {
    const { cloudWorktreeCombineService } =
      await import('./cloud-worktree-combine');
    const swept = await cloudWorktreeCombineService().reconcile({
      deadlineMs: Math.min(Date.now() + JOB_ITEM_BUDGET_MS, routeDeadlineMs),
    });
    return swept.failed > 0
      ? { ...phase, worktreeReconcileFailed: true }
      : phase;
  } catch (error) {
    log.error('cloud worktree combine sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ...phase, worktreeReconcileFailed: true };
  }
}
