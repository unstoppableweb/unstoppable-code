// ---------------------------------------------------------------------------
// Cloud worktrees: creation, provisioning and metadata (REG-3022 A5).
// Server-only.
//
// A worktree is created by one durable saga that ends with its first chat:
//
// 1. Replay first. The caller's id is looked up under its owner and project
//    before any flag, readiness, GitHub or capacity read. Equal normalized
//    intent (the request, the claimed first-chat id and the first-chat
//    defaults, hashed) resumes that row, even with the flags now off; other
//    intent under the id conflicts; another project's id is not found; an
//    archived or purged id never resurrects.
// 2. A new id only: Cloud Git and the deployment readiness
//    switch, a READY revision-1 template with a mount per repository, the
//    first chat's preconditions no later request can supply (Auto's routing
//    rollout, a brand for a chat that builds a capability bundle, and an
//    explicit model the catalog and the organization policy allow, as the
//    chats POST proves it), then the checkout of every repository, on one
//    branch. The root's default checkout is the template's captured branch
//    at its frozen manifest commit, never the current tip; an explicit base
//    is read from GitHub once. A multi-repo project's children (REG-3023)
//    start from their default branches' heads. The default branch name is
//    generated once. The immutable spec and both hashes are persisted by the
//    claim, which serializes competing creates (the loser reads the winner's
//    spec).
// 3. The sandbox. Under the worktree's job lease and the account-wide
//    admission, the claim (stamped with the sandbox revision) is persisted
//    before Core is asked for `worktree:<id>:r<revision>`. A lost response is
//    replayed with the identical body and name, never re-derived. A definitive
//    refusal releases only this request's unused claim; a timeout or 5xx keeps
//    it for reconciliation; a 409 (fingerprint mismatch) fails closed. Every
//    discovered sandbox named for this worktree is recorded where purge can
//    reach it; one that is not provably this worktree's is never deleted.
// 4. Readiness, polled within the request's budget: setup failures and
//    definitive Core refusals leave FAILED with sanitized output, transient
//    answers poll again, anything unexpected is rethrown (every caught error
//    is logged); READY is published only from the git
//    status the worktree's control session observed (setup may have moved
//    HEAD or the branch), never from the base SHA alone. Git is addressed
//    by the sandbox's own mount id (`coreRepoId`, recorded from the sandbox
//    read), never by the template project id the checkout override names.
// 5. The first chat, through the chats POST's own create service
//    (`createChatWithWorkspaceDefaults`) with the persisted id and fields, its
//    request-only inputs re-derived from the owner and the stored brand (the
//    worktree reserved its root slot for that id). A recoverable failure
//    answers pending and is resumed with the same chat claim and sandbox.
//
// While work remains the answer is `{ pending: true, chat: null }` (the route
// adds `Retry-After`); the create's replay, the explicit retry and the cloud
// sweep (C5, `reconcileCloudWorktreeJobs`, the replay's own path) advance the
// job, reads never do. No database lock is held across Core or GitHub I/O.
//
// Archiving a READY worktree (C2) is its own durable job in
// `cloud-worktree-archive.ts`; this service wires it to the injected Core
// port and archive-safety fence and answers its DTO.
// ---------------------------------------------------------------------------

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

/**
 * How long one request advances provisioning before it answers pending.
 * The browser's `WORKTREE_CREATE_REQUEST_TIMEOUT_MS` must outlast it.
 */
const PROVISIONING_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
/** An admitted mint with no sandbox counts as abandoned after this. */
const WORKTREE_SANDBOX_CLAIM_STALE_MS = 60_000;
/** The longest sanitized setup output kept as the failure diagnostic. */

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const CORE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Core refused before creating anything under the name. */
const DEFINITIVE_REFUSALS: readonly number[] = [400, 401, 403, 404, 422];
/** `git/status` entries that mean "not yet", not "broken". */
const NOT_READY_GIT_CODES: ReadonlySet<string> = new Set([
  'GIT_REPOSITORY_NOT_READY',
  'SANDBOX_NOT_READY',
]);

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/**
 * The Core calls a worktree's provisioning, archive and recovery jobs make.
 * Every method exists on the facade today; later jobs use the rest.
 */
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

/**
 * The user-token GitHub calls a worktree makes: an explicit base's head
 * (creation), and, for its purge (C4, D8), the repository behind its
 * immutable id, discovery of its checkpoint namespace and deletion of one
 * exact legacy alias or immutable SHA ref. Branches and tags are never targets.
 */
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
  /**
   * The service reads branch heads, and for a multi-repo project (REG-3023)
   * its root repository and root manifest; the purge owns the rest.
   */
  readonly github: Pick<CloudWorktreeGitHubPort, 'getBranchHead'> &
    Pick<CloudRepositoryGitHubPort, 'getRepository' | 'readManifest'>;
  /**
   * The archive job's isolation proof (C0). Absent always means blocked, never
   * allowed (`resolveArchiveSafety`); the default wiring injects Core's
   * archive fence (`createCoreArchiveSafety`). Provisioning never reads it.
   */
  readonly archiveSafety?: CloudWorktreeArchiveSafetyPort;
  /**
   * The spend gate before an archive wakes a sandbox to save it, explicitly
   * or as the consent an archive the user asks for gives (CAN-6981).
   * Absent, an archive records no wake consent and refuses an explicit one.
   */
  readonly assertArchiveWakeFundable?: CloudWorktreeArchiveDependencies['assertArchiveWakeFundable'];
  readonly connection: CloudWorktreeConnectionPort;
  /**
   * The deployment readiness switch for new worktrees, separate from Cloud
   * Git and consulted only when admitting a new id (never for a
   * replay, a read, a metadata edit or a retry). The default wiring reads
   * `CLOUD_WORKTREE_CREATION_ENABLED` (`isCloudWorktreeCreationReady`): only
   * the exact string `true` opens it.
   */
  readonly creationReady: () => boolean;
  readonly now: () => Date;
  /** Waits between Core polls; timers by default (tests advance a clock). */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Posts New Task's first message into the reserved first chat (REG-3094);
   * the owner's normal send path by default.
   */
  readonly sendFirstMessage?: CloudWorktreeFirstMessageSend;
}

/**
 * Stored state no retry can read (a spec or first-chat defaults that do not
 * parse): it needs an operator. Still a plain server error to a request; the
 * sweep backs the job off instead of failing it every pass (C5).
 */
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

/** A metadata edit as the PATCH route passes it. */
export interface CloudWorktreeUpdatePatch {
  readonly label?: string | null;
  readonly hidden?: boolean;
  /** The comparison base only: metadata, never a git operation. */
  readonly baseBranch?: string;
  /**
   * The repository `baseBranch` is for: required in a multi-repository
   * worktree (REG-3023), and only with `baseBranch`.
   */
  readonly repoId?: string;
  /** Refuse unless the aggregate `revision` still equals this (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

export interface CloudWorktreeService {
  /**
   * `firstMessage` (REG-3094) is held on the worktree and posted into its
   * first chat once that chat exists; the create stays pending until then.
   */
  createCloudWorktree(
    user: CloudRepositoryUser,
    workspaceExternalId: string,
    request: CloudWorktreeCreateRequest,
    chatDefaults: CloudWorktreeFirstChatInput,
    firstMessage?: CloudWorktreeFirstMessageInput,
    serverOptions?: CloudWorktreeServerCreateOptions,
  ): Promise<CloudWorktreeCreateResult>;
  /**
   * Takes back the first message of the worktree whose reserved first chat is
   * `chatExternalId`, while it is held or failed (REG-3094): its text and the
   * worktree after the change, or null when there is no such message to take
   * back (the chat's normal cancel applies, including uncertain attempts).
   * A repeated explicit Dismiss acknowledges already-cleared text with null.
   * `cancelled` keeps an uncertain record only after the route cancels Core.
   */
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
  /**
   * Run the frozen project setup command without replacing the checkout;
   * `attemptKey` names the run, so a retry of the request starts no other.
   */
  runCloudWorktreeSetup(
    userId: number,
    worktreeExternalId: string,
    repositoryId?: string,
    attemptKey?: string,
  ): Promise<CloudWorktreeDto>;
  /**
   * Cancel the current generation's exact setup command; with
   * `expectedRunKey`, only the run Core keys so.
   */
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
  /**
   * The worktree and its first chat's completion result, read-only: it never
   * creates a session, advances a job or consults either switch, so it is
   * safe to poll and survives a client reload.
   */
  getCloudWorktreeCreation(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeCreationRead>;
  /** The worktree less its chat ids, for a chat's own read. */
  getCloudWorktreeSummary(
    userId: number,
    worktreeExternalId: string,
  ): Promise<CloudWorktreeSummaryDto>;
  updateCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    patch: CloudWorktreeUpdatePatch,
  ): Promise<CloudWorktreeDto>;
  /**
   * Moves the worktree's own lifecycle (C1): restore, archived ↔ deleted and
   * purge of a retained worktree, and the explicit cancel of an unfinished
   * setup into retention, which fences provisioning and reconciles every
   * in-flight sandbox without any checkpoint. Archiving a READY worktree is
   * its archive job's (`archiveCloudWorktree`), never this call's. `worktree`
   * is null once purged.
   */
  setCloudWorktreeLifecycle(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeLifecycleRequest,
  ): Promise<CloudWorktreeLifecycleResult>;
  /**
   * Starts the archive job of a READY worktree (C2), fenced at the
   * `lifecycleRevision` the caller saw, or advances the one already running,
   * within the request's budget. `wake` is the user's consent to wake (and
   * bill) a sleeping sandbox to save its changes. `pending` while the job is
   * still working (the route answers 202); a block for the user's choice is
   * in `worktree.archive.block`.
   */
  archiveCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeArchiveRequest,
  ): Promise<CloudWorktreeArchiveResult>;
  /** Continues only the existing owner-authorized archive attempt. */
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
  /**
   * Applies the user's explicit choice to the archive attempt they saw: one
   * the block offers (retry, discard, wake), or cancel before teardown.
   */
  chooseCloudWorktreeArchive(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeArchiveChoiceInput,
  ): Promise<CloudWorktreeArchiveResult>;
  /**
   * Advances an ARCHIVING worktree's job without a user (the sweep, C5):
   * honors its durable next-attempt time and never makes a choice.
   */
  resumeCloudWorktreeArchive(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeArchiveOutcome>;
  /**
   * Verifies the worktree's sandbox (C3) under its job lease: a non-waking
   * probe, or, with `wake`, the user's explicit (billable) consent to resume
   * a stopped sandbox and check its new generation. A confirmed loss makes
   * the sticky recovery marker; nothing is ever rebuilt by a verification.
   * `signal` aborts its Core reads (the sweep's deadline, C5).
   */
  verifyCloudWorktreeSandbox(
    worktreeId: number,
    options: { readonly wake: boolean; readonly signal?: AbortSignal },
  ): Promise<CloudWorktreeVerification>;
  /**
   * Starts the explicit recovery of a worktree whose loss is confirmed (C3),
   * from the source the user chose at the `lifecycleRevision` they saw, or
   * advances the one already running with that source, within the request's
   * budget. Works with Cloud Git off. `pending` while the job works
   * (the route answers 202); a block waiting for the user's retry or cancel
   * is in `worktree.recovery.block`.
   */
  recoverCloudWorktree(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeRecoverRequest,
  ): Promise<CloudWorktreeRecoveryResult>;
  /**
   * The user's explicit choice on a running recovery: `cancel` (durable at
   * once; the candidate is retired once nothing is outstanding and the loss
   * marker stays) or `retry` of a block that offers it (a new candidate).
   */
  chooseCloudWorktreeRecovery(
    userId: number,
    worktreeExternalId: string,
    request: CloudWorktreeRecoveryChoiceInput,
  ): Promise<CloudWorktreeRecoveryResult>;
  /**
   * Advances a recovering worktree's job without a user (the sweep, C5):
   * honors its durable next-attempt time and never makes a choice.
   */
  resumeCloudWorktreeRecovery(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeRecoveryOutcome>;
  /**
   * Advances an unfinished create without its user (the sweep, C5), exactly
   * as the create's replay does: a CREATING worktree's provisioning under its
   * job lease, replaying its persisted sandbox name and body, then the
   * reserved first chat with the defaults the create saved. Never restarts a
   * FAILED setup (only the user's retry does) and never touches a retained
   * one (a setup cancelled into retention, C1).
   */
  resumeCloudWorktreeProvisioning(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeProvisioningOutcome>;
  /**
   * Deletes a live worktree's retired sandboxes and sessions that nothing
   * can adopt back any more, behind a deletion mark (the sweep, C5, R69).
   * A cancelled setup instead rediscovers and stops its claimed sandboxes;
   * its retained resources and unresolved claims remain the purge's.
   */
  cleanupRetiredCloudWorktreeResources(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<RetiredWorktreeCleanupOutcome>;
}

/** Where a swept create stands (`resumeCloudWorktreeProvisioning`). */
export type CloudWorktreeProvisioningOutcome =
  /** READY with its first chat. */
  | { readonly kind: 'completed' }
  /** Still working; the next sweep (or the user's replay) goes on. */
  | { readonly kind: 'pending' }
  /** FAILED, or a typed refusal of the stored first chat: no retry helps. */
  | { readonly kind: 'failed'; readonly code: CloudWorktreeErrorCode }
  /** A first chat or stored state no retry can advance; the sweep backs off. */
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

/** Starting a recovery (the recover route's body, C6). */
export interface CloudWorktreeRecoverRequest {
  readonly source: CloudWorktreeRecoverySource;
  /** The `lifecycleRevision` the caller acted on. */
  readonly expectedRevision: number;
  /** `pushed-branch` only: the remote branch to pin; its origin upstream by default. */
  readonly branchName?: string;
}

/** An explicit choice on a recovery (C6 routes `recovery.block.choices`). */
export interface CloudWorktreeRecoveryChoiceInput {
  /** The `lifecycleRevision` the caller acted on. */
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

/** Starting an archive (the lifecycle route's `state: 'archived'`, C6). */
export interface CloudWorktreeArchiveRequest {
  /** The `lifecycleRevision` the caller acted on. */
  readonly expectedRevision: number;
  /**
   * The user's explicit consent to wake a sleeping sandbox (billable). An
   * archive the user asks for consents on its own when they could fund the
   * wake (CAN-6981).
   */
  readonly wake?: boolean;
  /** No user asked for it (a former member's): it never consents to wake. */
  readonly system?: boolean;
  /** Refuse unless the aggregate `revision` still equals this (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

/** An explicit choice on an archive (C6 routes `block.choices`). */
export interface CloudWorktreeArchiveChoiceInput {
  /** The `archive.attempt` the caller saw. */
  readonly expectedArchiveAttempt: number;
  readonly choice: CloudWorktreeArchiveChoice;
}

export interface CloudWorktreeArchiveResult {
  readonly worktree: CloudWorktreeDto;
}

export type { CloudWorktreeArchiveChoice, CloudWorktreeArchiveOutcome };

/**
 * A worktree lifecycle change (the lifecycle route's body, C6). A repeat of
 * the state the worktree is in is a no-op; any other change is fenced by the
 * `lifecycleRevision` the caller saw. `cancelProvisioning` (archived or
 * deleted only) is the explicit cancel of an unfinished setup: CREATING,
 * FAILED, or READY with no chat ever made in it.
 */
export interface CloudWorktreeLifecycleRequest {
  readonly state: CloudLifecycleState;
  readonly expectedRevision: number;
  readonly cancelProvisioning?: boolean;
  /** Refuse unless the aggregate `revision` still equals this (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

export interface CloudWorktreeLifecycleResult {
  /** The worktree after the change; null once it is purged. */
  readonly worktree: CloudWorktreeDto | null;
}

// ---------------------------------------------------------------------------
// The first chat's defaults
// ---------------------------------------------------------------------------

/**
 * A worktree's first chat as its create carries it (R25): the fields the
 * chats POST accepts for a new task, validated as that route validates them.
 * Persisted in `createRequest.chatDefaults` and hashed with the create intent,
 * then replayed through the chats POST's own create service
 * (`createChatWithWorkspaceDefaults`) once the worktree is READY. What that
 * route takes from its request is re-derived from persisted facts there: the
 * capability producer context from the owner's user id and the brand the
 * creating request named, the billing owner from the user row, and Auto
 * routing's rollout from the owner.
 */
export interface CloudWorktreeFirstChatInput {
  /** The client's chat claim: the first chat's externalId (a UUID). */
  readonly externalId: string;
  readonly title?: string;
  readonly modelDefinitionId?: string;
  /** Auto model routing; never together with `modelDefinitionId`. */
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly sidebarItemGroupId?: string;
  /**
   * The chat's plugin selections, as `parsePluginSelectionsInput` reads
   * them: absent follows the project's defaults, an empty selection is the
   * user's explicit choice.
   */
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  /** The creating request's brand key (`requestCatalogBrand`), if any. */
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

/**
 * Validates first-chat input strictly, as the chats POST does: an unknown
 * field (a tab parent, an opening prompt, a callback, another worktree, an
 * owner) is refused rather than dropped, Auto never names a model, and plugin
 * selections must parse. The chat id is lower-cased and the selections are
 * normalized, so equivalent inputs persist and hash identically. Null when
 * the input is not acceptable.
 */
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

/** The persisted first-chat defaults, or null when they do not parse. */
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

/** Legacy rows omit this flag; malformed persisted values fail closed. */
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

/**
 * SHA-256 of the canonical JSON the claim persists as `createRequest`, and of
 * the first message's intent when the create carries one.
 */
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

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function coreErrorCode(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && CORE_ERROR_CODE.test(value)
    ? value
    : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Every live chat id of each worktree, in creation order. */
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

/**
 * The first chat's completion result, from stored state only. A chat the
 * worktree's create made is answered through the chat service's own summary;
 * a chat that was archived or purged afterwards, and a worktree that is
 * FAILED, retained or being archived with no chat, are settled (nothing to
 * adopt, and only an explicit retry moves a failure). What remains is work a
 * retry or the create's replay completes: provisioning, or a READY worktree
 * whose reserved first chat is not created (or not settled) yet.
 */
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
      // A retained worktree (its setup cancelled, or archived) makes no
      // first chat any more: nothing is outstanding.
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
    // The chat is answered once New Task's first message is in it, so a
    // follow-up sent to it goes in after that message (REG-3094).
    return cloudWorktreeFirstMessagePending(row.firstMessage)
      ? { pending: true, chat: null }
      : { pending: false, chat };
  } catch (error) {
    // The claim exists but is not READY yet.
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

/** A Core outage must not hide the persisted setup and repair chat. */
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

// ---------------------------------------------------------------------------
// Admission of a new id
// ---------------------------------------------------------------------------

/** One mounted repository of the project, as stored. */
interface WorktreeSourceRepository {
  readonly id: number;
  readonly externalId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly defaultBranch: string;
  readonly coreMountId: string;
}

/**
 * What the project's READY template was cut from: a manifest project's
 * snapshot commit (and the root manifest's content hash, a multi-repo
 * project's base check), or a combined project's frozen snapshot hash.
 */
type WorktreeSourceOrigin =
  | {
      readonly kind: 'manifest';
      readonly commitSha: string;
      readonly manifestHash: string | null;
    }
  | { readonly kind: 'composition'; readonly hash: string };

/** What a new worktree is cut from, read from the project as stored. */
interface WorktreeSource {
  readonly origin: WorktreeSourceOrigin;
  /**
   * In the project's order: the root first, then canopy.json's children;
   * a combination's frozen order (its setup repository first).
   */
  readonly repositories: readonly WorktreeSourceRepository[];
}

function templateNotReady(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-template-not-ready');
}

/**
 * A combined project's origin: its frozen snapshot, which must hash to the
 * stored hash and name exactly the stored rows, in order, each at
 * `workspace/repos/<id>`. Null otherwise.
 */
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

/**
 * The project's mounts and what its template was cut from. A manifest
 * project's commit must be the one its stored manifest snapshot was read at:
 * one repository reads only a v1 snapshot, a multi-repo project (REG-3023)
 * only the v2 snapshot naming exactly its children. A combined project reads
 * only its frozen composition snapshot. Every repository must be a mounted
 * GitHub repository.
 */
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

/** A manifest project's origin, or null when its stored state disagrees. */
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

/**
 * The default branch name, once per new id: an animal no worktree of the
 * project uses yet, suffixed with the creation time.
 */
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

/**
 * One read with the user's token, its GitHub failures as the create's typed
 * errors. A 404 reads as null, and so does a 403 unless `refuseForbidden`
 * (a check that must fail closed): the caller says what absence means.
 */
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

/**
 * The head of a base branch, read once with the user's token before the
 * claim: an explicitly chosen base, or a multi-repo child's default branch.
 * A missing branch refuses the create: nothing is claimed or minted for it.
 */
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
  // Core pins a base to a full SHA-1 commit on a valid branch name.
  if (!COMMIT_SHA.test(head.commitSha) || !isGitBranchName(head.name)) {
    throw baseBranchRefusal('base-branch-unsupported');
  }
  return head;
}

/**
 * A multi-repo template's commands were composed from the root canopy.json
 * it was cut from (REG-3023): an explicit base whose root manifest is not
 * byte-identical (by content hash) is refused before anything is claimed.
 * A 403 refuses as the branch checks do: the manifest could not be read.
 */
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

/**
 * One branch name in every repository of a multi-repo project: a named one
 * must be free in each. Fails closed: a 403 refuses, and a 404 means "no
 * such branch" only in a repository the user's token was seen to read (each
 * child's head, and the root's explicit base, already were; a default base
 * never reads the root, so it is read here first).
 */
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

/** Where a new branch starts in one repository: its base branch and commit. */
interface NewBranchBase {
  readonly baseRef: string;
  readonly baseSha: string;
}

/**
 * Each repository's base for a new branch, in the source's order: the root
 * at `baseBranch`'s head, or with no base chosen at the template's captured
 * branch and frozen manifest commit (a combined project at its default
 * branch's head); every child at its default branch's head. Heads are read
 * now with the user's token.
 */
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
    // The template's captured branch at its frozen manifest commit.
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

/** One repository's checkout of a new worktree. */
interface WorktreeCheckout {
  readonly repository: WorktreeSourceRepository;
  readonly checkout: ResolvedCheckout;
}

/**
 * Resolves every checkout before the claim. New-branch requests retain their
 * frozen-base behavior. Existing-branch requests require the branch in the
 * root repository; each child independently reuses it when present or starts
 * a same-name branch from that child's default branch when absent.
 */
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
  // A new branch must not be its own base.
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

/**
 * Desktop parity for existing-branch creation: the requested branch must
 * exist in the root repository, while each child reuses it only when that
 * child's own repository has it. A missing child branch is created from that
 * child's default head. A multi-repository manifest project also verifies
 * the root manifest at the selected root-branch commit before any claim.
 */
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

/** The project's effective host ports at creation; null declares none. */
function effectivePorts(workspace: OwnedWorkspace): readonly number[] | null {
  return workspace.hostModeEnabled && workspace.hostPorts.length > 0
    ? workspace.hostPorts
    : null;
}

// ---------------------------------------------------------------------------
// The provisioning job
// ---------------------------------------------------------------------------

/** What one request advances: its user, the project and its deadline. */
interface ProvisioningContext {
  readonly userId: number;
  readonly workspace: OwnedWorkspace;
  readonly worktreeId: number;
  readonly worktreeExternalId: string;
  /** Epoch ms after which the request answers pending. */
  readonly deadline: number;
}

/** A job holding the worktree's lease. `guard` moves as the job writes. */
interface ProvisioningJob {
  readonly deps: CloudWorktreeServiceDependencies;
  readonly ctx: ProvisioningContext;
  readonly token: string;
  guard: WorktreeJobGuard;
  renewedAt: number;
}

/** Why provisioning stopped for good, kept as the durable diagnostic. */
interface ProvisioningFailure {
  readonly step: 'sandbox' | 'setup' | 'git-status';
  /** A short token, e.g. `setup-failed` or `sandbox-conflict`. */
  readonly reason: string;
  readonly coreCode: string | null;
  /** Core's message or setup output tail; sanitized before it is kept. */
  readonly output: string | null;
  /** The repository checkout state the failure leaves, when it has one. */
  readonly checkout?: 'FAILED' | 'MISSING';
  /**
   * A sandbox Core answered that is not provably this worktree's: never
   * deleted, kept here for cleanup review (R26).
   */
  readonly unprovenSandboxId?: string;
}

/** The most unproven sandbox ids a worktree keeps for review. */
const MAX_UNPROVEN_SANDBOX_IDS = 16;

/**
 * Sandbox ids Core answered that were not provably this worktree's (R26),
 * as the row's provisioning progress keeps them for review. Every later
 * progress write carries them forward, so a successful retry does not drop
 * them. Unreadable entries are skipped.
 */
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

/**
 * The provisioning progress fields its own writes own; every other field
 * (the sweep's deletion marks and rotation stamps, C5; the purge's barrier
 * record, C4) is carried forward as it is.
 */
const PROVISIONING_PROGRESS_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'step',
  'sandboxName',
  'failure',
  'unprovenSandboxIds',
]);

/** What every provisioning progress write keeps, read under the worktree lock. */
interface KeptProvisioningProgress {
  readonly unprovenSandboxIds: readonly string[];
  /** Every field this module does not own, e.g. the sweep's (C5). */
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

/** The fields of a stored progress this module does not own. */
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

/** What the row's progress keeps; the caller holds the worktree lock. */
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

/** Renews the lease once half of it is spent; false after a takeover. */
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

/**
 * The provisioning lease, verified against the row immediately before the
 * sandbox create (the job has no sandbox yet, so the git-session form of
 * this check does not apply). Throws `WorktreeJobGuardError` when it moved.
 */
async function assertWorktreeProvisioningLeaseHeld(
  guard: WorktreeJobGuard,
): Promise<void> {
  const held = await prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    return holdsWorktreeJobGuardLocked(tx, guard);
  });
  if (!held || guard.coreSandboxId !== null) throw new WorktreeJobGuardError();
}

/** Marks the worktree FAILED for the guard's job, keeping the diagnostic. */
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

/** Releases a claim this request admitted and never dispatched. */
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
    // The claim stays as a barrier; it rolls off the window on its own.
    log.warn('cloud worktree sandbox claim release deferred', {
      worktreeId,
      error: errorMessage(error),
    });
  }
}

/** The name prefix every sandbox of this worktree carries, any revision. */
function ownSandboxNamePrefix(job: ProvisioningJob): string {
  return `worktree:${job.ctx.worktreeExternalId}:`;
}

/**
 * Hands a sandbox of this worktree that the row cannot hold as current to
 * the row's cleanup (`retiredCoreSandboxIds`, which purge deletes). Only when
 * no row can own it any more (the worktree is gone or its Core resources were
 * already purged) is it deleted here, best effort. Proven ownership is
 * required (R26): the sandbox's name carries this worktree's
 * `worktree:<externalId>:` prefix; anything else is never deleted.
 */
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
    // Never hidden behind a completed purge: it reopens it (C4).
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

/**
 * A 409 means a sandbox already holds the deterministic name with another
 * body. It is never adopted; it is found by exact name (a prefix of `r1` is
 * `r10`) and handed to cleanup. A DELETED one needs none.
 */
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
    // The admission claim stays as the barrier for the name.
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

/**
 * The one Core sandbox create, from the immutable spec under the
 * deterministic name. Immediately before it: the project is re-read for its
 * owner, still mintable from the spec's own template, and the provisioning
 * lease still holds. Nothing of the body is re-derived from the project.
 */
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

/**
 * Stops a sandbox whose create landed after its setup was cancelled (C1).
 * Best effort: stop is idempotent and never wakes; the purge deletes it.
 */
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

/**
 * Records the created sandbox for the job and settles its claim, in one
 * transaction under the project and worktree locks. Recording does not need
 * a live project (a sandbox that exists must be findable by the purge);
 * settling does, so a deleted project keeps the claim as the barrier and the
 * job stops. A sandbox the row cannot record is kept for cleanup unless the
 * name's claim already guards it. True when provisioning may continue.
 */
async function recordSandbox(
  job: ProvisioningJob,
  sandbox: { readonly externalId: string; readonly name: string },
  name: string,
  token: string,
): Promise<boolean> {
  if (sandbox.name !== name) {
    // Core answered with another sandbox: never adopted. One of this
    // worktree's own names goes to cleanup; an unproven one is never touched,
    // only recorded for review (R26).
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
    // A setup cancelled meanwhile (C1) will not adopt it: the create landed
    // after the cancel's own lookup, so it is handed to cleanup and stopped
    // here, not left running until the purge.
    const retained = row !== null && row.archivedAt !== null;
    // Otherwise, the name's claim still guards it: the next holder adopts it.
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

/**
 * Mints the worktree's sandbox for the job: replays the current revision's
 * pending claim with the identical body, or admits a new claim first. True
 * once a sandbox is recorded and its claim settled.
 */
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
    // A lost/500 create answer can still leave a sandbox with a failed mount.
    // Replaying IMMEDIATE creation would run that setup again. Read the exact
    // claimed name first; keep the claim as its cleanup barrier and require an
    // explicit retry for a new revision. This never adopts a different body.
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
      // An unreadable outcome is still ambiguous. Do not turn a failed read
      // into another setup execution; a later holder can reconcile it.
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
      // Nothing was sent, so this request's own claim is unused: release it.
      // Not after a lost lease, though: the new holder replays that claim.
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
      // Nothing exists under the name. Only this request's own unused claim
      // is released; a replayed claim may have created it earlier.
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
      // The intent stays: the next attempt replays the same name and body.
      log.warn('cloud worktree sandbox create unresolved', {
        worktreeId: job.ctx.worktreeId,
        sandboxName: name,
        error: errorMessage(outcome.error),
      });
      return false;
  }
}

/**
 * A job that found its sandbox already recorded settles any claim of this
 * revision still pending (a create whose completion was refused while the
 * project was deleted, then restored). False when the project is not live.
 */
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

/**
 * What the sandbox read says about provisioning. A failed mount (setup or a
 * missing checkout) fails with its own code and output, the repository's
 * own mount (`repoId`, when known) first; a sticky sandbox failure or a
 * deleted sandbox fails the sandbox step.
 */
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
  // A STOPPING sandbox is waited out: only one that reads STOPPED is woken.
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

/**
 * The repository's mount on the sandbox, whose `externalId` is the `repoId`
 * Core's session git routes resolve (R47): a sandbox's mounts have ids of
 * their own, never the template project id the checkout override named
 * (`coreMountId`), and Core's sandbox read names no template project per
 * mount. Core marks the mount a checkout override made `USER_OWNED` (the
 * only kind its git routes address), so in this one-repository increment it
 * is the sandbox's single `USER_OWNED` mount. None, or more than one, is
 * refused rather than guessed, with the code Core's git routes give the
 * same condition.
 */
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

/** A repository whose checkout the job observes, with its known `repoId`. */
interface ObservedRepository {
  readonly id: number;
  /** Where its mount sits: maps a multi-repo sandbox's mount to the row. */
  readonly subdirectoryName: string;
  coreRepoId: string | null;
}

type RepositoryMounts =
  | { readonly kind: 'found'; readonly repoIds: readonly string[] }
  | { readonly kind: 'refused'; readonly failure: ProvisioningFailure };

/**
 * Every repository's mount on the sandbox, in the repositories' order (the
 * root first). One repository keeps the single `USER_OWNED` mount rule; a
 * multi-repo worktree (REG-3023) maps each row by its mount's `mountPath`,
 * and a row no single mount sits at is refused as a missing mount.
 */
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

/**
 * Records `repoId` as the repository's mount on the job's sandbox when it is
 * not already the stored one, under the job guard (the DTO's `repoId`, and
 * every later session git call's). Throws `WorktreeJobGuardError` when the
 * guard no longer holds: the new holder records it.
 */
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

/**
 * The 409s that mean "not yet" on a sandbox or git read, verified against
 * Core (`agentic-core/docs/sandbox-git.md`, "HTTP 409"): the sandbox is not
 * READY or is stopping, busy (a lease, an unconfirmed child, pending
 * credential cleanup), its mount is not READY yet, or its generation moved
 * mid-read. Every other 409 is a typed, permanent refusal: a missing
 * checkout (`GIT_CHECKOUT_MISSING`, on every route), an invalid mount plan
 * (`VALIDATION_FAILED`), a failed or unsupported sandbox lifecycle
 * (`SANDBOX_MATERIALIZATION_FAILED`, `SANDBOX_STATUS_UNSUPPORTED`,
 * `SANDBOX_RECOVERY_NEEDED`), unsupported metadata, and so on.
 */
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

/** Core refusals that mean the checkout is not there to read. */
const MISSING_CHECKOUT_CODES: ReadonlySet<string> = new Set([
  'GIT_CHECKOUT_MISSING',
  'GIT_SANDBOX_UNSUPPORTED',
  'GIT_REPOSITORY_NOT_FOUND',
]);

/**
 * How a failed Core read during provisioning is handled. Transient answers
 * (no response, a timeout, a rate limit, a 5xx, or a 409 on the
 * `TRANSIENT_CONFLICT_CODES` allowlist) are polled again; every other
 * refusal (any other 4xx, any other or uncoded 409) is definitive and fails
 * provisioning. Anything that is not a Core answer (a programming error) or
 * a Core body that broke its contract is unexpected: rethrown, never retried
 * silently.
 */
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

/** Logs a failed Core read with its class; every caught read error passes here. */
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

/** The definitive failure a refused Core read leaves. */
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

/** Reads the job's recorded sandbox while the job guard holds. */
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
      // The sandbox is gone: the same verdict as a DELETED read.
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

/** A readable checkout: one repository's observed git state. */
type GitCheckout = Extract<GitObservation, { kind: 'ok' }>;

/** The job's control session, or what the job does without one. */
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
        // The start may still land (same key on the next poll), or the
        // account's Core tenancy is still settling.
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
        // The lease moved (its new holder goes on), or the worktree or its
        // project no longer wants a session: this job stops publishing.
        log.warn('cloud worktree git session stopped the job', meta);
        return { kind: 'stop' };
      case 'foreign-guard':
        log.error('cloud worktree git session got a foreign guard', meta);
        throw error;
    }
  }
}

/**
 * The checkout's actual git state, read through the worktree's control
 * session on the job's sandbox (the session start may wake it: allowed
 * while provisioning) for the sandbox's own mount `repoId`. Setup may have
 * committed or switched branches, so readiness is what this observes, never
 * the spec's base. `wake` asks Core to wake a stopped sandbox first; only
 * the provisioning saga's own asleep verdict passes it.
 */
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

/** A failed `git/status` read: logged, then polled, failed or rethrown. */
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

/** What one mount's `git/status` entry says about readiness. */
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

/**
 * Publishes READY with each repository's observed checkout (by row id), for
 * the job's guard and only while neither the worktree nor its project is
 * archived or purged. Host settings saved while the worktree was CREATING
 * never reached its sandbox: the same transaction records the intent to
 * converge them, and the Core call runs after it commits.
 */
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
        // A detached HEAD keeps the branch the worktree was created on.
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

/**
 * Converges the Host settings saved while the worktree was CREATING onto its
 * sandbox, once READY is published and outside any lock, while the job's
 * guard holds. Best effort: a failure keeps the project's drift marker.
 */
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

/**
 * Settles a git observation that is not a readable checkout: FAILED
 * recorded, or the job stopped. False when it is not readable yet (poll
 * again).
 */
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

/**
 * Reads every repository's checkout, the root first, and publishes READY
 * once each is readable; any other observation settles the poll instead.
 * Setup is projected independently from every repository mount.
 */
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
  // One sandbox, one generation: the root's sample stamps it.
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

/**
 * One poll of the recorded sandbox. True when provisioning settled (or must
 * stop) for this request; false to poll again. Every read records each
 * repository's mount on that sandbox (its git `repoId`) before anything is
 * read through it.
 */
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
      // The sandbox slept before its checkout was verified. A control session
      // that already exists makes no Core call, so provisioning wakes the
      // sandbox itself: one lease-guarded waking `git/status`, once per
      // attempt. Only this saga wakes; a lost sandbox (DELETED, FAILED) was
      // failed above and is never woken. The wake only wakes: readiness is
      // the next poll's non-waking read.
      if (wake.done) return false;
      wake.done = true;
      const woken = await observeWorktreeGitStatus(job, rootRepoId, true);
      return woken.kind === 'ok' ? false : settleObservation(job, woken);
    }
    case 'starting':
      return false;
  }
}

/**
 * Polls the recorded sandbox until its checkout reads READY or FAILED, or
 * the request's deadline passes (CREATING stays; the next attempt goes on).
 */
async function awaitWorktreeReadiness(job: ProvisioningJob): Promise<void> {
  // Copies: `recordRepositoryMount` keeps each one's `coreRepoId` current.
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

/** Runs one lease-holding provisioning attempt; always releases the lease. */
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
    // A lost lease publishes nothing; the new holder reconciles.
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

/**
 * Re-opens a FAILED worktree's provisioning as a new job (FAILED → CREATING
 * with the lease). A revision whose name may already hold a sandbox (one is
 * recorded, or a create under it is unresolved) cannot be created again:
 * the job moves to the next revision, retiring the old sandbox for purge and
 * keeping its mint counted. Null when another job owns the worktree.
 */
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

// ---------------------------------------------------------------------------
// The first chat
// ---------------------------------------------------------------------------

/**
 * Failures a retry with the same chat claim and sandbox can resolve: Core
 * timeouts, 5xx and busy answers, conversation readiness lost after the
 * create's check, an unsettled account or session, project defaults that
 * kept moving. Anything else (policy, balance, lifecycle, a typed refusal)
 * is the caller's answer.
 */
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

/**
 * The chats POST's create, rebuilt from the persisted first-chat fields and
 * the owner (R25). Its request-scoped inputs come from persisted facts: the
 * capability producer is the owner with the brand the creating request named
 * (no brand: no bundle can be built, as for a brandless host), the billing
 * owner is the owner's row, and Auto's fresh-create rollout gate is the
 * owner's model-routing flag. A first chat posts no opening prompt, so Auto
 * resolves no model at create, exactly as the chats POST without a prompt.
 */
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
            // `createChat` runs it for a fresh create only, so a settled or
            // re-entered first chat is never refused by a later rollback.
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

/** Why a worktree's stored first chat cannot be created as it stands (R30). */
type FirstChatBlock = 'capability-brand-missing' | 'auto-routing-unavailable';

/**
 * The first chat's preconditions that no request can supply later, checked
 * when a new id is admitted, before any claim or mint (R30): Auto needs the
 * owner's model-routing rollout, and a chat that builds a capability bundle
 * (its selections, or the project's defaults or instructions) needs the brand
 * its creating request named. Null when both hold.
 *
 * An explicit model is proved here too, with the chats POST's own semantics:
 * the same policy owner (`resolvePolicyOwner`) and the chat service's own
 * gate (`assertCloudModelSelectableForUser`: catalog membership, then the
 * organization policy). A model it refuses throws that refusal (a coded 403
 * `model_policy_blocked`, or a 400 for a model that is not in the catalog), as
 * the chats POST answers it. The first chat's defaults are immutable, so a
 * refusal found only when the first chat is created, after the sandbox is
 * provisioned, would leave a paid READY worktree whose every retry fails the
 * same way. The model proved is the one `createChat` will run, from the same
 * `requestedChatModelDefinitionId`: the named model, else the project's
 * default when the owner's catalog lists it. With neither, the chat runs Auto
 * or the persona default, which are proved only for the owner's AI gateway
 * rule: under "only this gateway" neither can run, so that refusal
 * (`gateway_required`) is thrown before the mint.
 */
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
      // The organization's defaults can need a bundle too (CAN-6237).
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
  // The same choice createChat makes, so admission proves the model it runs.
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
    // Auto and the persona default are never gateway models, so an owner that
    // allows only its AI gateway refuses them here, before the mint (CAN-5811).
    await assertCloudGatewayModelAllowed(user.id, workOwner, undefined);
  }
  return null;
}

/**
 * A first-chat precondition that held at admission and no longer does (the
 * owner's routing rollout ended, or the project's defaults now need a
 * bundle): the first-chat step fails with a typed, retryable worktree error,
 * never a not-found for a worktree that exists. Nothing is published; a retry
 * goes on once the precondition holds again.
 */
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

/**
 * Creates (or, for a retry, finds) the worktree's first chat with the id and
 * fields the create persisted, through the chats POST's own create service:
 * the project's plugin defaults and the chat's selections, the root slot the
 * worktree reserved for that id, its execution claim and Core idempotency by
 * chat id. A settled chat is answered without any Core call.
 */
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
    // The chat needs a capability bundle and the creating request named no
    // brand to build it against (admission refused that; the project's
    // defaults changed since).
    throw firstChatBlocked(row, 'capability-brand-missing');
  }
  const chat: CloudChatSummary = outcome.created.chat;
  // New Task's first message goes in under this same lease (REG-3094).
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

/** Stop only the sandbox this lease still owns; retain its row for retry/purge. */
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

/** Serialize first-chat completion and its spend-refusal stop under the job lease. */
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

// ---------------------------------------------------------------------------
// Advancing a claimed worktree
// ---------------------------------------------------------------------------

function assertProvisionable(row: WorktreeRow): void {
  if (row.archivedAt !== null || row.state === 'ARCHIVED') {
    throw new CloudWorktreeError('cloud-worktree-archived');
  }
  if (row.state === 'ARCHIVING') {
    throw new CloudWorktreeError('cloud-worktree-archiving');
  }
}

/**
 * Advances a claimed worktree as far as this request may: provisioning under
 * the job lease while CREATING (or, for an explicit retry, after FAILED),
 * then the first chat once READY. A create's replay of a FAILED worktree
 * answers the failure; only the explicit retry resumes it.
 */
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
    // Another request holds the job: this one answers pending.
    if ('token' in lease) {
      onLease?.('provisioning', lease.retryToken);
      await runProvisioningJob(deps, ctx, lease);
    }
  }

  // The project may have been deleted while Core worked.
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

/** The stored claim of an id, whoever holds it. */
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

/**
 * Whether a stored claim is this request's to resume: another project's id
 * is not found (never told apart from a missing one); other intent, or an
 * archived or purged id, conflicts.
 */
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
  // An organization's repository project (REG-3091) holds worktrees too; its
  // owner is checked as the work owner before anything is minted.
  let workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
  try {
    workspace = await getOwnedWorkspace(user.id, workspaceExternalId);
  } catch (error) {
    // A replayed key of a worktree a combine moved out of a project since
    // deleted still learns where the worktree is.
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

  // Replay before any flag, readiness, GitHub or capacity read.
  const claimed = await readClaimedWorktree(request.externalId);
  if (claimed !== null) {
    // A key of a worktree a combine moved away: typed, never advanced here.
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

  // Every first chat is v2 (CAN-7747), so this cheap create-only check
  // precedes admission, GitHub reads, capacity, and every sandbox effect.
  // Replays above retain their original decision.
  await selectNewChatProtocolVersion(workspace.coreContextAccountId);

  // A new id.
  assertCreationAdmitted(deps, user);
  assertCloudWorktreeMintable(workspace);
  // A new worktree mints billed compute: its owner funds it (R73).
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
    // Lost to a concurrent claim of the id (or the chat id) elsewhere.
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

// ---------------------------------------------------------------------------
// The sweep's resumption of a create (C5)
// ---------------------------------------------------------------------------

/** A create's refusal, as the sweep records the outcome. */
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
    // Another actor is driving the row: look again next pass, no backoff.
    case 'cloud-worktree-changed':
      return { kind: 'pending' };
    default:
      return { kind: 'failed', code: error.code };
  }
}

/**
 * Typed refusals of the stored first chat or stored state that no retry by
 * the sweep can change (the user's credits, the model policy or catalog, a
 * routing rollout, unreadable state); null for anything else, which the
 * sweep treats as a failure to report.
 */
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

/**
 * See `CloudWorktreeService.resumeCloudWorktreeProvisioning`. The owner and
 * the project come from the stored row; the job runs the create's replay
 * path (`advance(..., 'create')`) within the sweep's deadline, so the
 * persisted claim, sandbox name and first-chat defaults are reused as they
 * are, and the READY publication converges the ports saved meanwhile.
 */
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
  // A setup cancelled into retention is no job (C1).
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

// ---------------------------------------------------------------------------
// Lifecycle (C1)
// ---------------------------------------------------------------------------

/**
 * The lifecycle change as the service accepts it, re-validated whatever the
 * route already checked: a non-negative integer revision, and a cancel only
 * into retention.
 */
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

/** Sandbox names a pending mint claim of `row` may have created. */
function claimedSandboxNames(row: WorktreeRow): ReadonlySet<string> {
  const names = new Set<string>();
  for (const token of pendingWorktreeSandboxClaims(row)) {
    const revision = readSandboxClaimRevision(token);
    // An unreadable claim stays as the purge barrier; nothing to name.
    if (revision !== null) {
      names.add(worktreeSandboxName(row.externalId, revision));
    }
  }
  return names;
}

/**
 * Records for cleanup every sandbox Core holds under a name one of the row's
 * pending mints claimed (an accepted create whose answer was lost, or that a
 * fenced worker can no longer record). Never adopted, never deleted here. A
 * create Core cannot list yet keeps its claim as the purge barrier (C4).
 */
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
    // The claims stay as the barrier and the cleanup sweep retries discovery.
    log.warn('cancelled cloud worktree sandboxes not listed', {
      worktreeId: row.id,
      error: errorMessage(error),
    });
  }
}

/**
 * Bounds cancellation's Core reads, including the list API that has no
 * abort option. A late list answer has no writer attached to it: after this
 * wait ends, it cannot retain or stop anything.
 */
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

/**
 * Whether the worktree is still retained at the lifecycle revision its
 * cancel committed: a restore (and any retry after it) since moves it on.
 */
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

/**
 * Stops every sandbox the worktree names (current and retired), so a
 * retained setup holds no running VM. Stop is idempotent and never wakes.
 * Fenced by the lifecycle revision the cancel committed, re-read before each
 * stop: once the worktree is restored (and perhaps retried onto a new
 * sandbox), nothing more is stopped.
 */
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
      // Core is down, or already stopped/gone: the next cleanup pass retries;
      // permanent deletion remains the purge's.
      log.warn('cancelled cloud worktree sandbox not stopped', {
        worktreeId,
        sandboxId,
        error: errorMessage(error),
      });
    }
  }
}

/**
 * Reconciles what a cancelled setup may still have in flight, after its
 * fence committed (no lock is held across Core): every sandbox a pending mint
 * claimed is recorded for cleanup, then every sandbox the worktree names is
 * stopped. Nothing is checkpointed, torn down or deleted: the mount never
 * became ready, and deletion is the purge's (C4). Best effort and
 * idempotent; repeated cancels and the cleanup sweep run it again.
 */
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

/**
 * After a restore (C3 step 1): reachability is back, and a non-waking probe
 * decides what the sandbox is. A stopped one stays deferred until the user's
 * explicit wake; a confirmed loss makes the sticky marker; a transient Core
 * failure decides nothing. Best effort: the restore stands whatever happens.
 */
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

/**
 * Takes back the owner's held or failed first message of a worktree
 * (REG-3094): a handled withdrawal, or null when normal cancel applies.
 */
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
    // A rebuild may have moved the chat; cancellation must cover the actual post.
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

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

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
      // The refusals that cost nothing answer before the balance (FF-5);
      // `advance` checks them again on its own read.
      assertProvisionable(row);
      // Scope comes from the stored row only; the project must be live.
      const workspace = await getOwnedWorkspace(
        userId,
        row.cloudWorkspace.externalId,
      );
      // A retry can mint the next sandbox revision: funded first (R75).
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
          // Run may wake a checkout, or follow a terminal that already woke it.
          // Setup history can refresh lastProviderSessionId without checking
          // the checkout, so verify even when the recorded generation matches.
          // Never rebind an unresolved attempt on behalf of a retry.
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
      // An archived worktree posts no first message any more (REG-3094).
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
        // Retention keeps these sandboxes; cleanup only stops them. Their
        // unresolved claims also remain available to future discovery passes.
        return { deleted: 0, failed: 0 };
      }
      return cleanupRetiredWorktreeResources(deps, worktreeId, options);
    },
  };
}

/**
 * The worktree after an archive or recovery step, whatever the job's outcome:
 * whether a job still works on it is read from the worktree itself
 * (`cloud-worktree-lifecycle-actions.ts`), never from the outcome.
 */
async function jobResult(
  userId: number,
  worktreeExternalId: string,
): Promise<{ readonly worktree: CloudWorktreeDto }> {
  return { worktree: await readWorktreeDto(userId, worktreeExternalId) };
}

// ---------------------------------------------------------------------------
// Default wiring and module-level entry points
// ---------------------------------------------------------------------------

/**
 * The production wiring. Exported so the default can be pinned by a test
 * (notably that the archive job is given Core's archive fence); the
 * service itself reaches it only through the module-level entry points.
 */
export function createDefaultCloudWorktreeDependencies(): CloudWorktreeServiceDependencies {
  const core = getCoreFacade();
  return {
    core,
    github: {
      getBranchHead: getRepositoryBranchHead,
      getRepository: getUserRepository,
      readManifest: readCloudManifestSnapshot,
    },
    // Core's archive fence: a Core without it blocks the archive (nothing is
    // checkpointed, torn down or stopped without an explicit discard). Only
    // the hermetic E2E harness (never a production build) swaps in its
    // stand-in.
    archiveSafety: harnessArchiveSafety() ?? createCoreArchiveSafety(core),
    // The spend gate every archive wake passes (R73, R75).
    assertArchiveWakeFundable: assertWorktreeComputeFundable,
    connection: { requireGitHubCloudAccess, markGitHubCloudNeedsReauth },
    // `CLOUD_WORKTREE_CREATION_ENABLED`: exact `true` only; a missing,
    // malformed or unreadable value keeps new worktrees unavailable.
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

/** See `CloudWorktreeService.createCloudWorktree`. */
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

/** One template project of a cloud run in a project folder (CAN-6672). */
export interface CloudProjectRunCheckout {
  /** The template project the run sandbox's checkout override names. */
  readonly templateProjectId: string;
  /** `owner/name` on GitHub. */
  readonly repository: string;
  /** The GitHub App installation that reaches it. */
  readonly installationId: string;
  /** Its folder under the sandbox root. */
  readonly mountPath: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

/**
 * The checkouts a cloud run in a repository project's folder starts from
 * (CAN-6672, plan CP-29): every template project, in the project's order,
 * pinned where a new worktree with no chosen base would start. Refuses as a
 * worktree create does when the template is not ready, a base can't be read
 * or GitHub needs the user to sign in again.
 */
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

/**
 * One file of a project repository at a pinned commit, read with the user's
 * token (a project workflow a cloud run starts from, CAN-6672): its bytes,
 * or null when the commit holds no such file. GitHub failures refuse as a
 * worktree create's reads do.
 */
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

/** See `CloudWorktreeService.withdrawCloudWorktreeFirstMessage`. */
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

/** See `CloudWorktreeService.retryCloudWorktreeProvisioning`. */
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

/** See `CloudWorktreeService.getCloudWorktree`. */
export function getCloudWorktree(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeDto> {
  return service().getCloudWorktree(userId, worktreeExternalId);
}

/** See `CloudWorktreeService.getCloudWorktreeCreation`. */
export function getCloudWorktreeCreation(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeCreationRead> {
  return service().getCloudWorktreeCreation(userId, worktreeExternalId);
}

/** See `CloudWorktreeService.getCloudWorktreeSummary`. */
export function getCloudWorktreeSummary(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudWorktreeSummaryDto> {
  return service().getCloudWorktreeSummary(userId, worktreeExternalId);
}

/** See `CloudWorktreeService.updateCloudWorktree`. */
export function updateCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  patch: CloudWorktreeUpdatePatch,
): Promise<CloudWorktreeDto> {
  return service().updateCloudWorktree(userId, worktreeExternalId, patch);
}

/** See `CloudWorktreeService.archiveCloudWorktree`. */
export function archiveCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeArchiveRequest,
): Promise<CloudWorktreeArchiveResult> {
  return service().archiveCloudWorktree(userId, worktreeExternalId, request);
}

/** See `CloudWorktreeService.continueCloudWorktreeArchive`. */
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

/** See `CloudWorktreeService.chooseCloudWorktreeArchive`. */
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

/** See `CloudWorktreeService.resumeCloudWorktreeArchive`. */
export function resumeCloudWorktreeArchive(
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<CloudWorktreeArchiveOutcome> {
  return service().resumeCloudWorktreeArchive(worktreeId, options);
}

/**
 * Advances the archive job of `worktreeId` for a caller already holding its
 * lease (`guard`) until `deadlineMs` (epoch ms), with the production wiring
 * (the refusing archive-safety adapter). The lease stays the caller's.
 */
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

/** See `CloudWorktreeService.setCloudWorktreeLifecycle`. */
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

/**
 * Verifies the worktree's sandbox with the production wiring (C3): a
 * non-waking probe, or with `wake` the caller's explicit consent to resume a
 * stopped sandbox (the caller checks spendability first). See
 * `CloudWorktreeService.verifyCloudWorktreeSandbox`.
 */
export function verifyCloudWorktreeSandbox(
  worktreeId: number,
  options: { readonly wake: boolean; readonly signal?: AbortSignal },
): Promise<CloudWorktreeVerification> {
  return service().verifyCloudWorktreeSandbox(worktreeId, options);
}

/**
 * The best-effort, non-waking sandbox check `setCloudWorktreeLifecycle` runs
 * once a restore commits, for a restore committed elsewhere (a keyed web core
 * restore, CAN-6109). Never throws.
 */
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

/** See `CloudWorktreeService.recoverCloudWorktree`. */
export function recoverCloudWorktree(
  userId: number,
  worktreeExternalId: string,
  request: CloudWorktreeRecoverRequest,
): Promise<CloudWorktreeRecoveryResult> {
  return service().recoverCloudWorktree(userId, worktreeExternalId, request);
}

/** See `CloudWorktreeService.chooseCloudWorktreeRecovery`. */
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

/** See `CloudWorktreeService.resumeCloudWorktreeRecovery`. */
export function resumeCloudWorktreeRecovery(
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<CloudWorktreeRecoveryOutcome> {
  return service().resumeCloudWorktreeRecovery(worktreeId, options);
}

/**
 * Advances the recovery of `worktreeId` for a caller already holding its
 * lease (`guard`) until `deadlineMs` (epoch ms), with the production wiring.
 * The lease stays the caller's.
 */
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

// ---------------------------------------------------------------------------
// The cloud sweep (C5)
// ---------------------------------------------------------------------------

/**
 * A purged worktree's refs still due after its Core purge, through the
 * purge's own claim and pass (C4's journal, fenced and backed off exactly as
 * the trash sweep's). Loaded on first use, as the trash sweep loads its
 * GitHub wiring.
 */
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

/** Loaded lazily: keeps the GitHub client out of this module's graph. */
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
    // C8: a pending automatic branch rename, its sweep backoff respected.
    renameBranches: (worktreeId, options) =>
      advanceWorktreeBranchRenames(worktreeId, options),
    refreshPullRequests: refreshPullRequestsForSweep,
    now: () => new Date(),
  };
}

/**
 * The usage-sync cron's worktree phase (C5): retired-resource cleanup, refs
 * still due after a Core purge, pending automatic branch renames (C8), then
 * unfinished creates, archives and rebuilds, each through its own job's
 * entry point, then open pull requests (REG-3026), until `deadlineMs`.
 * Never throws; see `cloud-worktree-reconcile.ts`.
 */
export function reconcileCloudWorktreeJobs(options: {
  readonly deadlineMs: number;
}): Promise<CloudWorktreeReconcileResult> {
  return runCloudWorktreeReconciliation(reconcilePorts(), options);
}

/**
 * The usage-sync cron's loss sweep (C5): every live worktree's sandbox is
 * verified without waking it, until `deadlineMs`. Never throws.
 */
export function sweepWorktreeSandboxLoss(options: {
  readonly deadlineMs: number;
}): Promise<CloudWorktreeLossSweepResult> {
  return runWorktreeSandboxLossSweep(reconcilePorts(), options);
}

/**
 * The usage-sync cron's whole worktree phase (C5, FR-4): the jobs, then the
 * loss sweep, inside the route's deadline. Never throws; see
 * `runCloudWorktreeCronPhase`.
 */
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
  // Add repository: a combine no browser is left to read is moved on here. A
  // saved decision (a finalize or a cancel) is dispatched again, and an
  // undecided combine that is not blocked advances, after its backoff.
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
