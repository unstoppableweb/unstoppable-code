import { recordCloudMemoryIsolation } from '@/lib/memory-sync/cloud-trusted-admission';
import type { SelectionRefOwner } from '@canopy/protocol/plugins';
import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import { assertWorktreeSandboxWakeable } from './cloud-worktree-sandbox-state';
import { replaceCloudItemGroupMemberLocked } from './cloud-item-group-store';
import {
  coreSessionBillingFields,
  definitivelyRejectedProvisioning,
} from './cloud-core-session-start';
import { recordCloudProvisioningSession } from './cloud-provisioning-service';
import { withTurnEffectsMarked } from './cloud-turn-end-effects';
import {
  isChatSendFenceRefusal,
  withChatSendFence,
} from './cloud-chat-send-fence';
import {
  readCloudItemGroups,
  projectCloudItemGroupMetadata,
} from './cloud-item-group-model';
import {
  isSidebarItemGroupId,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import { MEMBER_ORG_PROJECT_LIMIT } from '@canopy/protocol/org-projects';
import {
  claimWorkspaceSandboxAdmission,
  countHeldSandboxMints,
  releaseRejectedWorkspaceSandboxAdmission,
} from './sandbox-admission';
import {
  measureCloudLatency,
  recordCloudLatency,
} from '@/lib/cloud/cloud-latency';
import { cloudChatAddressContext } from '@/lib/cloud/cloud-hidden-context';
import { coreHiddenContextItems } from '@/lib/cloud/cloud-hidden-context-placement';
// ---------------------------------------------------------------------------
// Cloud chat service: per-user agentic-core tenancy, workspaces, and chat rows.
//
// A CloudWorkspace is the container chats live in and the owner of the Core
// sandbox they share as a filesystem; a CloudChat row = one Core agent session.
// Messages are never stored locally — Core's transcript is the source of truth;
// this module only owns ownership, provisioning, and the user → context-account
// mapping.
//
// ONE WORKSPACE, ONE SANDBOX, and the workspace owns it. Workspace creation
// mints that sandbox eagerly when the capacity budget and Core allow; otherwise
// the first chat retries lazily. Every chat attaches to the bound id
// unconditionally. A chat therefore never decides its own filesystem — the
// workspace already did. The predecessor of this rule tried to resolve the
// sandbox from a SIBLING chat's session, which could not converge: Core does
// not provision a session's sandbox until that session's first message, so two
// chats opened back to back (two tabs, nothing typed yet) each minted their own
// and diverged permanently.
//
// Ownership always walks chat → workspace → account → userId; there is no
// account reference on a chat to short-circuit through.
//
// Provisioning a chat spans two systems that cannot be committed together, so it
// is a saga with exactly one implementation (`provisionChat`) and one settled
// state. The order is load-bearing and pinned by the interleaving tests:
//
//   1. authz          — workspace, then the tab's parent chat: every 404 lands
//                       before anything observable happens
//   1b. retry screen  — a SETTLED row already holding the client-minted
//                       externalId is the answer to this create, so it is handed
//                       back here, ahead of both gates. It provisions no
//                       sandbox, starts no session and spends nothing, so
//                       answering it 429 or 402 would break the idempotency the
//                       externalId exists to provide.
//   1c. sandbox bound — 429 when this create would push the user past the
//                       per-window workspace-mint cap. A bound sandbox bypasses
//                       unconditionally because attaching it mints nothing.
//                       Before the spend gate for the same reason authz is: the
//                       gate writes.
//   2. spend gate     — 402 before any row or Core call (the gate WRITES: it
//                       applies allotment grants)
//   3. claim          — INSERT PENDING (or re-enter an unsettled row from an
//                       earlier attempt); claims the externalId, so a client-id
//                       collision dies here, before Core can mint and orphan a
//                       session. The claim's externalId is also Core's
//                       idempotency key, so a retry cannot buy a second session.
//   4. Core           — bind the WORKSPACE's sandbox (CAS + create, or read the
//                       one already bound) → startAgentSession attached to it
//   4b. record mint   — persist coreAgentSessionId, still PENDING
//   5. settle         — flip to READY
//   6. opening prompt — best effort; the chat already exists
//
// Every provisioning-state transition in that list is a COMPARE-AND-SET on the
// state its caller believed it was leaving (see `NOT_SETTLED`), because two
// attempts at one create run the saga concurrently against one row: READY is
// terminal, so a losing attempt can never take a settled chat back out of the
// listings.
//
// The user's Core tenancy is provisioned by the same shape of saga, one level
// up (`ensureAccount`): claim the local row first, persist each Core id as it
// comes back, and treat "both ids present" as settled.
//
// Step 4b is the hinge. Every failure after Core has minted a session leaves a
// row that POINTS at it — FAILED from 4c, PENDING from a crashed 5 — so
// `reconcileProvisioningStragglers` can ask Core whether it is alive and adopt
// it. Only a failure before the mint leaves the `''` sentinel, and then there is
// genuinely nothing to adopt. Non-READY rows are invisible to every read path.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { CapabilityBundleStorageError } from '@/lib/capabilities/sealed-capability-bundle';
import { cloudWatcherDeliveryMarks } from '@/lib/cloud/cloud-watcher-delivery-marks';
import { cloudTurnProvenanceSenders } from '@/lib/cloud/cloud-turn-provenance-senders';
import { replayedCoreSender } from '@/lib/cloud/cloud-agent-sender';
import { canonicalizeUuid } from '@/lib/uuid';
import { normalizeTryItCapabilities } from '@canopy/protocol/try-it';
import type { SharedContainerCapability } from '@canopy/protocol/shared-containers';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import { createHash, randomUUID } from 'node:crypto';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import {
  CORE_CONTRACT_VIOLATION,
  CORE_SANDBOX_PROVISION_TIMEOUT_MS,
  CLOUD_SANDBOX_TIMEOUT_MS,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import type { CoreSandboxLaunchMode } from '@/lib/agentic-core/core-facade';
import { loadCoreModelDefinitionSnapshot } from '@/lib/agentic-core/core-model-definition-snapshot';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  assertCloudFunding,
  modelFundingNeed,
} from '@/lib/cloud/cloud-funding-policy';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import {
  verifiedWorkOwnerForWorkspace,
  WorkOwnerRefusedError,
  type VerifiedWorkOwner,
} from '@/lib/work-owner/verified-work-owner';
import {
  isGuestAllowedCoreDefinition,
  loadCloudModelCatalogForUser,
  resolveExplicitCoreHarness,
  resolveGuestCloudModelDefinitionId,
  type CloudModelCatalogResponse,
} from '@/lib/cloud/model-catalog';
import {
  assertCloudGatewayModelAllowed,
  resolveCloudGatewaySelection,
} from '@/lib/cloud/cloud-gateway-models';
import {
  assertCoreModelAllowedForUser,
  CloudGatewayModelError,
  getModelPolicyForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { loggerFor } from '@/lib/logger';
import { GatewayLlmJson } from '@/lib/memory/llm';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { Prisma } from '../../../generated/client';
import type {
  AgentTurnInterruptResult,
  CoreMessage,
  CoreTurnInterruptReason,
  CoreModelDefinition,
  CoreThinkingUpdate,
  ForkSessionResult,
  PostMessageInput,
  PostMessageResult,
  SessionCapabilityBundle,
  StartSessionResult,
} from '@/lib/agentic-core/types';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import { bundleOffersManagedDelegation } from '@/lib/agent-actions/bundle-server';
import { SHORT_CHAT_TITLE_SYSTEM_PROMPT } from '@canopy/protocol/generated-names';
import {
  conversationTurnIdOf,
  CLOUD_HISTORY_TRUNCATED_NOTICE,
  CLOUD_HISTORY_UNAVAILABLE_NOTICE,
  CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
  agentTaskSpawnKey,
  agentTaskTurnIdentity,
  agentTaskTurnSpawnKeys,
  coreSessionEventHarnessEvent,
  coreSessionEventTaskMessage,
  coreSessionEventTaskError,
  coreSessionEventHarnessWarning,
  coreSessionEventToolActivity,
  parseWireFrame,
  type CloudAgentTask,
  type CloudAgentTaskError,
  type CloudCoreSessionEvent,
  type CloudCoreSessionEventPage,
  type CloudCoreToolCall,
  type CloudCoreToolResult,
  type CloudHarnessWarning,
} from '@/lib/cloud/core-wire';
import { BACKGROUND_WORK_SETTINGS_KEPT } from '@/lib/cloud/background-work-wire';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { isTerminalChatSessionStatus } from '@/lib/cloud/cloud-session-status';
import type {
  CapabilityBundleSessionState,
  CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  validateWorkspaceTemplateStarterPrompts,
  type WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol';
import {
  isProjectStartPage,
  type ProjectStartPage,
} from '@canopy/protocol/start-page';
import {
  capabilityBundleSessionStateForDigests,
  capabilityDetailsForChat,
  parsePluginSelectionsInput,
  sessionCustomInstructions,
  type CloudChatCapabilityDetails,
} from '@/lib/capabilities/cloud-chat-capabilities';
import {
  capabilityDetailsForDigest,
  getCapabilityBundleByDigest,
  getCapabilityBundleDetailsByDigests,
  getOrCreateCapabilityBundle,
} from '@/lib/capabilities/capability-bundle-service';
import {
  chatDefaultPluginSelections,
  effectivePluginSelections,
  legacyChatPluginSelectionOverrides,
  inheritedPluginSelections,
  isEmptyPluginSelection,
  keepOverridesMcpServerChoice,
  legacyPluginSelectionOverrides,
  NO_PLUGIN_SELECTION_OVERRIDES,
  organizationDefaultsBehind,
  pluginDefaultsRevision,
  parsePluginSelectionOverrides,
  samePluginSelectionOverrides,
  samePluginSelections,
  subtractPluginSelections,
  withOnlyAllowedOrganizationOverrides,
  workspaceOwnDefaultsOf,
  type OrganizationDefaultsLayer,
  type PluginSelectionOverrides,
} from '@/lib/capabilities/plugin-selection-overrides';
import { readOrganizationCapabilityLayer } from '@/lib/capability-setup/organization-layer';
import { syncCapabilityBundleBlobs } from '@/lib/capabilities/capability-blob-sync';
import {
  CAPABILITY_BUNDLE_CORE_HANDOFF_TIMEOUT_MS,
  beginCapabilityBundleDeliveryHandoff,
  claimCapabilityBundleDelivery,
  claimCapabilityBundleFence,
  getCapabilityBundleReplayDigest,
  markCapabilityBundleDeliveryAcceptanceUnknown,
  releaseCapabilityBundleDelivery,
  resolveCapabilityBundleDelivery,
  type CapabilityBundleDeliveryLease,
} from './capability-bundle-delivery-lease';
import type {
  ConversationAcceptedTurn,
  CoreConversationSendInput,
} from './conversation-v2-wire';

const logger = loggerFor('cloud-service');

import {
  CloudNotFoundError,
  CloudLifecycleConflictError,
  CloudMcpAccountRefError,
  CloudMcpAccountUnusableError,
  CloudWorkspaceDefaultsConflictError,
  CloudWorkspaceDefaultsLimitError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from './cloud-errors';
import { lockPersonalConnection } from '@/lib/mcp-connections/connection-lock';
import { connectionBrandListsServer } from '@/lib/capabilities/connection-brand-eligibility';
import { missingCloudUsableCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';
import {
  decideWorkspaceMcpAccountAdd,
  type WorkspaceMcpAccountAddSkip,
} from './workspace-mcp-account-add';
import {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from './model-library-error';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import type { ModelLibraryAccess } from '@canopy/protocol';
export { CloudNotFoundError } from './cloud-errors';
import {
  assertCloudExecutionBinding,
  assertCloudExecutionTarget,
} from './cloud-execution-guard';
import {
  CHAT_WORKTREE_SELECT,
  admitChatWorktreeExecution,
  admitWorktreeExecutionLocked,
  chatSandboxBinding,
  hasUnsettledWorktreeExecution,
  readWorktreeLocked,
  staleChatBindingError,
  toOwnedChatWorktree,
  type ChatWorktreeRow,
  type OwnedChatSandboxBinding,
  type OwnedChatWorktree,
  type WorktreeExecutionScope,
} from './cloud-worktree-routing';
import { recordPendingBranchRename } from './cloud-worktree-branch-rename';
import {
  cloudWorktreeFirstMessagePending,
  readCloudWorktreeFirstMessage,
} from './cloud-worktree-first-message';
import {
  CloudWorktreeError,
  cloudWorktreeCombining,
} from './cloud-worktree-errors';
import { WorktreeJobGuardError } from './cloud-worktree-jobs';
import type {
  CloudWorktreeState,
  CloudWorktreeSummaryDto,
} from './cloud-worktree-contracts';
import { toCloudWorktreeSummaryDto } from './cloud-worktree-projection';
import {
  assertWorkspaceNotCombining,
  assertWorktreeRootSlotLocked,
  lockCloudWorktree,
  WORKTREE_ROW_INCLUDE,
  type WorktreeRow,
} from './cloud-worktree-store';
import { assertCloudWorktreeNotMoved } from './cloud-worktree-move-receipt';
import {
  parseCloudManifestSnapshot,
  type CloudManifestSnapshot,
} from './cloud-manifest';
import type {
  CloudRepositoryCreateRequest,
  CloudWorkspaceExecutionKind,
  CloudWorkspaceRepositoryDto,
  CloudWorkspaceRepositorySourceKind,
  CloudWorkspaceRepositorySummaryDto,
  RepositoryProvisioningState,
} from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';
import { fingerprintCloudRepositoryRequest } from './cloud-repository-fingerprint';
import {
  CLOUD_WORKSPACE_REPOSITORY_DETAIL_INCLUDE,
  CLOUD_WORKSPACE_REPOSITORY_DETAIL_SELECT,
  CLOUD_WORKSPACE_REPOSITORY_SUMMARY_INCLUDE,
  deriveRepositoryWorkspaceName,
  toCloudWorkspaceRepositoryDto,
  toCloudWorkspaceRepositorySummary,
  type CloudWorkspaceRepositoryDetailRow,
  type CloudWorkspaceRepositorySummaryRow,
} from './cloud-repository-projection';
import {
  CloudRepositoryFenceAbort,
  createCloudRepositoryStore,
  linkCreationAttemptWorkspace,
  type CloudRepositoryCreationLease,
  type CloudRepositoryFencedResult,
  type CloudRepositoryFencedState,
  type CloudRepositoryStore,
  type CloudWorkspaceRepositoryMetadata,
} from './cloud-repository-store';
import {
  lockCloudWorkspace,
  setChatLifecycle,
  setWorkspaceLifecycle,
  beginCloudProvisioning,
  completeCloudProvisioningLocked,
  finalizeProvisionedChat,
  listedWorkspaceOwnerWhere,
} from './cloud-lifecycle-service';
import { publishCloudChatCreated } from './cloud-workspace-realtime-publish';
import { CLOUD_WORKSPACE_REVISION_BUMP } from '@/lib/cloud/cloud-workspace-revision';

/**
 * Thrown when the saga minted a Core session it could not finish settling onto
 * its row (→ 500). The row is left unsettled but pointing at the session, so the
 * reconciler recovers it; the ids ride out here as well because a 500 that names
 * the live session it left behind is the difference between a two-minute log
 * grep and a manual audit of Core.
 */
export class CloudProvisioningError extends Error {
  readonly chatExternalId: string;
  readonly coreAgentSessionId: string;

  constructor(
    chatExternalId: string,
    coreAgentSessionId: string,
    cause: unknown,
  ) {
    super(
      `cloud chat ${chatExternalId} could not be settled onto core session ${coreAgentSessionId}`,
      { cause },
    );
    this.name = 'CloudProvisioningError';
    this.chatExternalId = chatExternalId;
    this.coreAgentSessionId = coreAgentSessionId;
  }
}

/**
 * Thrown when the user's Core tenancy is mid-provisioning behind another
 * request's claim (→ 503, retryable).
 *
 * Not a failure of this request's work: the claim exists and someone else owns
 * finishing it, so the honest answer is "come back in a moment" rather than
 * provisioning a second tenancy alongside it.
 */
export class CloudAccountProvisioningError extends Error {
  readonly code = 'CLOUD_ACCOUNT_PROVISIONING' as const;
  readonly retryAfterSeconds = 2;

  constructor() {
    super('Cloud account is still being set up. Try again in a moment.');
    this.name = 'CloudAccountProvisioningError';
  }
}

/**
 * Thrown when another request is mid-way through binding this workspace's
 * sandbox (→ 503, retryable).
 *
 * The workspace-level twin of `CloudAccountProvisioningError`, and it exists
 * for the same reason: the claim holder owns finishing it, and proceeding
 * anyway is exactly how one workspace ends up with two filesystems. The wait is
 * one Core call long, and the claim goes stale on its own if its holder dies —
 * see `WORKSPACE_SANDBOX_CLAIM_STALE_MS`.
 */
export class CloudWorkspaceProvisioningError extends Error {
  readonly code = 'CLOUD_WORKSPACE_PROVISIONING' as const;
  readonly retryAfterSeconds = 2;

  constructor() {
    super('Cloud workspace is still being set up. Try again in a moment.');
    this.name = 'CloudWorkspaceProvisioningError';
  }
}

/**
 * Thrown when a create would take the user past the fresh-sandbox bound
 * (→ 429). Carries the seconds until the oldest counted window rolls over, so
 * the route can answer with a `Retry-After` a client can actually obey.
 */
export class CloudProvisioningLimitError extends Error {
  readonly code = 'CLOUD_PROVISIONING_LIMIT' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Too many cloud workspaces started recently. Try again shortly.');
    this.name = 'CloudProvisioningLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * A capability-state writer lost every one of its bounded version-guarded
 * attempts (REG-2782) — the row kept moving under it. Surfaced instead of
 * looping forever; the caller retries the whole request against fresh state.
 */
export class CloudCapabilityStateConflictError extends Error {
  constructor() {
    super('capability state changed concurrently; retry the request');
    this.name = 'CloudCapabilityStateConflictError';
  }
}

/** The chat no longer points at the terminal Core session the caller chose. */
export class CloudTerminalSourceConflictError extends Error {
  constructor() {
    super('terminal source changed');
    this.name = 'CloudTerminalSourceConflictError';
  }
}

/**
 * A v2 source's continuation key holds a live v1 fork a pre-fix binary minted.
 * Binding it would downgrade the chat and minting another would duplicate it,
 * so the chat cannot continue in place.
 */
export class CloudContinuationReceiptConflictError extends Error {
  constructor() {
    super('pre-fix continuation receipt');
    this.name = 'CloudContinuationReceiptConflictError';
  }
}

/** Another request owns the one bundle-bearing handoff for this chat. */
export class CloudCapabilityDeliveryBusyError extends Error {
  readonly code = 'CLOUD_CAPABILITY_DELIVERY_BUSY' as const;
  readonly retryAfterSeconds = 2;

  constructor() {
    super(
      'A capability update is being delivered. Try this turn again shortly.',
    );
    this.name = 'CloudCapabilityDeliveryBusyError';
  }
}

/** A model setter named no selectable model in the user's Cloud catalog. */
export class CloudInvalidModelError extends Error {
  constructor() {
    super('model is not available');
    this.name = 'CloudInvalidModelError';
  }
}

/** A fresh Auto create crossed the server operation boundary while rollout was off. */
export class CloudModelRoutingUnavailableError extends Error {
  constructor() {
    super('Model routing is unavailable');
    this.name = 'CloudModelRoutingUnavailableError';
  }
}

/**
 * Core is not ready for a conversation v2 chat, so nothing was created. New
 * chats are v2 only (CAN-7747); a retry succeeds once Core is ready.
 */
export class CloudConversationV2UnavailableError extends Error {
  /** Refused before anything was claimed, so New Task can reopen its draft. */
  readonly code = 'cloud-conversation-v2-unavailable';
  constructor() {
    super("Can't start a new chat right now. Try again in a moment.");
    this.name = 'CloudConversationV2UnavailableError';
  }
}

/** A create that must keep its client-minted id found the id taken. */
export class CloudChatExternalIdTakenError extends Error {
  constructor() {
    super('The chat id is already taken');
    this.name = 'CloudChatExternalIdTakenError';
  }
}

/**
 * The requested owner organization is unknown, deleted, or the caller is not
 * a member of it (CAN-3458). Deliberately one answer for all three so a forged
 * id reveals nothing about which organizations exist.
 */
export class CloudOwnerOrganizationNotFoundError extends Error {
  readonly code = 'organization_not_found';
  constructor() {
    super('Organization not found');
    this.name = 'CloudOwnerOrganizationNotFoundError';
  }
}

/**
 * Resolve a client-supplied owner organization (wire external id) to its
 * internal id, proving the caller is a current member of a live organization.
 * Throws {@link CloudOwnerOrganizationNotFoundError} otherwise.
 */
export async function resolveCloudWorkspaceOwnerOrganization(
  userId: number,
  organizationExternalId: string,
): Promise<number> {
  if (!isUuid(organizationExternalId)) {
    throw new CloudOwnerOrganizationNotFoundError();
  }
  const organizationId = await liveOrganizationMembershipId(prisma, userId, {
    externalId: organizationExternalId.toLowerCase(),
  });
  if (organizationId === null) {
    throw new CloudOwnerOrganizationNotFoundError();
  }
  return organizationId;
}

/**
 * The GitHub App installation id of an owner organization's ACTIVE GitHub
 * connection, for a current member (REG-3091); null when the organization has
 * none or it is suspended. Throws {@link CloudOwnerOrganizationNotFoundError}
 * for a non-member. Reads the row `loadOrganizationGitHubConnection` reads;
 * that module pulls in Better Auth, which this service must not.
 */
export async function loadCloudWorkspaceOwnerOrganizationInstallation(
  userId: number,
  organizationExternalId: string,
): Promise<string | null> {
  const organizationId = await resolveCloudWorkspaceOwnerOrganization(
    userId,
    organizationExternalId,
  );
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId },
    select: { installationId: true, status: true },
  });
  return connection?.status === 'ACTIVE'
    ? String(connection.installationId)
    : null;
}

/**
 * Whether a current member may add another repository project the
 * organization owns (REG-3091), with the checks a member's desktop project
 * create makes: the member is under `MEMBER_ORG_PROJECT_LIMIT`
 * (`cloud-repository-member-project-limit`).
 * With `providerRepoId` (a picked repository), the member must not already
 * have a copy of it there (`cloud-repository-org-copy-exists`), checked
 * before the limit so a member at the limit is sent to that copy.
 * `workspaceExternalId` is the request's own project, never counted, so a
 * resumed create is not refused by itself. Throws
 * {@link CloudOwnerOrganizationNotFoundError} for a non-member.
 */
export async function admitCloudOrganizationRepositoryProject(
  userId: number,
  organizationExternalId: string,
  workspaceExternalId: string,
  providerRepoId: string | null,
): Promise<void> {
  const organizationId = await resolveCloudWorkspaceOwnerOrganization(
    userId,
    organizationExternalId,
  );
  // Fails fast before any GitHub call; the insert re-checks under a lock.
  // The member's copy comes first: one at the limit is sent to it.
  const member = { userId, organizationId, workspaceExternalId };
  if (providerRepoId !== null) {
    await requireNoMemberRepositoryCopy(prisma, { ...member, providerRepoId });
  }
  await requireMemberRepositoryProjectCapacity(prisma, member);
}

/**
 * Throws `cloud-repository-member-project-limit` when the member already
 * holds `MEMBER_ORG_PROJECT_LIMIT` repository projects in the organization,
 * not counting `workspaceExternalId` (the request's own project).
 */
async function requireMemberRepositoryProjectCapacity(
  client: Prisma.TransactionClient,
  member: {
    readonly userId: number;
    readonly organizationId: number;
    readonly workspaceExternalId: string;
  },
): Promise<void> {
  // Only this member's cloud repository projects in the organization count,
  // archived ones too, as desktop counts its undeleted member projects; a
  // deleted (trashed) one is out, like desktop's DELETED.
  const projects = await client.cloudWorkspace.count({
    where: {
      ownerOrganizationId: member.organizationId,
      account: { userId: member.userId },
      executionKind: 'REPOSITORY',
      // A combination (Add repository) is not a member project.
      repositorySourceKind: { not: 'COMPOSITION' },
      expiresAt: null,
      purgedAt: null,
      externalId: { not: member.workspaceExternalId },
    },
  });
  if (projects >= MEMBER_ORG_PROJECT_LIMIT) {
    throw new CloudRepositoryError('cloud-repository-member-project-limit');
  }
}

/**
 * Throws `cloud-repository-org-copy-exists`, naming the copy in
 * `details.workspaceId`, when the member already has an active cloud project
 * of this GitHub repository in the organization (REG-3091): desktop gives a
 * member one copy of an organization project. `workspaceExternalId` is the
 * request's own project, never a copy, so a resumed create or a replay is
 * not refused by itself.
 */
async function requireNoMemberRepositoryCopy(
  client: Prisma.TransactionClient,
  member: {
    readonly userId: number;
    readonly organizationId: number;
    readonly workspaceExternalId: string;
    readonly providerRepoId: string;
  },
): Promise<void> {
  // Live as the member project limit counts it, and not archived.
  const copy = await client.cloudWorkspace.findFirst({
    where: {
      ownerOrganizationId: member.organizationId,
      account: { userId: member.userId },
      executionKind: 'REPOSITORY',
      // A combination's repositories are not member copies.
      repositorySourceKind: { not: 'COMPOSITION' },
      archivedAt: null,
      expiresAt: null,
      purgedAt: null,
      externalId: { not: member.workspaceExternalId },
      // A project's own repository; a canopy.json child is not a copy.
      repositories: {
        some: {
          host: 'github.com',
          providerRepoId: member.providerRepoId,
          ordinal: 0,
        },
      },
    },
    select: { externalId: true },
  });
  if (copy !== null) {
    throw new CloudRepositoryError('cloud-repository-org-copy-exists', {
      details: { workspaceId: copy.externalId },
    });
  }
}

/**
 * A guest tried to SELECT a model (CAN-3026).
 *
 * Distinct from `CloudInvalidModelError`: the model may be perfectly valid, the
 * principal just may not choose it. Routes map this to the same unauthorized
 * response their existing guest gates return, so the route 401 becomes the fast
 * path while this service throw is the authority.
 */
export {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from './model-library-error';

/**
 * Require a concrete model id to be selectable in this user's Cloud catalog.
 *
 * The policy check runs even when the id is absent from the picker so an org
 * refusal keeps its coded 403. With no enforcing policy, hidden, inactive,
 * internal, and unknown ids still fail as unavailable instead of reaching
 * Core through a crafted request.
 *
 * Answers the model id the assertion actually authorized — the explicit id,
 * or the cloud agent's default resolved during the policy assertion when none
 * was named. Session-creating callers must pin that id into the session start
 * so Core executes exactly the model that passed here (see
 * `assertCoreModelAllowedForUser`).
 */
async function assertModelLibrarySelection(
  userId: number,
  ownerIsGuest: boolean,
  modelId: string | null | undefined,
  access: ModelLibraryAccess,
  workOwner: VerifiedWorkOwner,
): Promise<void> {
  if (access === 'unlocked') return;
  if (modelId != null) {
    const definitions = await loadCoreModelDefinitionSnapshot();
    const model = definitions.find(
      (definition) =>
        definition.id === modelId && definition.isActive !== false,
    );
    if (model && isGuestAllowedCoreDefinition(model)) return;
    // The work owner's gateway model skips the lock: its provider bills them.
    if (
      !ownerIsGuest &&
      (await assertCloudGatewayModelAllowed(userId, workOwner, modelId))
    )
      return;
  }
  throw ownerIsGuest
    ? new CloudGuestModelSelectionError()
    : new CloudModelLockedError();
}

async function cloudAccess(
  userId: number,
  isGuest: boolean,
  ownerOrganization?: { id: number; externalId: string } | null,
  evaluate?: () => Promise<boolean>,
): Promise<ModelLibraryAccess> {
  await assertCloudWorkOwner(userId, ownerOrganization ?? null);
  return createModelLibraryAccessResolver(
    { id: userId, isGuest },
    evaluate,
  )(verifiedWorkOwnerForWorkspace(ownerOrganization));
}

export async function prepareChatModelLibraryForTurn(
  chat: OwnedChat,
): Promise<OwnedChat> {
  const access = chat.resolveModelLibraryAccess
    ? await chat.resolveModelLibraryAccess()
    : await cloudAccess(
        chat.userId,
        chat.ownerIsGuest,
        chat.workspaceOwnerOrganization,
      );
  if (access !== 'unlocked' && chat.modelSelectionMode === 'auto') {
    // Existing Auto chats narrow silently before a new turn is admitted.
    await prisma.cloudChat.updateMany({
      where: { externalId: chat.chatId, modelSelectionMode: 'AUTO' },
      data: { modelSelectionMode: 'MANUAL' },
    });
    return { ...chat, modelSelectionMode: undefined };
  }
  return chat;
}

export async function assertCloudModelSelectableForUser(
  userId: number,
  modelDefinitionId: string | undefined,
  owner: VerifiedWorkOwner | undefined,
  workOwner: VerifiedWorkOwner | undefined,
): Promise<string | undefined> {
  if (modelDefinitionId === undefined) {
    return assertCoreModelAllowedForUser(userId, undefined, owner, workOwner);
  }
  const policy = await getModelPolicyForUser(userId);
  const catalog = await loadCloudModelCatalogForUser(userId, {
    modelDefinitionId,
    policy,
    owner,
    workOwner,
    // Catalog membership is independent of library eligibility, checked by the
    // owning operation. This validation-only projection needs no billing read.
    modelLibrary: 'unlocked',
  });
  const selectable = isCloudCatalogModel(catalog, modelDefinitionId);
  if (!selectable) {
    await assertCoreModelAllowedForUser(
      userId,
      modelDefinitionId,
      owner,
      workOwner,
      policy,
    );
    throw new CloudInvalidModelError();
  }
  await assertCoreModelAllowedForUser(
    userId,
    modelDefinitionId,
    owner,
    workOwner,
    policy,
  );
  return modelDefinitionId;
}

/**
 * The model a new chat asks for: the named one, else the project's default
 * when the owner's catalog lists it unlocked, else `undefined` (Auto or the
 * persona default). Saved defaults can outlive catalog, policy or library
 * eligibility, so only a currently selectable default is inherited.
 *
 * `createChat` and the worktree first-chat admission both call this, so a
 * first chat is admitted on exactly the model it will run (CAN-5811).
 * `modelLibrary` defaults to the owner's own access.
 */
export async function requestedChatModelDefinitionId(
  userId: number,
  workspace: {
    readonly defaultModelDefinitionId?: string | null;
    readonly ownerOrganization: { id: number; externalId: string } | null;
  },
  input: {
    readonly modelDefinitionId?: string | undefined;
    readonly modelSelectionMode?: string | undefined;
  },
  policyOwner: VerifiedWorkOwner | undefined,
  modelLibrary?: ModelLibraryAccess,
): Promise<string | undefined> {
  if (input.modelDefinitionId !== undefined) return input.modelDefinitionId;
  const defaultModel = workspace.defaultModelDefinitionId;
  if (input.modelSelectionMode === 'auto' || !defaultModel) return undefined;
  const catalog = await loadCloudModelCatalogForUser(userId, {
    owner: policyOwner,
    workOwner: verifiedWorkOwnerForWorkspace(workspace.ownerOrganization),
    modelLibrary:
      modelLibrary ??
      (await cloudAccess(userId, false, workspace.ownerOrganization)),
  });
  return catalog.models.find(
    (model) =>
      model.id === defaultModel && model.libraryEligibility !== 'locked',
  )?.id;
}

/**
 * A gateway or own-key row keeps answering to its `byog/` or `byok/` id after
 * its Core definition exists, so a client holding an older catalog can still
 * pick it.
 */
function isCloudCatalogModel(
  catalog: CloudModelCatalogResponse,
  modelDefinitionId: string,
): boolean {
  return catalog.models.some(
    (candidate) =>
      candidate.id === modelDefinitionId ||
      ((candidate.funding === 'org-gateway' ||
        candidate.funding === 'provider-key') &&
        candidate.gatewayId === modelDefinitionId),
  );
}

/**
 * The catalog-membership half of `assertCloudModelSelectableForUser`, alone.
 *
 * Exists for the claim re-entry path, whose org-policy half the calling route
 * already proved in this same request: eligibility is a property of the
 * catalog NOW, not of the catalog the winning first attempt saw, so a stored
 * model that has since been removed, hidden, deactivated, or made internal
 * must still fail the retry rather than reach Core. No policy re-assert here —
 * that is the duplicated work the skip is for — so an ineligible id fails as
 * unavailable, exactly as the full check would after its own policy pass.
 */
async function assertCloudModelStillInCatalog(
  userId: number,
  modelDefinitionId: string | undefined,
  owner: VerifiedWorkOwner | undefined,
  workOwner: VerifiedWorkOwner | undefined,
): Promise<void> {
  if (modelDefinitionId === undefined) return;
  const catalog = await loadCloudModelCatalogForUser(userId, {
    owner,
    workOwner,
    modelLibrary: 'unlocked',
  });
  const selectable = isCloudCatalogModel(catalog, modelDefinitionId);
  if (!selectable) throw new CloudInvalidModelError();
}

/** The chat whose agent started a chat, and the started chat's spawn depth. */
export interface CloudChatAgentLineage {
  readonly spawnedByChatExternalId: string;
  readonly depth: number;
}

export interface CloudChatSummary {
  /** Public chat id (the chat row's externalId). */
  readonly externalId: string;
  readonly title: string | null;
  /** null = this chat owns the task; set = it is a TAB of that task chat. */
  readonly taskChatExternalId: string | null;
  /**
   * The worktree a repository project's chat runs in (REG-3022): the
   * worktree's externalId, which the client stores as
   * `cloudWorktreeExternalId`. Absent for a Cowork chat, keeping its summary
   * byte-identical, and from older servers; read absent and null alike.
   */
  readonly worktreeId?: string | null;
  readonly modelDefinitionId: string | null;
  /** Absent is manual for rolling compatibility. */
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel: string | null;
  /** Sticky native Fast-mode choice; optional only for rolling client skew. */
  readonly fastMode?: boolean;
  readonly coreAgentSessionId: string;
  /**
   * The conversation protocol of `coreAgentSessionId`, from the chat row
   * (CAN-6744): what the web asked Core for when it started the session.
   * This server always sends it; absent (an older server) is unknown, so the
   * client discovers it.
   */
  readonly protocolVersion?: 1 | 2;
  readonly createdAtMs: number;
  /** Identity of the best-effort opening-turn attempt during chat creation. */
  readonly openingClientRequestId?: string;
  /**
   * Capability bundle state for the chat's session (REG-2782). Absent when the
   * chat was created without capability selections, so pre-existing chats keep
   * their exact summary shape.
   */
  readonly capabilityBundles?: CapabilityBundleSessionState;
  /**
   * The chat's effective selection (REG-3015): its workspace's current
   * defaults plus the chat's own overrides, which is what its next turn runs.
   * Seeds the composer picker. Absent when the chat selects nothing and has
   * no bundle.
   */
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  /**
   * The part of `capabilitySelections` inherited from the workspace defaults
   * rather than chosen in this chat. Present only when the workspace has
   * defaults, so the picker can mark inherited entries.
   */
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  /**
   * The stamp of the defaults `capabilitySelections` was worked out from
   * ({@link pluginDefaultsRevision}), which the picker names on its save
   * (CAN-9977). Present only when the selection was built from the current
   * defaults, never from a bundle.
   */
  readonly capabilityDefaultsRevision?: string;
  /** The (pending, else active) bundle's producer warnings. */
  readonly capabilityWarnings?: string[];
  /**
   * The (pending, else active) bundle's records of selected capabilities it
   * could not fully carry (REG-3042). Clients render these, never the
   * warnings. Absent when it recorded none.
   */
  readonly capabilityUnavailable?: CapabilityUnavailable[];
  /** Recipient-side sharing metadata for the synthetic shared-chat group. */
  readonly sharedFrom?: {
    readonly containerId: string;
    readonly owner: { readonly name: string; readonly image?: string };
    readonly workspace?: { readonly id: string; readonly name: string };
    /**
     * The chat's task (its root chat), as the web core's shared-with-me list
     * names it: with `workspace`, the scope its web core reads take (CAN-6924).
     */
    readonly task?: string;
    /** Recipient grant capabilities used before the first snapshot arrives. */
    readonly capabilities?: readonly SharedContainerCapability[];
  };
}

/**
 * What `createChat` answers: the settled chat plus the producer warnings of
 * its ACTIVE capability bundle. `capabilityWarnings` is present exactly when
 * the chat has a bundle — on the fresh create from the just-resolved bundle,
 * and on idempotent retries from the STORED bundle the winning claim
 * persisted — so a client that lost the first response still learns which of
 * its selections degraded. Absent (never `[]`) for a bundle-less chat, keeping
 * that response shape byte-identical to before bundles existed.
 */
export interface CreateChatResult {
  readonly chat: CloudChatSummary;
  readonly capabilityWarnings?: string[];
}

export interface CloudWorkspaceSummary {
  readonly defaultModelDefinitionId?: string | null;
  /** Owner-scoped library eligibility; personal entitlements are not universal. */
  readonly modelLibrary?: ModelLibraryAccess;
  /** Chats placement eligibility; context and desktop-owner precedence still apply. */
  readonly chatsHome?: true;
  readonly itemGroups?: SidebarItemGroup[];
  readonly itemGroupsRevision?: number;
  readonly itemGroupingAvailable?: boolean;
  readonly retainedChatCount: number;
  readonly deletionRetentionDays: number;
  /** The aggregate revision `core.workspace.*` checks (CAN-4158). */
  readonly revision?: number;
  readonly externalId: string;
  readonly name: string;
  /** Free-form blurb (REG-2847). Null = unset. */
  readonly description: string | null;
  /** Sidebar accent as `#RRGGBB` (REG-2847). Null = brand default. */
  readonly color: string | null;
  /** Core context-account sandbox shared by every chat in the workspace. */
  readonly coreSandboxId: string | null;
  readonly createdAtMs: number;
  /**
   * Owning organization's external id (CAN-3458); null = Personal. The server
   * always sets it. Optional only so client-synthesized rows (shared-with-me
   * projects) can omit it, which reads as Personal.
   */
  readonly ownerOrganizationId?: string | null;
  /**
   * How the project executes (REG-3021). The server sets it on every row,
   * whatever the Cloud Git state, and a REPOSITORY project is never projected
   * as Cowork. Optional only for client-synthesized rows and older servers,
   * which read as Cowork.
   */
  readonly executionKind?: CloudWorkspaceExecutionKind;
  /**
   * A REPOSITORY project's repository and setup state; null for Cowork, and
   * null for a repository row whose stored state is unreadable (the browser
   * reader then fails closed). Optional like `executionKind`.
   */
  readonly repository?: CloudWorkspaceRepositorySummaryDto | null;
  /**
   * A REPOSITORY project's non-archived worktrees (REG-3022), oldest first.
   * Absent for Cowork, which keeps its summary byte-identical, for a row the
   * caller did not load them for, and from older servers.
   */
  readonly worktrees?: readonly CloudWorktreeSummaryDto[];
  readonly chats: readonly CloudChatSummary[];
  /** Synthetic recipient-only project; never persisted as a cloud workspace. */
  readonly sharedFrom?: {
    readonly ownerUserId: string;
    readonly cloudWorkspaceId?: string;
  };
}

/**
 * The full settings payload for one workspace (REG-2847). Deliberately NOT on
 * `CloudWorkspaceSummary`: the default instructions can run to 16 KiB and the
 * selections snapshot is unbounded in shape, so they are served by the
 * settings endpoint rather than multiplied across every listing.
 */
export interface CloudWorkspaceSettings {
  readonly defaultModelDefinitionId: string | null;
  /** Same placement hint as the listing; renaming never changes eligibility. */
  readonly chatsHome?: true;
  readonly deletionRetentionDays: number;
  readonly externalId: string;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly defaultAgentInstructions: string | null;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  /**
   * Advances on every real change to `defaultPluginSelections` (REG-3015). A
   * writer that edits the defaults from a read sends it back as
   * `expectedDefaultPluginSelectionsRevision` so a concurrent change is
   * refused instead of overwritten.
   */
  /**
   * Stored defaults this read couldn't parse, served as null above: they may
   * hold choices, so a guarded add (CAN-8460) leaves the project alone.
   */
  readonly defaultPluginSelectionsUnreadable?: true;
  readonly defaultPluginSelectionsRevision: number;
  readonly starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null;
  readonly startPage?: ProjectStartPage | null;
  readonly seededFromBlueprintExternalId?: string | null;
  readonly sharedTemplateExternalId?: string | null;
  readonly sharedTemplateContentHash?: string | null;
  /** Host mode (REG-2859): whether `hostPorts` is declared on the sandbox. */
  readonly hostModeEnabled: boolean;
  /** Stored even while host mode is off; the toggle gates the sync only. */
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts: readonly string[];
  readonly createdAtMs: number;
  /** How the project executes (REG-3021); always set, flag on or off. */
  readonly executionKind: CloudWorkspaceExecutionKind;
  /**
   * The stored repository of a REPOSITORY project, readable without a live
   * GitHub connection. Null for Cowork, and for a repository project whose
   * stored state fails the browser contract (never a partial DTO).
   */
  readonly repository: CloudWorkspaceRepositoryDto | null;
}

/**
 * A partial settings update. A key that is ABSENT is left alone; a key present
 * as `null` clears the column. `name` cannot be cleared — a workspace always
 * has one, and the two host columns are non-nullable — the parser turns an
 * explicit `hostPorts: null` into the empty list before it reaches here.
 */
export interface CloudWorkspaceSettingsPatch {
  readonly defaultModelDefinitionId?: string | null;
  readonly deletionRetentionDays?: number;
  readonly name?: string;
  readonly description?: string | null;
  readonly color?: string | null;
  readonly defaultAgentInstructions?: string | null;
  readonly defaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null;
  readonly startPage?: ProjectStartPage | null;
  readonly hostModeEnabled?: boolean;
  readonly hostPorts?: readonly number[];
  readonly egressAllowedHosts?: readonly string[];
}

/** The settings a combined destination's compatibility key covers. */
/**
 * The settings a save at `expectedRevision` is guarded on, so each one moves
 * the revision: the listing's name and colour, and the sandbox's egress hosts
 * and host settings, whose stale overwrite would widen or narrow what the
 * sandbox reaches and exposes (CAN-7053).
 */
const REVISIONED_SETTINGS = [
  'name',
  'color',
  'egressAllowedHosts',
  'hostModeEnabled',
  'hostPorts',
] as const satisfies readonly (keyof CloudWorkspaceSettingsPatch)[];

const COMBINE_COMPATIBILITY_SETTINGS = [
  'defaultAgentInstructions',
  'defaultPluginSelections',
  'defaultModelDefinitionId',
  'egressAllowedHosts',
  'hostModeEnabled',
  'hostPorts',
] as const satisfies readonly (keyof CloudWorkspaceSettingsPatch)[];

/**
 * What `updateWorkspaceSettings` answers: the settings as they now stand, plus
 * best-effort warnings in the `CreateChatResult.capabilityWarnings` mold —
 * present exactly when a non-fatal side effect (the Core sandbox ports sync)
 * failed after the save itself succeeded. Absent (never `[]`) otherwise, so
 * the response shape is byte-identical to before host mode existed.
 */
export interface UpdateWorkspaceSettingsResult {
  readonly settings: CloudWorkspaceSettings;
  readonly warnings?: string[];
}

/** Preconditions on a settings write; each refuses the whole write. */
export interface UpdateWorkspaceSettingsOptions {
  /**
   * Refuse a `defaultPluginSelections` write unless the stored revision still
   * equals this one (REG-3015). Omitted, the write replaces whatever is stored.
   */
  readonly expectedDefaultPluginSelectionsRevision?: number;
  /**
   * Refuse the write unless the project's aggregate `revision` still equals
   * this one (CAN-4158), with `CloudLifecycleConflictError`. Not combinable
   * with a `defaultPluginSelections` write, which has its own revision.
   */
  readonly expectedRevision?: number;
}

/** One live forwarded URL on the workspace sandbox (REG-2860). */
export interface CloudWorkspaceSandboxRoute {
  readonly port: number;
  readonly url: string;
}

/**
 * What the host-mode routes read answers (REG-2860). `routes` is non-empty
 * only while a sandbox session is live; the empty list covers host mode off,
 * no sandbox bound yet, a stopped sandbox, and a Core that could not be asked
 * (the last with `warnings`, same convention as
 * `UpdateWorkspaceSettingsResult`).
 */
export interface CloudWorkspaceSandboxRoutes {
  readonly hostModeEnabled: boolean;
  /**
   * Core's sandbox lifecycle status, or null when nothing was read: host mode
   * off, no sandbox bound, or Core unreachable.
   */
  readonly sandboxStatus: string | null;
  /** Core's declared ports, falling back to the workspace copy for compatibility. */
  readonly declaredPorts: readonly number[];
  readonly routes: readonly CloudWorkspaceSandboxRoute[];
  /** Current sandbox session deadline in epoch ms, when Core reports one. */
  readonly expiresAtMs: number | null;
  readonly warnings?: string[];
  /**
   * A REPOSITORY project's sandboxes, one entry per READY worktree (REG-3022):
   * a repository project owns no shared sandbox, so the fields above stay
   * empty for it. Absent for Cowork, whose payload is unchanged.
   */
  readonly worktrees?: readonly CloudWorktreeSandboxRoutes[];
}

/**
 * One READY worktree's sandbox on the Host tab. The same degradation rules as
 * the project read, per entry: a worktree whose sandbox Core could not be
 * asked about answers empty with its own `warnings` and never fails the rest.
 */
export interface CloudWorktreeSandboxRoutes {
  /** The worktree's externalId. */
  readonly worktreeId: string;
  readonly label: string | null;
  readonly state: CloudWorktreeState;
  readonly sandboxStatus: string | null;
  readonly declaredPorts: readonly number[];
  readonly routes: readonly CloudWorkspaceSandboxRoute[];
  readonly expiresAtMs: number | null;
  readonly warnings?: string[];
}

/**
 * The workspace-level inputs a chat create needs before it can build the
 * deferred bundle resolver (REG-2847): the instruction block every new chat's
 * bundle carries, and the selections a create that omits `pluginSelections`
 * entirely inherits.
 */
export interface CloudWorkspaceCapabilityDefaults {
  readonly defaultAgentInstructions: string | null;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  /**
   * Internal id of the workspace's owner organization (CAN-3458); null =
   * Personal. The capability lane every bundle for this workspace resolves in.
   */
  readonly ownerOrganizationId: number | null;
  readonly ownerUserId?: number | null;
  /**
   * The same owner organization as an `(id, externalId)` pair (CAN-3462), so
   * an Auto create can verify the caller's membership. Null = Personal.
   */
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /** Revision of `defaultPluginSelections` a new chat records as applied. */
  readonly defaultPluginSelectionsRevision: number;
  /**
   * The owner organization's defaults as a chat inherits them (CAN-6237):
   * read only when the caller asks for them (`withOrganizationDefaults`),
   * since `defaultPluginSelections` stays the workspace's own and is what
   * workspace-level reads and writes use. Absent = not read; null = none.
   */
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
}

export interface OwnedChat {
  readonly workspaceId: string;
  /**
   * The chat's task: its root chat's ID, or its own for a root chat.
   * Optional for fixture compatibility; `getOwnedChat` always projects it.
   */
  readonly taskId?: string;
  /** The project (Cowork) sandbox; never a repository chat's sandbox. */
  readonly workspaceCoreSandboxId: string | null;
  /**
   * How the owning project executes (REG-3021). Optional for fixture
   * compatibility; `getOwnedChat` always projects it, and absent reads as
   * Cowork.
   */
  readonly workspaceExecutionKind?: CloudWorkspaceExecutionKind;
  /**
   * The worktree a repository chat runs in (REG-3022), whatever its state:
   * an archived or recovering worktree still serves the chat's transcript and
   * history, and only execution is refused (`assertCloudExecutionTarget`).
   * Null for a Cowork chat; absent (fixtures) reads as null.
   */
  readonly worktree?: OwnedChatWorktree | null;
  /** The Core sandbox the chat's session was started on; null for Cowork. */
  readonly boundCoreSandboxId?: string | null;
  /**
   * The sandbox the chat's session files and terminal address (D11), resolved
   * only for an executable current binding: null while the worktree cannot
   * execute, or while the chat's session is bound to a sandbox the worktree
   * no longer uses. A Cowork chat keeps `harness` on its project sandbox.
   * `getOwnedChat` always projects it.
   */
  readonly sandboxBinding?: OwnedChatSandboxBinding | null;
  readonly chatId: string;
  readonly title?: string | null;
  /** Explicit rename/clear revision captured before accepting the turn. */
  readonly titleGeneration?: number;
  readonly coreAgentSessionId: string;
  readonly protocolVersion?: number;
  /** Source Core session when this visible chat was continued in place. */
  readonly continuedFromCoreSessionId?: string | null;
  /** Core event cursor captured when the current turn was accepted. */
  readonly streamAfter?: string | null;
  /** Last model selected for this Core session. Null means the agent default. */
  readonly modelDefinitionId?: string | null;
  /** Absent is manual for rolling compatibility. */
  readonly modelSelectionMode?: 'auto';
  /** Sticky Core thinking override; null means use the model default. */
  readonly thinkingLevel?: string | null;
  /** Whether Core should use the selected model's fast gateway variant. */
  readonly fastMode?: boolean;
  /** Core context-account externalId owning the session. */
  readonly accountId: string;
  /** Canopy user the chat's spend is billed to (the ledger owner). */
  readonly userId: number;
  /** Owner identity used for model routing, feature flags, and funding policy. */
  readonly ownerRoutingUser?: BrowserFeatureFlagUser & { readonly id: number };
  /**
   * Whether the OWNING account's user is a guest (CAN-3026).
   *
   * Projected onto the chat rather than threaded per-route as a boolean: both
   * ownership accessors already refuse a chat whose `account.userId` is not the
   * caller, so owner-guest is caller-guest, and every path that starts from an
   * owned chat is covered by construction — including the service-internal ones
   * (fork, continue, reconciliation) that never see a `Request`.
   */
  readonly ownerIsGuest: boolean;
  readonly resolveModelLibraryAccess?: () => Promise<ModelLibraryAccess>;
  /**
   * The OWNING WORKSPACE's default agent instructions as of this read
   * (REG-2847). Read here so a capability hot-swap rebuilds the chat's bundle
   * with the instructions the workspace carries NOW: dropping them would make
   * a plugin change silently strip the preamble the chat was created with.
   *
   * Optional in the same sense as `streamAfter` and `modelDefinitionId` above:
   * absent and `null` both mean "this chat's workspace contributes no
   * instructions", which is the pre-REG-2847 behavior. `getOwnedChat` always
   * projects it.
   */
  readonly workspaceDefaultAgentInstructions?: string | null;
  /**
   * Internal id of the OWNING WORKSPACE's organization (CAN-3458); null =
   * Personal. Scopes the chat's capability lane and which organization it may
   * be shared into. Optional for fixture compatibility; `getOwnedChat` always
   * projects it, and absent reads as Personal.
   */
  readonly workspaceOwnerOrganizationId?: number | null;
  /**
   * The OWNING WORKSPACE's organization as an `(id, externalId)` pair
   * (CAN-3462); null = Personal. Auto routing verifies the chat owner is still
   * a member before routing or funding a turn. Optional for fixture
   * compatibility; `getOwnedChat` always projects it, and absent reads as
   * Personal.
   */
  readonly workspaceOwnerOrganization?: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /**
   * The defaults the chat inherits as of this read (REG-3015): the owner
   * organization's defaults first, then the workspace's own (CAN-6237), and
   * the workspace defaults' revision. Optional like the instructions above:
   * absent reads as no defaults at revision 0. `getOwnedChat` always
   * projects both. Never write this back as the workspace's defaults: use
   * `workspaceOwnDefaultPluginSelections`.
   */
  readonly workspaceDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceDefaultPluginSelectionsRevision?: number;
  /**
   * The workspace's own stored defaults, without the organization layer
   * (CAN-6237): what a prune of the workspace defaults changes. Absent
   * (fixtures) reads as `workspaceDefaultPluginSelections`.
   */
  readonly workspaceOwnDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  /**
   * The project's stored "All projects" fills (CAN-7661), unparsed, read with
   * its defaults: which of them a scheduled run leaves out (CAN-10104).
   * Absent (fixtures) reads as none.
   */
  readonly workspaceMcpScopeFills?: unknown;
  /**
   * The owner organization's defaults as of this read (CAN-6237); null for a
   * Personal workspace and an organization without defaults. Absent reads as
   * null.
   */
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
  /**
   * The organization defaults revision the chat's bundle was last built
   * against; null = built with no organization layer. Absent reads as null.
   */
  readonly appliedOrganizationDefaultsRevision?: number | null;
  /**
   * The chat's own changes relative to those defaults. Null (or absent) is a
   * chat that predates overrides, normalized from its bundle when next built.
   */
  readonly pluginSelectionOverrides?: PluginSelectionOverrides | null;
  /** Defaults revision the chat's bundle was last built against. */
  readonly appliedDefaultsRevision?: number;
  /** Bundle handed to the session at start (or promoted since). Null = none. */
  readonly syncedCapabilityBundleDigest?: string | null;
  readonly activeCapabilityBundleDigest: string | null;
  /**
   * Hot-swapped bundle staged for the NEXT turn (REG-2782). `postTurn` hands
   * it to Core with the message and promotes it to active.
   */
  readonly pendingCapabilityBundleDigest: string | null;
  /** Retry-only digest hidden from legacy senders during rolling deploys. */
  readonly retryCapabilityBundleDigest?: string | null;
  /**
   * True only for a legacy retry-pending row written by an earlier rollout.
   * Optional keeps pre-marker callers fail-safe as an ordinary staged swap;
   * persisted reads always provide the value.
   */
  readonly pendingCapabilityBundleRetry?: boolean;
  /** A previous Core handoff has no authoritative acceptance outcome yet. */
  readonly capabilityDeliveryAcceptanceUnknown?: boolean;
  /**
   * Exact durable handoff evidence used to replay and settle an accepted send.
   * `clientRequestId` is what makes it exact: a lease in the acceptance-unknown
   * state belongs to ONE request, and reusing its digest for any other one
   * would replay a bundle that request never carried.
   */
  readonly capabilityDeliveryEvidence?: {
    readonly leaseId: string;
    readonly clientRequestId: string;
    readonly deliveredDigest: string;
  };
  /**
   * Version of the capability-state fields above at this read (REG-2782). Every
   * capability-state write is a `transitionChatCapabilityState` guarded on
   * this version, so the snapshot is exact for as long as the version holds —
   * a version miss, not a fuzzy re-read, is what tells a writer the state
   * moved under it.
   */
  readonly capabilityBundleStateVersion: number;
  /**
   * The key of the brand the chat's capability bundles are built against
   * (REG-3042), whoever sends its turn. Null until it is set at create or by
   * the owner's own turn or save (`adoptChatCatalogBrand`). Optional for
   * fixture compatibility; `getOwnedChat` always projects it.
   */
  readonly catalogBrand?: string | null;
}

interface ProvisionedAccount {
  /** Internal `CloudAccount` row id — the anchor for the account's workspaces. */
  readonly id: number;
  readonly externalId: string;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly coreSandboxTemplateId: string;
}

export const DEFAULT_CHAT_TITLE = 'New chat';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Stable namespace for source-bound branch-fork ids. Changing it would make a
// retry after a deploy claim a second row and a second Core session.
const BRANCH_FORK_ID_NAMESPACE = '8e636206-75db-5a2c-bd8c-783e499ec8e4';
const FIRST_WORKSPACE_ID_NAMESPACE = 'c1a2f6de-3b1e-5f7a-9c44-2b7d0e8a51f3';

export const VISIBLE_WORKSPACE_ORDER = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
  { id: 'asc' },
] as const;

// externalId columns are @db.Uuid, so a non-UUID id makes Prisma raise P2023
// instead of returning null — a 500 where the route contract promises 404.
// Every caller-supplied externalId is screened here before it reaches a filter.
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function branchForkExternalId(
  sourceChatExternalId: string,
  sourceCoreSessionId: string,
  clientClaimId: string,
): string {
  const namespace = Buffer.from(
    BRANCH_FORK_ID_NAMESPACE.replaceAll('-', ''),
    'hex',
  );
  const digest = createHash('sha1')
    .update(namespace)
    .update(
      `${sourceChatExternalId}:${sourceCoreSessionId}:${clientClaimId}`,
      'utf8',
    )
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Deterministic external id for the background first-workspace provision.
 *
 * Derived from the ACCOUNT rather than minted per caller, which is what turns
 * the unique index on `externalId` into the arbiter of two racing provisions.
 * A caller-supplied claim cannot do that: two browser tabs opened before the
 * first POST commits each mint their own uuid, so a list-then-create would let
 * both through — the same shape `provisionBillingProfile` documents, where
 * adopt-before-create alone is not enough because concurrent callers can both
 * read empty before either writes.
 *
 * The row is also a durable marker. It survives the archive, so a user who
 * deliberately archives this workspace and comes back is not handed a fresh one
 * (and a freshly minted sandbox) they explicitly asked not to have.
 */
function firstWorkspaceExternalId(accountId: number): string {
  const namespace = Buffer.from(
    FIRST_WORKSPACE_ID_NAMESPACE.replaceAll('-', ''),
    'hex',
  );
  const digest = createHash('sha1')
    .update(namespace)
    .update(`account:${accountId}:first-workspace`, 'utf8')
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function toChatSummary(chat: {
  externalId: string;
  title: string | null;
  taskChatExternalId: string | null;
  modelDefinitionId: string | null;
  modelSelectionMode?: 'MANUAL' | 'AUTO';
  thinkingLevel: string | null;
  fastMode: boolean | null;
  coreAgentSessionId: string;
  protocolVersion: number;
  createdAt: Date;
  activeCapabilityBundleDigest?: string | null;
  pendingCapabilityBundleDigest?: string | null;
  /** The chat's worktree (REG-3022); absent or null for a Cowork chat. */
  worktree?: { readonly externalId: string } | null;
}): CloudChatSummary {
  const capabilityBundles = capabilityBundleSessionStateForDigests({
    activeDigest: chat.activeCapabilityBundleDigest ?? null,
    pendingDigest: chat.pendingCapabilityBundleDigest ?? null,
  });
  return {
    externalId: chat.externalId,
    title: chat.title,
    taskChatExternalId: chat.taskChatExternalId,
    // Present only for a worktree chat: a Cowork summary is unchanged.
    ...(chat.worktree == null ? {} : { worktreeId: chat.worktree.externalId }),
    modelDefinitionId: chat.modelDefinitionId,
    ...(chat.modelSelectionMode === 'AUTO'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    thinkingLevel: chat.thinkingLevel,
    ...(chat.fastMode === null ? {} : { fastMode: chat.fastMode }),
    coreAgentSessionId: chat.coreAgentSessionId,
    protocolVersion: chat.protocolVersion === 2 ? 2 : 1,
    createdAtMs: chat.createdAt.getTime(),
    // Spread-in rather than always-on: a chat without a bundle keeps a summary
    // with no `capabilityBundles` key at all (backward-compatible shape).
    ...(capabilityBundles !== undefined ? { capabilityBundles } : {}),
  };
}

/**
 * Attach `capabilitySelections`/`capabilityWarnings` — recovered from the
 * (pending, else active) bundle payload's provenance — to every summary that
 * carries a bundle ref. One batch read covers all digests, and it projects the
 * two payload keys details need rather than materializing whole bundles (see
 * `getCapabilityBundleDetailsByDigests`); a missing or corrupt bundle row
 * degrades that chat to refs-only rather than failing the projection.
 */
async function withCapabilityDetails(
  summaries: readonly CloudChatSummary[],
  catalogBrands: readonly (string | null)[],
  selectionSources?: readonly (ChatSelectionSource | undefined)[],
): Promise<CloudChatSummary[]> {
  const digestOf = (summary: CloudChatSummary): string | undefined =>
    summary.capabilityBundles?.pendingBundle?.digest ??
    summary.capabilityBundles?.activeBundle?.digest;
  const digests = summaries.flatMap((summary) => {
    const digest = digestOf(summary);
    return digest === undefined ? [] : [digest];
  });
  const detailsByDigest =
    digests.length === 0
      ? new Map<string, CloudChatCapabilityDetails>()
      : await getCapabilityBundleDetailsByDigests(digests);
  return summaries.map((summary, index) => {
    const digest = digestOf(summary);
    const bundleDetails =
      digest === undefined ? undefined : detailsByDigest.get(digest);
    // A gone record shows as gone only for the brand that built it (REG-3042).
    const details =
      bundleDetails === undefined
        ? undefined
        : capabilityDetailsForChat(bundleDetails, catalogBrands[index] ?? null);
    const source = selectionSources?.[index];
    const withWarnings: CloudChatSummary =
      details === undefined
        ? summary
        : {
            ...summary,
            capabilitySelections: details.selections,
            capabilityWarnings: details.warnings,
            ...(details.unavailable === undefined
              ? {}
              : { capabilityUnavailable: details.unavailable }),
          };
    if (source === undefined) return withWarnings;
    // Every answer read with the defaults carries their stamp, whatever it
    // shows of the selection, so a picker opened on it names them on its save
    // (CAN-9977).
    const stamped: CloudChatSummary =
      source.defaultsRevision === undefined
        ? withWarnings
        : {
            ...withWarnings,
            capabilityDefaultsRevision: source.defaultsRevision,
          };
    // A digest whose details could not be read leaves the chat's own
    // selection unknown for a pre-override chat, so it stays refs-only.
    if (digest !== undefined && details === undefined && !source.overrides) {
      return stamped;
    }
    const overrides =
      source.overrides ??
      legacyChatPluginSelectionOverrides(
        details?.selections,
        source.ownDefaults === undefined ? source.defaults : source.ownDefaults,
        source.organizationDefaults,
      );
    const effective = effectivePluginSelections(source.defaults, overrides);
    const hasDefaults = !isEmptyPluginSelection(source.defaults);
    if (
      digest === undefined &&
      !hasDefaults &&
      isEmptyPluginSelection(effective)
    ) {
      return stamped;
    }
    return {
      ...stamped,
      capabilitySelections: effective,
      ...(hasDefaults
        ? {
            inheritedCapabilitySelections: inheritedPluginSelections(
              source.defaults,
              overrides,
            ),
          }
        : {}),
    };
  });
}

/**
 * What a chat's effective selection derives from (REG-3015): its workspace's
 * current defaults and the chat's own overrides.
 */
interface ChatSelectionSource {
  readonly defaults: RemoteControlChatTabPluginSelections | null;
  readonly overrides: PluginSelectionOverrides | null;
  /**
   * The workspace's own defaults and the organization layer `defaults`
   * composes (CAN-6237), for a pre-override chat's overrides. Absent: none.
   */
  readonly ownDefaults?: RemoteControlChatTabPluginSelections | null;
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
  /** The stamp of `defaults` ({@link pluginDefaultsRevision}). */
  readonly defaultsRevision?: string;
}

/** What `chat`'s selection derives from, as the listing reads it. */
function selectionSourceOf(chat: OwnedChat): ChatSelectionSource {
  return {
    defaults: chat.workspaceDefaultPluginSelections ?? null,
    ownDefaults: workspaceOwnDefaultsOf(chat),
    organizationDefaults: chat.organizationDefaults ?? null,
    overrides: chat.pluginSelectionOverrides ?? null,
    defaultsRevision: pluginDefaultsRevision(
      chat.workspaceDefaultPluginSelectionsRevision ?? 0,
      chat.organizationDefaults,
    ),
  };
}

/**
 * {@link withCapabilityDetails} for one chat answer a client files, with the
 * selection the chat's current defaults give and their stamp, as the listing
 * has them (CAN-9977). A chat that can no longer be read keeps refs only.
 */
async function withCapabilityDetail(
  userId: number,
  summary: CloudChatSummary,
  catalogBrand: string | null,
): Promise<CloudChatSummary> {
  const owned = await getOwnedChat(userId, summary.externalId);
  const [enriched] = await withCapabilityDetails(
    [summary],
    [owned?.catalogBrand ?? catalogBrand],
    [owned === null ? undefined : selectionSourceOf(owned)],
  );
  return enriched;
}

/**
 * Presentation hint only, never an authorization grant or proof of creation
 * history. The caller supplies an account established by its authenticated
 * ownership query; the row's account alone does not establish eligibility.
 */
function workspaceChatsHome(
  workspace: {
    readonly accountId: number;
    readonly externalId: string;
    readonly executionKind: CloudWorkspaceExecutionKind;
  },
  ownedAccountId: number | null,
): Pick<CloudWorkspaceSummary, 'chatsHome'> {
  return ownedAccountId !== null &&
    workspace.accountId === ownedAccountId &&
    workspace.executionKind === 'COWORK' &&
    workspace.externalId === firstWorkspaceExternalId(workspace.accountId)
    ? { chatsHome: true }
    : {};
}

function toWorkspaceSummary(
  workspace: {
    accountId: number;
    /** Absent from rows a caller selected without it. */
    revision?: number;
    defaultModelDefinitionId?: string | null;
    itemGroups?: unknown;
    itemGroupsRevision?: number;
    deletionRetentionDays?: number;
    _count?: { chats: number };
    externalId: string;
    name: string;
    description: string | null;
    color: string | null;
    coreSandboxId: string | null;
    createdAt: Date;
    ownerOrganization: { externalId: string } | null;
    executionKind: CloudWorkspaceExecutionKind;
    repositoryProvisioningState: RepositoryProvisioningState | null;
    /** The repository rows the caller's query loaded; absent = none loaded. */
    repositories?: readonly CloudWorkspaceRepositorySummaryRow[];
    /** Names a multi-repo project's children (REG-3023) when loaded. */
    repositoryManifestSnapshot?: unknown;
    /** A combined project (Add repository) projects rootless; absent = MANIFEST. */
    repositorySourceKind?: CloudWorkspaceRepositorySourceKind;
    temporary?: boolean;
    /**
     * The non-archived worktree rows the caller's query loaded (REG-3022);
     * absent = none loaded. Read only for a REPOSITORY project.
     */
    worktrees?: readonly WorktreeRow[];
  },
  chats: readonly CloudChatSummary[],
  ownedAccountId: number | null,
): CloudWorkspaceSummary {
  return {
    ...workspaceChatsHome(workspace, ownedAccountId),
    ...(workspace.defaultModelDefinitionId == null
      ? {}
      : { defaultModelDefinitionId: workspace.defaultModelDefinitionId }),
    deletionRetentionDays: workspace.deletionRetentionDays ?? 7,
    retainedChatCount: workspace._count?.chats ?? 0,
    ...(workspace.revision === undefined
      ? {}
      : { revision: workspace.revision }),
    externalId: workspace.externalId,
    name: workspace.name,
    description: workspace.description,
    color: workspace.color,
    coreSandboxId: workspace.coreSandboxId,
    createdAtMs: workspace.createdAt.getTime(),
    ownerOrganizationId: workspace.ownerOrganization?.externalId ?? null,
    executionKind: workspace.executionKind,
    repository: toCloudWorkspaceRepositorySummary(
      workspace,
      workspace.repositories,
    ),
    // Cowork never carries the key, loaded rows or not.
    ...(workspace.executionKind === 'REPOSITORY' &&
    workspace.worktrees !== undefined
      ? {
          worktrees: workspace.worktrees.map((row) =>
            toCloudWorktreeSummaryDto(row, workspace.externalId),
          ),
        }
      : {}),
    chats,
    ...(workspace.itemGroupsRevision === undefined
      ? {}
      : {
          ...projectCloudItemGroupMetadata(
            workspace.itemGroups,
            chats
              .filter((chat) => chat.taskChatExternalId === null)
              .map((chat) => chat.externalId),
          ),
          itemGroupsRevision: workspace.itemGroupsRevision,
        }),
  };
}

/** Projection of the owner organization's wire id for workspace summaries. */
const WORKSPACE_OWNER_ORGANIZATION_SELECT = {
  select: { id: true, externalId: true },
} as const;

/** A `CloudAccount` row mid-saga: the local claim, with or without Core's ids. */
interface CloudAccountClaim {
  readonly id: number;
  readonly externalId: string;
  readonly userId: number;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly coreSandboxTemplateId: string;
  readonly createdAt: Date;
  readonly claimResumedAt: Date | null;
}

/** The account fields the sandbox template's adopt-or-create reads. */
interface SandboxTemplateOwner {
  /** Internal `CloudAccount` row id — what the persist is guarded on. */
  readonly id: number;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly coreSandboxTemplateId: string;
}

/** Name of the one billing profile a cloud account ever owns. */
const CLOUD_BILLING_PROFILE_NAME = 'canopy-cloud';

/** Name of the one sandbox template a cloud account ever owns. */
const CLOUD_SANDBOX_TEMPLATE_NAME = 'canopy-cloud';

/**
 * How long an unsettled account claim is presumed to belong to a run that is
 * still working, before it is treated as abandoned and resumed.
 *
 * The constraint is one-sided: too long only delays a user whose first attempt
 * died, while too SHORT lets a second request resume a claim whose owner is
 * still mid-`createBillingProfile` and buy a duplicate Core tenancy. Sixty
 * seconds is well past the two Core calls (the NEW-mode profile creates a
 * Vercel project, the slow one) and well inside a user's patience for a retry.
 */
const ACCOUNT_CLAIM_STALE_MS = 60_000;

/** Structural P2002 detection (matches the repo's other race-recovery paths). */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/**
 * THE settled predicate for an account: both Core ids present.
 *
 * A claim is INSERTed with both blank and the second one is written exactly
 * once, by the settle — so "usable" and "fully provisioned" are the same
 * question, asked here and nowhere else.
 */
function isSettledAccount(row: {
  coreContextAccountId: string;
  coreBillingProfileId: string;
}): boolean {
  return row.coreContextAccountId !== '' && row.coreBillingProfileId !== '';
}

function toProvisionedAccount(row: {
  id: number;
  externalId: string;
  coreContextAccountId: string;
  coreBillingProfileId: string;
  coreSandboxTemplateId: string;
}): ProvisionedAccount {
  return {
    id: row.id,
    externalId: row.externalId,
    coreContextAccountId: row.coreContextAccountId,
    coreBillingProfileId: row.coreBillingProfileId,
    coreSandboxTemplateId: row.coreSandboxTemplateId,
  };
}

/**
 * Lazily provision the user's Core tenancy (context account + NEW-mode billing
 * profile) — the account-level twin of the `provisionChat` saga, in the same
 * claim-first order and for the same reason:
 *
 *   1. claim   — INSERT the local row FIRST, both Core ids blank. The `userId`
 *                unique index IS the claim, so concurrent first use has exactly
 *                one winner and the loser provisions nothing.
 *   2. context — create the Core context account; persist it immediately.
 *   3. billing — adopt-or-create the profile; persisting it is also the SETTLE,
 *                because both-ids-present is what makes an account usable.
 *   4. sandbox — adopt-or-create the account's sandbox template, BEST EFFORT
 *                and deliberately after the settle (see `provisionAccountClaim`).
 *
 * Resuming an abandoned claim takes a LEASE first (`resumeAccountClaim`), so
 * steps 2–3 are never run concurrently for the same claim.
 *
 * No `provisioningState` enum here, unlike `cloud_chats`. That enum exists so
 * the reconciler can tell a row it may ADOPT from one it must RETIRE, over rows
 * that are one-shot per create. An account claim is a singleton per user that is
 * never retired — the next request re-enters and finishes it — so a FAILED state
 * would have no reader, and PENDING would say nothing that blank ids do not.
 */
export async function ensureAccount(
  userId: number,
): Promise<ProvisionedAccount> {
  const existing = await prisma.cloudAccount.findUnique({ where: { userId } });
  if (existing) return resumeAccountClaim(existing);

  const claimed = await prisma.cloudAccount
    .create({
      // Blank ids ARE the unsettled state; every reader goes through
      // `isSettledAccount`, so nothing can mistake this row for a usable one.
      data: {
        userId,
        coreContextAccountId: '',
        coreBillingProfileId: '',
        coreSandboxTemplateId: '',
      },
    })
    .catch((error: unknown): null => {
      if (isUniqueConstraintError(error)) return null;
      throw error;
    });
  if (claimed) return provisionAccountClaim(claimed);

  // Lost the INSERT race. The winner owns finishing its claim; proceeding on it
  // is exactly how one user ends up with two Core tenancies, so an unsettled
  // winner is a retry, not a fallback path.
  const winner = await prisma.cloudAccount.findUnique({ where: { userId } });
  if (winner && isSettledAccount(winner)) return toProvisionedAccount(winner);
  throw new CloudAccountProvisioningError();
}

/**
 * Continue an existing claim: hand back a settled one, resume an abandoned one
 * under a LEASE, and refuse one that another request is still working on.
 *
 * The staleness check alone admitted every concurrent resumer, and the only
 * winner election is the settle `updateMany` — which runs after Core has
 * already been called. That is safe for a both-blank claim (the context-account
 * CAS loser throws before reaching billing) but NOT for one that already
 * carries a context account: those resumers all skip step 2, all find no
 * profile, and each buys one. So the lease is taken BEFORE any Core call, with
 * the same conditional-update CAS the rest of the file uses; losers get the
 * ordinary retryable error.
 *
 * The stamp is also the staleness clock, so taking the lease restarts the
 * window — a resumer that dies is retried a window later, exactly as before,
 * and one that is merely slow is not raced by the next request.
 */
async function resumeAccountClaim(
  claim: CloudAccountClaim,
): Promise<ProvisionedAccount> {
  if (isSettledAccount(claim)) return toProvisionedAccount(claim);
  const leaseBasis = claim.claimResumedAt ?? claim.createdAt;
  if (Date.now() - leaseBasis.getTime() < ACCOUNT_CLAIM_STALE_MS) {
    throw new CloudAccountProvisioningError();
  }
  const leased = await prisma.cloudAccount.updateMany({
    where: { id: claim.id, claimResumedAt: claim.claimResumedAt },
    data: { claimResumedAt: new Date() },
  });
  if (leased.count !== 1) throw new CloudAccountProvisioningError();
  return provisionAccountClaim(claim);
}

/** Steps 2–4: fill in whichever Core ids the claim is still missing. */
async function provisionAccountClaim(
  claim: CloudAccountClaim,
): Promise<ProvisionedAccount> {
  const coreContextAccountId =
    claim.coreContextAccountId || (await provisionContextAccount(claim));
  const coreBillingProfileId =
    claim.coreBillingProfileId ||
    (await provisionBillingProfile(claim, coreContextAccountId));

  // Step 4, and BEST EFFORT on purpose. The template is deliberately not part of
  // `isSettledAccount`: every account settled before it existed carries a blank
  // one, and making that read as unprovisioned would send them all back through
  // the resume path. So the guarantee lives in `ensureWorkspaceSandbox`, which
  // backfills it lazily for old and new accounts alike, and this call is only an
  // optimisation — it saves workspace creation (or lazy chat recovery) one
  // Core round trip.
  // Letting it throw would fail an account that is, by the settle above, usable.
  const coreSandboxTemplateId = await ensureSandboxTemplateId({
    id: claim.id,
    coreContextAccountId,
    coreBillingProfileId,
    coreSandboxTemplateId: claim.coreSandboxTemplateId,
  }).catch((error: unknown): string => {
    logger.warn('cloud sandbox template not provisioned with the account', {
      userId: claim.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return '';
  });

  return {
    id: claim.id,
    externalId: claim.externalId,
    coreContextAccountId,
    coreBillingProfileId,
    coreSandboxTemplateId,
  };
}

/**
 * The account's ONE sandbox template — the recipe every workspace sandbox is
 * cut from — adopted or created, then persisted onto the account row.
 *
 * Adopt-before-create for the same reason the billing profile uses it: Core
 * accepts no idempotency key on `POST /sandbox-templates`, and the name is
 * fixed and account-scoped, so a template already carrying that name IS this
 * account's template. Without the lookup a retry after an ambiguous create hits
 * Core's `@@unique([contextAccountId, name])` and 409s forever.
 *
 * Adopt-before-create is not enough on its own: two workspace-sandbox
 * claimants on a template-less account can both list empty before either
 * creates, and unlike `POST /sandboxes` this endpoint is NOT name-idempotent —
 * Core answers the loser's create with a 409 instead of the standing row.
 * `createSandboxTemplate` below closes that by adopting the winner on the 409.
 *
 * The persist is guarded exactly like the account's other two ids, so a
 * concurrent runner collapses onto whichever landed first rather than
 * clobbering it. Losing that race is harmless here — both runners resolved the
 * same NAME, so they resolved the same template.
 */
async function ensureSandboxTemplateId(
  account: SandboxTemplateOwner,
  options?: { signal?: AbortSignal },
): Promise<string> {
  if (account.coreSandboxTemplateId) return account.coreSandboxTemplateId;

  const existing = await findSandboxTemplateId(
    account.coreContextAccountId,
    options,
  );
  let coreSandboxTemplateId: string;
  if (existing !== null) {
    await convergeAdoptedSandboxTemplate(account, existing, options);
    coreSandboxTemplateId = existing;
  } else {
    coreSandboxTemplateId = await createSandboxTemplate(account, options);
  }

  const persisted = await prisma.cloudAccount.updateMany({
    where: { id: account.id, coreSandboxTemplateId: '' },
    data: { coreSandboxTemplateId },
  });
  if (persisted.count > 0) return coreSandboxTemplateId;

  const winner = await prisma.cloudAccount.findUnique({
    where: { id: account.id },
  });
  return winner?.coreSandboxTemplateId || coreSandboxTemplateId;
}

/** Apply the full desired template body before an adopted id is cached. */
async function convergeAdoptedSandboxTemplate(
  account: SandboxTemplateOwner,
  templateId: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const facade = getCoreFacade();
  const input = {
    name: CLOUD_SANDBOX_TEMPLATE_NAME,
    contextAccountBillingProfileId: account.coreBillingProfileId,
  };
  if (options === undefined) {
    await facade.updateSandboxTemplate(
      account.coreContextAccountId,
      templateId,
      input,
    );
  } else {
    await facade.updateSandboxTemplate(
      account.coreContextAccountId,
      templateId,
      input,
      options,
    );
  }
}

/** This account's `canopy-cloud` template as Core holds it right now, if any. */
async function findSandboxTemplateId(
  coreContextAccountId: string,
  options?: { signal?: AbortSignal },
): Promise<string | null> {
  const facade = getCoreFacade();
  const templates =
    options === undefined
      ? await facade.listSandboxTemplates(coreContextAccountId)
      : await facade.listSandboxTemplates(coreContextAccountId, options);
  return (
    templates.find((template) => template.name === CLOUD_SANDBOX_TEMPLATE_NAME)
      ?.externalId ?? null
  );
}

/**
 * Create the account's template, adopting the winner when one already exists.
 *
 * Template create is NOT name-idempotent — unlike `POST /sandboxes`, where the
 * name IS the idempotency key, a second create for the same
 * `(contextAccountId, name)` pair is answered 409 rather than with the standing
 * row. So a 409 means someone else won the create between our list and it, and
 * re-listing to adopt their template is the recovery. Without it the losing
 * workspace-sandbox claimant FAILs against a template that demonstrably
 * exists, and — because `ensureWorkspaceSandbox` stamps `sandboxMintedAt`
 * before calling here — its workspace claim strands until the stale window
 * expires, costing the user a retry and the account a slot against the
 * fresh-sandbox bound.
 *
 * A 409 that re-lists to nothing is some other conflict, not this race, and is
 * rethrown with the failure Core actually reported.
 */
async function createSandboxTemplate(
  account: SandboxTemplateOwner,
  options?: { signal?: AbortSignal },
): Promise<string> {
  try {
    const facade = getCoreFacade();
    const input = {
      name: CLOUD_SANDBOX_TEMPLATE_NAME,
      contextAccountBillingProfileId: account.coreBillingProfileId,
    };
    const created =
      options === undefined
        ? await facade.createSandboxTemplate(
            account.coreContextAccountId,
            input,
          )
        : await facade.createSandboxTemplate(
            account.coreContextAccountId,
            input,
            options,
          );
    return created.externalId;
  } catch (error) {
    if (!(error instanceof CoreApiError) || error.status !== 409) throw error;
    const winner = await findSandboxTemplateId(
      account.coreContextAccountId,
      options,
    );
    if (winner === null) throw error;
    await convergeAdoptedSandboxTemplate(account, winner, options);
    return winner;
  }
}

/**
 * Step 2: mint the Core context account and persist it onto the claim.
 *
 * The write is conditional on the id still being blank, because Core accepts no
 * idempotency key on `POST /context-accounts` (it does on agent-sessions, which
 * is why the chat saga can key off its row's externalId). Two runs resuming the
 * same abandoned claim can therefore each mint one; first writer wins, and the
 * loser stops rather than provisioning a billing profile behind an account the
 * claim will never point at. The resume lease makes that a cross-window event
 * only (a resumer whose lease expired mid-flight), not a same-instant one, but
 * the guard stays: the lease bounds the race, it does not remove it. The orphan is inert — nothing is ever attached to
 * it, so it cannot bill — and is named in the log with the stable
 * `canopy-cloud-user-<id>` name it also carries in Core, so it can be found and
 * deleted by hand.
 */
async function provisionContextAccount(
  claim: CloudAccountClaim,
): Promise<string> {
  const created = await getCoreFacade().createContextAccount({
    name: `canopy-cloud-user-${claim.userId}`,
  });
  const persisted = await prisma.cloudAccount.updateMany({
    where: { id: claim.id, coreContextAccountId: '' },
    data: { coreContextAccountId: created.externalId },
  });
  if (persisted.count > 0) return created.externalId;

  logger.warn('core context account orphaned by a concurrent claim resume', {
    userId: claim.userId,
    orphanedCoreContextAccountId: created.externalId,
  });
  throw new CloudAccountProvisioningError();
}

/**
 * Step 3: attach the account's billing profile, then settle.
 *
 * Adopt-before-create is this endpoint's stand-in for an idempotency key, which
 * Core does not accept here either: the context account belongs to this claim
 * alone and the profile name is fixed, so a profile already carrying that name
 * IS this claim's profile. Without the lookup, a retry after an ambiguous
 * create buys a SECOND billing binding for the same user — the duplicate the
 * whole saga exists to prevent. Adopt-before-create is not enough on its own,
 * because concurrent resumers can both list empty before either creates; the
 * resume lease in `resumeAccountClaim` is what keeps them from being concurrent
 * in the first place. The profile's status is deliberately not
 * consulted: a disabled binding is a broken account either way, and minting a
 * second one behind the same claim is strictly worse than surfacing the first.
 */
async function provisionBillingProfile(
  claim: CloudAccountClaim,
  coreContextAccountId: string,
): Promise<string> {
  const facade = getCoreFacade();
  const existing = (
    await facade.listBillingProfiles(coreContextAccountId)
  ).find((profile) => profile.name === CLOUD_BILLING_PROFILE_NAME);
  const coreBillingProfileId =
    existing?.externalId ??
    (
      await facade.createBillingProfile(coreContextAccountId, {
        name: CLOUD_BILLING_PROFILE_NAME,
      })
    ).externalId;

  // The settle. Guarded like every other write in this file so a concurrent
  // resume collapses instead of clobbering: whoever lands first owns the
  // account, and a profile that lost the write is reported rather than silently
  // paid for.
  const settled = await prisma.cloudAccount.updateMany({
    where: { id: claim.id, coreBillingProfileId: '' },
    data: { coreBillingProfileId },
  });
  if (settled.count > 0) return coreBillingProfileId;

  const winner = await prisma.cloudAccount.findUnique({
    where: { id: claim.id },
  });
  if (!winner || !isSettledAccount(winner)) {
    throw new CloudAccountProvisioningError();
  }
  if (winner.coreBillingProfileId !== coreBillingProfileId) {
    logger.warn('core billing profile orphaned by a concurrent claim resume', {
      userId: claim.userId,
      coreContextAccountId,
      orphanedCoreBillingProfileId: coreBillingProfileId,
      coreBillingProfileId: winner.coreBillingProfileId,
    });
  }
  return winner.coreBillingProfileId;
}

/**
 * Create a workspace and best-effort mint its deferred Core sandbox. A budget
 * or provisioning failure after the row insert leaves it unbound; the first
 * chat then retries through the same single mint path.
 */
interface CreateWorkspaceInput {
  name: string;
  externalId?: string;
  /**
   * Internal owner organization id (CAN-3458); null/absent = Personal. The
   * caller must have resolved it through
   * {@link resolveCloudWorkspaceOwnerOrganization}, which proves membership.
   */
  ownerOrganizationId?: number | null;
  installedFromTemplateShareId?: number;
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  settings?: CloudWorkspaceSettingsPatch;
  /**
   * False skips the billable sandbox mint at creation; the first chat binds
   * one instead. Callers that may not spend credits pass false.
   */
  eagerSandbox?: boolean;
}

export interface CreateWorkspaceDisposition {
  workspace: CloudWorkspaceSummary;
  inserted: boolean;
}

export async function createWorkspaceWithDisposition(
  userId: number,
  input: CreateWorkspaceInput,
): Promise<CreateWorkspaceDisposition> {
  const ownerOrganizationId = input.ownerOrganizationId ?? null;
  if (ownerOrganizationId !== null) {
    const membership = await prisma.organizationUser.findFirst({
      where: {
        userId,
        organizationId: ownerOrganizationId,
        organization: { deletedAt: null },
      },
      select: { organization: { select: { personalOwnerUserId: true } } },
    });
    if (!membership || membership.organization.personalOwnerUserId !== null)
      throw new CloudOwnerOrganizationNotFoundError();
  }
  const account = await ensureAccount(userId);
  const claimedExternalId =
    input.externalId && isUuid(input.externalId)
      ? input.externalId.toLowerCase()
      : undefined;
  const createRow = (externalId?: string) =>
    prisma.cloudWorkspace.create({
      data: {
        accountId: account.id,
        name: input.name,
        ownerOrganizationId: ownerOrganizationId,
        installedFromTemplateShareId: input.installedFromTemplateShareId,
        installedFromTemplateContentHash:
          input.installedFromTemplateContentHash,
        seededFromBlueprintExternalId: input.seededFromBlueprintExternalId,
        ...workspaceSettingsPatchData(input.settings ?? {}),
        ...(externalId === undefined ? {} : { externalId }),
      },
      include: { ownerOrganization: WORKSPACE_OWNER_ORGANIZATION_SELECT },
    });
  let created: Awaited<ReturnType<typeof createRow>>;
  try {
    created = await createRow(claimedExternalId);
  } catch (error) {
    if (input.installedFromTemplateShareId && isUniqueConstraintError(error)) {
      const installed = await prisma.cloudWorkspace.findFirst({
        where: {
          accountId: account.id,
          installedFromTemplateShareId: input.installedFromTemplateShareId,
          // Same rule as the external-id replay below: an install under a
          // different owner is a different request, not a retry (CAN-3458).
          ownerOrganizationId,
          // A Cowork request is never answered with a repository project
          // (REG-3021).
          executionKind: 'COWORK',
          archivedAt: null,
          purgedAt: null,
        },
        include: {
          account: true,
          ownerOrganization: WORKSPACE_OWNER_ORGANIZATION_SELECT,
        },
      });
      if (installed) {
        return {
          workspace: toWorkspaceSummary(installed, [], account.id),
          inserted: false,
        };
      }
    }
    if (!claimedExternalId || !isUniqueConstraintError(error)) throw error;
    const existing = await prisma.cloudWorkspace.findUnique({
      where: { externalId: claimedExternalId },
      include: {
        account: true,
        ownerOrganization: WORKSPACE_OWNER_ORGANIZATION_SELECT,
      },
    });
    if (
      existing &&
      existing.archivedAt === null &&
      existing.purgedAt == null &&
      existing.account.userId === userId &&
      (existing.seededFromBlueprintExternalId ?? undefined) ===
        input.seededFromBlueprintExternalId &&
      // A replay into a different owner is a different request, not a retry:
      // returning the stored row would silently file it under another context.
      (existing.ownerOrganizationId ?? null) === ownerOrganizationId &&
      // Nor is a repository project (REG-3021) the answer to a Cowork create:
      // it falls through to the same generic unique failure as a foreign id.
      existing.executionKind === 'COWORK'
    ) {
      return {
        workspace: toWorkspaceSummary(existing, [], account.id),
        inserted: false,
      };
    }
    // A UUID already owned elsewhere is not an idempotent replay. Preserve the
    // generic unique failure rather than revealing or returning that row.
    throw error;
  }
  const workspace: OwnedWorkspace = {
    id: created.id,
    externalId: created.externalId,
    coreSandboxId: created.coreSandboxId,
    workspaceFilesReconciledAt: created.workspaceFilesReconciledAt,
    sandboxMintedAt: created.sandboxMintedAt,
    hostModeEnabled: created.hostModeEnabled,
    hostPorts: created.hostPorts,
    egressAllowedHosts: created.egressAllowedHosts,
    accountId: account.id,
    accountExternalId: account.externalId,
    coreContextAccountId: account.coreContextAccountId,
    coreBillingProfileId: account.coreBillingProfileId,
    accountSandboxTemplateId: account.coreSandboxTemplateId,
    ownerOrganization: created.ownerOrganization,
    ...ownedWorkspaceExecution(created),
  };
  let mintedCoreSandboxId: string | null;
  try {
    mintedCoreSandboxId =
      input.eagerSandbox === false
        ? null
        : await tryMintWorkspaceSandboxAtCreation(userId, workspace);
  } catch (error) {
    if (error instanceof WorkOwnerRefusedError) {
      // Membership changed after the route resolved the owner. Roll back only
      // this fresh, still-unused row; never delete a workspace a concurrent
      // retry has already started using.
      await prisma.cloudWorkspace.deleteMany({
        where: {
          id: created.id,
          coreSandboxId: null,
          chats: { none: {} },
        },
      });
    }
    throw error;
  }
  return {
    workspace: toWorkspaceSummary(
      { ...created, coreSandboxId: mintedCoreSandboxId },
      [],
      account.id,
    ),
    inserted: true,
  };
}

export async function createWorkspace(
  userId: number,
  input: CreateWorkspaceInput,
): Promise<CloudWorkspaceSummary> {
  return (await createWorkspaceWithDisposition(userId, input)).workspace;
}

export async function listWorkspaces(
  userId: number,
  /** Only this project, through the same filter and projection (CAN-6924). */
  externalId?: string,
): Promise<readonly CloudWorkspaceSummary[]> {
  const listed = await prisma.cloudWorkspace.findMany({
    where: {
      ...(externalId === undefined ? {} : { externalId }),
      archivedAt: null,
      purgedAt: null,
      account: { userId },
      ...listedWorkspaceOwnerWhere(userId),
    },
    orderBy: [...VISIBLE_WORKSPACE_ORDER],
    include: {
      ownerOrganization: { select: { externalId: true } },
      // A repository project's summary, in this same listing query (REG-3021).
      repositories: CLOUD_WORKSPACE_REPOSITORY_SUMMARY_INCLUDE,
      // Its non-archived worktrees (REG-3022): empty for Cowork, whose
      // summary never carries them. Listing does not wait on a provisioning
      // worktree; its state rides in the summary.
      worktrees: {
        where: { archivedAt: null, purgedAt: null },
        include: WORKTREE_ROW_INCLUDE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      _count: {
        select: {
          chats: {
            where: {
              archivedAt: { not: null },
              purgedAt: null,
              taskChatExternalId: null,
              provisioningState: 'READY',
              delegationClaimedAt: null,
            },
          },
        },
      },
      chats: {
        // Unsettled rows are bookkeeping, never UI state: a PENDING row has no
        // Core session to talk to and a FAILED one never will. Delegated
        // children show only in their parent's tree (CAN-6298).
        where: {
          archivedAt: null,
          purgedAt: null,
          provisioningState: 'READY',
          delegationClaimedAt: null,
        },
        orderBy: { createdAt: 'asc' },
        select: {
          externalId: true,
          title: true,
          taskChatExternalId: true,
          modelDefinitionId: true,
          modelSelectionMode: true,
          thinkingLevel: true,
          fastMode: true,
          coreAgentSessionId: true,
          protocolVersion: true,
          createdAt: true,
          activeCapabilityBundleDigest: true,
          pendingCapabilityBundleDigest: true,
          pluginSelectionOverrides: true,
          catalogBrand: { select: { key: true } },
          // A repository chat's worktree (REG-3022); null for Cowork.
          cloudWorktree: { select: { externalId: true } },
        },
      },
    },
  });
  // Desktop parity: a temporary combination that holds no active worktree or
  // chat is hidden. Hiding is projection only; its archived work, chats and
  // cleanup obligations stay on the row, which is never purged for this.
  const workspaces = listed.filter(
    (workspace) =>
      !workspace.temporary ||
      workspace.worktrees.length > 0 ||
      workspace.chats.length > 0,
  );
  // Capability details are enriched across ALL workspaces in one batch read,
  // then re-sliced per workspace, so the listing stays at one extra query.
  const chatLists = workspaces.map((workspace) =>
    workspace.chats.map((chat) =>
      toChatSummary({ ...chat, worktree: chat.cloudWorktree }),
    ),
  );
  // A chat in an organization's workspace inherits the organization's
  // defaults too (CAN-6237): one layer read per organization with chats.
  const layers = new Map<number, Promise<OrganizationDefaultsLayer | null>>();
  const layerOf = (workspace: (typeof workspaces)[number]) => {
    const id = workspace.ownerOrganizationId ?? null;
    const externalId = workspace.ownerOrganization?.externalId ?? null;
    if (id === null || externalId === null || workspace.chats.length === 0)
      return Promise.resolve(null);
    const read =
      layers.get(id) ?? readOrganizationCapabilityLayer({ id, externalId });
    layers.set(id, read);
    return read;
  };
  const workspaceLayers = await Promise.all(workspaces.map(layerOf));
  const selectionSources = workspaces.flatMap((workspace, index) => {
    const layer = workspaceLayers[index] ?? null;
    const ownDefaults = storedPluginSelections(
      workspace.externalId,
      workspace.defaultPluginSelections ?? null,
    );
    const defaults = chatDefaultPluginSelections(ownDefaults, layer);
    return workspace.chats.map(
      (chat): ChatSelectionSource => ({
        defaults,
        ownDefaults,
        organizationDefaults: layer,
        defaultsRevision: pluginDefaultsRevision(
          workspace.defaultPluginSelectionsRevision,
          layer,
        ),
        overrides: withOnlyAllowedOrganizationOverrides(
          parsePluginSelectionOverrides(chat.pluginSelectionOverrides),
          layer,
        ),
      }),
    );
  });
  const enriched = await withCapabilityDetails(
    chatLists.flat(),
    workspaces.flatMap((workspace) =>
      workspace.chats.map((chat) => chat.catalogBrand?.key ?? null),
    ),
    selectionSources,
  );
  let cursor = 0;
  return workspaces.map((workspace, index) => {
    const take = chatLists[index].length;
    const chats = enriched.slice(cursor, cursor + take);
    cursor += take;
    return toWorkspaceSummary(
      workspace,
      chats,
      // The listing query restricts every row to account.userId === userId.
      workspace.accountId,
    );
  });
}

/**
 * The background first-workspace provision for a brand-new user.
 *
 * Separate from {@link createWorkspace} because its contract is different in
 * both directions: it is idempotent per ACCOUNT rather than per caller claim,
 * and it may legitimately create nothing at all.
 *
 * `null` means "this account has already had its first workspace, and no longer
 * has it" — the user archived it. Handing them a replacement (and a freshly
 * minted sandbox) would undo a deliberate action, so the caller is told to fall
 * back to the manual add-a-workspace affordance instead.
 *
 * `created: false` means an existing row was adopted, so the route can answer
 * `200` rather than claiming it created something.
 */
export async function provisionFirstWorkspace(
  userId: number,
  name: string,
  ownerOrganizationId: number | null = null,
): Promise<{
  readonly workspace: CloudWorkspaceSummary | null;
  readonly created: boolean;
}> {
  const account = await ensureAccount(userId);
  const claimedExternalId = firstWorkspaceExternalId(account.id);

  /** Full summary (chats included) for a row this account already owns. */
  const adopt = async (
    externalId: string,
  ): Promise<{
    readonly workspace: CloudWorkspaceSummary | null;
    readonly created: boolean;
  }> => {
    // The first workspace is a Cowork one: a repository project is never
    // handed back as the answer to this Cowork request (REG-3021).
    const owned = (await listWorkspaces(userId)).filter(
      (workspace) => workspace.executionKind !== 'REPOSITORY',
    );
    const match = owned.find(
      (workspace) => workspace.externalId === externalId,
    );
    return { workspace: match ?? owned[0] ?? null, created: false };
  };

  // The durable marker, and the cheapest possible read: presence alone answers
  // "has this account already been provisioned", and `archivedAt` answers
  // "does it still want the result".
  //
  // `accountId` is selected and checked because `externalId` is unique GLOBALLY
  // while `createWorkspace` accepts a caller-supplied one. A row bearing this
  // account's deterministic id but owned by somebody else is not this account's
  // marker, and reading it as one would answer "already provisioned" for a user
  // who never had a first workspace at all. It is treated as absent, and the
  // create below drops the deterministic claim so it cannot collide forever.
  //
  // This read is now only a fast path (adopt the marker row directly) plus the
  // squat check. The DURABLE "has this account had its turn" question is asked
  // of account ownership further down, precisely because this id is
  // caller-writable and therefore squattable.
  const prior = await prisma.cloudWorkspace.findUnique({
    where: { externalId: claimedExternalId },
    select: { archivedAt: true, accountId: true },
  });
  const ownedPrior = prior?.accountId === account.id ? prior : null;
  const foreignMarker = prior !== null && ownedPrior === null;
  if (ownedPrior?.archivedAt === null) return adopt(claimedExternalId);

  // Adopt-before-create, for a workspace this account gained under some other
  // id — a manual create that raced the hydration this call is gated on. Kept
  // narrow (no chat join, no capability enrichment) because it runs on a
  // brand-new user's first page load; the enriched read only happens on the
  // rare branch that actually adopts.
  //
  // Ordered BEFORE the ever-owned decline on purpose: an account holding an
  // archived first workspace AND a live manually-created one still has a
  // workspace to work in, and answering "declined" there would send the user to
  // an add-a-workspace prompt for something they already own.
  const other = await prisma.cloudWorkspace.findFirst({
    where: {
      archivedAt: null,
      purgedAt: null,
      accountId: account.id,
      executionKind: 'COWORK',
    },
    orderBy: [...VISIBLE_WORKSPACE_ORDER],
    select: { externalId: true },
  });
  if (other) return adopt(other.externalId);

  // Nothing live to adopt. The remaining question is whether this account has
  // EVER owned a workspace, because an account that had one and archived it
  // deliberately asked not to have one — re-creating it (and minting a fresh
  // sandbox) would undo that.
  //
  // Asked of the account rather than of the deterministic marker row. The
  // marker is a caller-writable `externalId`, so another account can create a
  // row under it first; scoping the read by `accountId` above stops that from
  // being MISREAD as this account's history, but it also means the marker is
  // absent for a squatted account and cannot answer this question for them.
  // Ownership can't be squatted, so it can. This is also strictly more correct
  // in the ordinary case: it covers an account whose only workspace was
  // created manually and then archived, which the marker never described.
  const everOwned = await prisma.cloudWorkspace.findFirst({
    where: { accountId: account.id },
    select: { id: true },
  });
  if (everOwned) return { workspace: null, created: false };

  try {
    return {
      workspace: await createWorkspace(userId, {
        name,
        ownerOrganizationId,
        // The deterministic claim is dropped when another account already
        // holds that id, because claiming it would collide on every retry
        // forever. All this account loses is the RACE arbiter — two of its own
        // tabs could then both create — which is the ordinary pre-existing
        // per-tab race, not a new one. Durability is unaffected: the
        // ever-owned check above answers that from account ownership, which no
        // other account can write.
        ...(foreignMarker ? {} : { externalId: claimedExternalId }),
      }),
      created: true,
    };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    // Lost the race. `createWorkspace`'s own replay branch already returns the
    // winner's row for a live workspace under the same owner and rethrows for
    // an archived one. It also rethrows for a live winner under a DIFFERENT
    // owner (CAN-3458): two first-run tabs in different contexts. That row is
    // still this account's first workspace, so it is adopted as-is rather than
    // declined.
    //
    // What remains is a winner that was archived or purged between our marker
    // read and this insert: the same "declined" answer as above. That reading
    // depends on the claim above: it is only ever `claimedExternalId` when
    // `foreignMarker` is false, i.e. no row held that id at read time. If a
    // future edit lets a foreign marker keep the claim, a collision here would
    // no longer mean "the winner archived it" and this branch would report a
    // permanent decline for a row we never owned.
    if (!foreignMarker) {
      const winner = await prisma.cloudWorkspace.findUnique({
        where: { externalId: claimedExternalId },
        select: { accountId: true, archivedAt: true, purgedAt: true },
      });
      if (
        winner?.accountId === account.id &&
        winner.archivedAt === null &&
        winner.purgedAt === null
      ) {
        return adopt(claimedExternalId);
      }
    }
    return { workspace: null, created: false };
  }
}

export interface OwnedWorkspace {
  readonly defaultModelDefinitionId?: string | null;
  readonly workspaceFilesReconciledAt: Date | null;
  readonly id: number;
  /** Also the DETERMINISTIC name of this workspace's Core sandbox. */
  readonly externalId: string;
  readonly coreSandboxId: string | null;
  /** Current-window reservation for minting or activating the sandbox. */
  readonly sandboxMintedAt: Date | null;
  /** Host mode (REG-2859), read so a lazy mint declares the ports. */
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts: readonly string[];
  /** Internal `CloudAccount` row id, for the template's guarded persist. */
  readonly accountId: number;
  readonly accountExternalId: string;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  /**
   * The ACCOUNT's sandbox template (`CloudAccount.coreSandboxTemplateId`),
   * the recipe every Cowork workspace sandbox is cut from. Blank until it is
   * lazily backfilled. Never a repository project's template.
   */
  readonly accountSandboxTemplateId: string;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /**
   * How the workspace executes (REG-3021). A REPOSITORY project's chats run
   * only in their worktree's sandbox (`assertCloudExecutionTarget`, REG-3022);
   * nothing of it ever falls back to a project sandbox or the account template.
   */
  readonly executionKind: CloudWorkspaceExecutionKind;
  /** A repository project's setup state; null for Cowork. */
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  /**
   * The WORKSPACE's own frozen repository template
   * (`CloudWorkspace.coreSandboxTemplateId`); null for Cowork and until setup
   * stores it. Distinct from `accountSandboxTemplateId`.
   */
  readonly repositorySandboxTemplateId: string | null;
  /** 0 until READY freezes revision 1. */
  readonly repositorySandboxTemplateRevision: number;
}

/** The execution fields of `OwnedWorkspace`, from a workspace row. */
function ownedWorkspaceExecution(row: {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
}): Pick<
  OwnedWorkspace,
  | 'executionKind'
  | 'repositoryProvisioningState'
  | 'repositorySandboxTemplateId'
  | 'repositorySandboxTemplateRevision'
> {
  return {
    executionKind: row.executionKind,
    repositoryProvisioningState: row.repositoryProvisioningState,
    repositorySandboxTemplateId: row.coreSandboxTemplateId,
    repositorySandboxTemplateRevision: row.sandboxTemplateRevision,
  };
}

type OwnedWorkspaceRow = Prisma.CloudWorkspaceGetPayload<{
  include: {
    account: true;
    ownerOrganization: { select: { id: true; externalId: true } };
    repositories: typeof CLOUD_WORKSPACE_REPOSITORY_DETAIL_INCLUDE;
  };
}>;
// Request identity is created by Next, never supplied in the JSON body. Keys
// include both principal and resource; no authorization result survives a request.
const ownedWorkspaceReads = new WeakMap<
  Request,
  Map<string, Promise<OwnedWorkspaceRow>>
>();

/**
 * The visible workspace row + its account, enforcing workspace → account →
 * user. The full row, so settings reads and the provisioning path share one
 * ownership gate instead of re-deriving the same 404 rules apart.
 */
async function getOwnedWorkspaceRow(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
): Promise<OwnedWorkspaceRow> {
  if (requestContext !== undefined) {
    let reads = ownedWorkspaceReads.get(requestContext);
    if (reads === undefined) {
      reads = new Map();
      ownedWorkspaceReads.set(requestContext, reads);
    }
    const key = `${userId}:${workspaceExternalId}`;
    let read = reads.get(key);
    if (read === undefined) {
      read = getOwnedWorkspaceRow(userId, workspaceExternalId);
      reads.set(key, read);
    }
    return read;
  }
  if (!isUuid(workspaceExternalId)) {
    throw new CloudNotFoundError('workspace not found');
  }
  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { externalId: workspaceExternalId },
    include: {
      account: true,
      ownerOrganization: WORKSPACE_OWNER_ORGANIZATION_SELECT,
      // The settings DTO's repository rides along in the same read (REG-3021).
      repositories: CLOUD_WORKSPACE_REPOSITORY_DETAIL_INCLUDE,
    },
  });
  if (
    !workspace ||
    workspace.archivedAt !== null ||
    workspace.purgedAt != null ||
    workspace.account.userId !== userId
  ) {
    throw new CloudNotFoundError('workspace not found');
  }
  return workspace;
}

/** Resolve a workspace by public id, enforcing workspace → account → user. */
export async function getOwnedWorkspace(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
): Promise<OwnedWorkspace> {
  const workspace = await getOwnedWorkspaceRow(
    userId,
    workspaceExternalId,
    requestContext,
  );
  return {
    id: workspace.id,
    externalId: workspace.externalId,
    coreSandboxId: workspace.coreSandboxId,
    workspaceFilesReconciledAt: workspace.workspaceFilesReconciledAt,
    defaultModelDefinitionId: workspace.defaultModelDefinitionId ?? null,
    sandboxMintedAt: workspace.sandboxMintedAt,
    hostModeEnabled: workspace.hostModeEnabled,
    hostPorts: workspace.hostPorts,
    egressAllowedHosts: workspace.egressAllowedHosts ?? [],
    accountId: workspace.account.id,
    accountExternalId: workspace.account.externalId,
    coreContextAccountId: workspace.account.coreContextAccountId,
    coreBillingProfileId: workspace.account.coreBillingProfileId,
    accountSandboxTemplateId: workspace.account.coreSandboxTemplateId,
    ownerOrganization: workspace.ownerOrganization,
    ...ownedWorkspaceExecution(workspace),
  };
}

// ---------------------------------------------------------------------------
// Repository projects (REG-3021): atomic persistence and the stored read.
//
// The repository creation service (`cloud-repositories.ts`) resolves the
// repository's identity and manifest snapshot, freezes the identity on its
// fenced creation attempt, and then hands over here. This is a sibling of
// `createWorkspaceWithDisposition` rather than another input to it, because
// none of that function's Cowork steps apply: no blueprint or template-share
// replay and no eager sandbox mint. A repository project has nothing to
// execute on until REG-3022. An organization owner (REG-3091) is re-checked
// inside the insert transaction.
// ---------------------------------------------------------------------------

/** What the creation service hands over once the identity is frozen. */
export interface RepositoryWorkspaceInsertInput {
  /** The parser-normalized request the attempt was claimed with. */
  readonly request: CloudRepositoryCreateRequest;
  /** The manifest snapshot read at the resolved default-branch head. */
  readonly snapshot: CloudManifestSnapshot;
  /** GitHub display metadata read with the identity. */
  readonly repository: CloudWorkspaceRepositoryMetadata;
  /** Each canopy.json child's, in the frozen identity's order (REG-3023). */
  readonly children?: readonly CloudWorkspaceRepositoryMetadata[];
}

export interface PersistedRepositoryWorkspace {
  readonly workspace: CloudWorkspaceSummary;
  readonly repository: CloudWorkspaceRepositoryDto;
  /** False when this attempt's own workspace already existed (a replay). */
  readonly inserted: boolean;
}

/** A repository project read for its owner. */
export interface OwnedRepositoryWorkspace {
  readonly workspace: CloudWorkspaceSummary;
  /** Null only when the stored state fails the browser contract. */
  readonly repository: CloudWorkspaceRepositoryDto | null;
}

/** The workspace columns a repository project's projection and replay read. */
const REPOSITORY_WORKSPACE_SELECT = {
  id: true,
  accountId: true,
  externalId: true,
  name: true,
  description: true,
  color: true,
  coreSandboxId: true,
  createdAt: true,
  deletionRetentionDays: true,
  itemGroups: true,
  itemGroupsRevision: true,
  ownerOrganizationId: true,
  ownerOrganization: { select: { externalId: true } },
  archivedAt: true,
  purgedAt: true,
  executionKind: true,
  repositoryProvisioningState: true,
  repositoryProvisioningErrorCode: true,
  coreSandboxTemplateId: true,
  sandboxTemplateRevision: true,
  manifestCommitSha: true,
  manifestHash: true,
  repositoryManifestSnapshot: true,
  account: { select: { userId: true } },
} as const satisfies Prisma.CloudWorkspaceSelect;

type RepositoryWorkspaceRow = Prisma.CloudWorkspaceGetPayload<{
  select: typeof REPOSITORY_WORKSPACE_SELECT;
}>;

/**
 * Same-owner changed input under a used key, another project's id, or a
 * linked workspace that is no longer this attempt's: one fixed refusal with
 * no details, so a foreign object is indistinguishable from the caller's own.
 */
function repositoryIdempotencyConflict(): CloudRepositoryError {
  return new CloudRepositoryError('cloud-repository-idempotency-conflict');
}

async function readRepositoryWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<{
  readonly row: RepositoryWorkspaceRow | null;
  readonly repositories: readonly CloudWorkspaceRepositoryDetailRow[];
}> {
  const row = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: REPOSITORY_WORKSPACE_SELECT,
  });
  const repositories = await tx.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspaceId },
    select: CLOUD_WORKSPACE_REPOSITORY_DETAIL_SELECT,
    orderBy: { ordinal: 'asc' },
  });
  return { row, repositories };
}

/** The summary and DTO of a stored repository project; fails closed. */
function projectRepositoryWorkspace(
  row: RepositoryWorkspaceRow,
  repositories: readonly CloudWorkspaceRepositoryDetailRow[],
): Omit<PersistedRepositoryWorkspace, 'inserted'> {
  const repository = toCloudWorkspaceRepositoryDto(row, repositories);
  if (repository === null) {
    throw new Error('Stored repository workspace fails its contract');
  }
  return {
    workspace: toWorkspaceSummary(
      { ...row, repositories },
      [],
      // Repository creation/replay can never be a Chats home.
      null,
    ),
    repository,
  };
}

/**
 * The internal id of the live, non-personal organization `organization`
 * names when `userId` is still its member; null otherwise (left, deleted, or
 * a personal organization). Every repository-project owner re-check reads
 * membership through this.
 */
export async function liveOrganizationMembershipId(
  client: Prisma.TransactionClient,
  userId: number,
  organization: { readonly externalId: string } | { readonly id: number },
): Promise<number | null> {
  const membership = await client.organizationUser.findFirst({
    where: {
      userId,
      organization: {
        ...organization,
        deletedAt: null,
        personalOwnerUserId: null,
      },
    },
    select: { organizationId: true },
  });
  return membership?.organizationId ?? null;
}

/**
 * The internal id of a repository request's owner organization, re-checked in
 * the insert transaction: the creator must still be a member of the live,
 * non-personal organization, under the member project limit and without
 * another active copy of the repository there. Lost membership is the typed
 * 403 (REG-3091). A per-member advisory lock serializes both checks with the
 * insert, so concurrent creates cannot both pass them.
 */
async function lockedRepositoryOwnerOrganization(
  tx: Prisma.TransactionClient,
  userId: number,
  organizationExternalId: string,
  workspaceExternalId: string,
  providerRepoId: string,
): Promise<number> {
  const organizationId = await liveOrganizationMembershipId(tx, userId, {
    externalId: organizationExternalId,
  });
  if (organizationId === null) {
    throw new CloudRepositoryError('cloud-repository-forbidden');
  }
  const lockKey = `cloud-repository-member-projects:${userId}:${organizationId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
  const member = {
    userId,
    organizationId,
    workspaceExternalId,
  };
  // The member's copy comes first: one at the limit is sent to it.
  await requireNoMemberRepositoryCopy(tx, { ...member, providerRepoId });
  await requireMemberRepositoryProjectCapacity(tx, member);
  return organizationId;
}

/**
 * The fresh insert: the REPOSITORY/PENDING workspace (Personal or owned by
 * the request's organization) with its manifest snapshot and digests, then
 * (A1) its repository rows (the root and any canopy.json children) from the
 * attempt's frozen identity and the attempt link. All inside the fence's
 * transaction, so a failure anywhere leaves none of them.
 */
async function insertRepositoryWorkspace(
  tx: Prisma.TransactionClient,
  state: CloudRepositoryFencedState,
  input: {
    readonly snapshot: CloudManifestSnapshot;
    readonly repository: CloudWorkspaceRepositoryMetadata;
    readonly children?: readonly CloudWorkspaceRepositoryMetadata[];
  },
): Promise<PersistedRepositoryWorkspace> {
  const { attempt } = state;
  const identity = attempt.resolvedIdentity;
  if (attempt.phase !== 'IDENTITY_RESOLVED' || identity === null) {
    throw new CloudRepositoryFenceAbort('invalid-transition');
  }
  const account = await tx.cloudAccount.findUnique({
    where: { userId: attempt.userId },
  });
  // The creation service provisions the account (it needs it for Core)
  // before it hands over; an unsettled one is the ordinary retryable state.
  if (account === null || !isSettledAccount(account)) {
    throw new CloudAccountProvisioningError();
  }
  // The attempt's key is also the project's public id. A row already holding
  // it (the caller's own Cowork project, or anyone else's) is not this
  // attempt's workspace, which is linked once it exists.
  const taken = await tx.cloudWorkspace.findUnique({
    where: { externalId: attempt.externalId },
    select: { id: true },
  });
  if (taken !== null) throw repositoryIdempotencyConflict();
  const ownerOrganizationId =
    attempt.request.ownerOrganizationId === null
      ? null
      : await lockedRepositoryOwnerOrganization(
          tx,
          attempt.userId,
          attempt.request.ownerOrganizationId,
          attempt.externalId,
          identity.providerRepoId,
        );
  const created = await tx.cloudWorkspace.create({
    data: {
      externalId: attempt.externalId,
      accountId: account.id,
      name: deriveRepositoryWorkspaceName(attempt.request, identity),
      ownerOrganizationId,
      executionKind: 'REPOSITORY',
      repositoryProvisioningState: 'PENDING',
      manifestCommitSha: input.snapshot.commitSha,
      manifestHash: input.snapshot.hash,
      repositoryManifestSnapshot: input.snapshot,
    },
    select: { id: true },
  });
  await linkCreationAttemptWorkspace(tx, state, {
    workspaceId: created.id,
    ownerOrganizationId,
    repository: input.repository,
    children: input.children,
  });
  const { row, repositories } = await readRepositoryWorkspace(tx, created.id);
  if (row === null) throw new Error('Inserted repository workspace vanished');
  return { ...projectRepositoryWorkspace(row, repositories), inserted: true };
}

/**
 * A retry of an attempt whose workspace exists: the stored rows answer it,
 * never the current branch or this call's snapshot. Re-checks what makes it
 * this attempt's project; anything else is the fixed conflict.
 */
async function replayRepositoryWorkspace(
  tx: Prisma.TransactionClient,
  state: CloudRepositoryFencedState,
  workspaceId: number,
): Promise<PersistedRepositoryWorkspace> {
  const { attempt } = state;
  const identity = attempt.resolvedIdentity;
  const { row, repositories } = await readRepositoryWorkspace(tx, workspaceId);
  const repository = repositories.find((candidate) => candidate.ordinal === 0);
  if (
    identity === null ||
    row === null ||
    row.account.userId !== attempt.userId ||
    row.externalId !== attempt.externalId ||
    row.archivedAt !== null ||
    row.purgedAt !== null ||
    row.executionKind !== 'REPOSITORY' ||
    (row.ownerOrganization?.externalId ?? null) !==
      attempt.request.ownerOrganizationId ||
    repository === undefined ||
    repository.host !== 'github.com' ||
    repository.providerRepoId !== identity.providerRepoId ||
    repositories.length !== 1 + (identity.children?.length ?? 0)
  ) {
    throw repositoryIdempotencyConflict();
  }
  return { ...projectRepositoryWorkspace(row, repositories), inserted: false };
}

/**
 * Persist a repository project under its creation attempt's fenced lease
 * (REG-3021): atomically insert the REPOSITORY/PENDING workspace,
 * its repository row and its immutable manifest snapshot, and link the
 * attempt; or, when this attempt's workspace already exists, answer it from
 * the stored identity and snapshot. Never mints a sandbox, starts a session
 * or calls Core.
 *
 * - `refused`: a fence refusal (`CloudRepositoryFenceRefusal`); nothing was
 *   written. `invalid-transition` also covers an attempt whose identity is
 *   not frozen yet.
 * - throws `CloudRepositoryError('cloud-repository-idempotency-conflict')`
 *   (no details) for changed input under the key, an id another project
 *   holds, or a linked workspace that is not this attempt's;
 *   `CloudRepositoryError('cloud-repository-forbidden')` when the creator is
 *   no longer a member of the owner organization;
 *   `CloudRepositoryError('cloud-repository-member-project-limit')` when the
 *   creator already holds the member project limit there;
 *   `CloudRepositoryError('cloud-repository-org-copy-exists')`, with the
 *   copy's `details.workspaceId`, when the creator already has an active
 *   copy of the repository there;
 *   `CloudAccountProvisioningError` while the account is unsettled; a
 *   `RangeError` for a snapshot that is not a valid stored snapshot.
 */
export async function persistRepositoryWorkspace(
  lease: CloudRepositoryCreationLease,
  input: RepositoryWorkspaceInsertInput,
  options: { readonly store?: CloudRepositoryStore } = {},
): Promise<CloudRepositoryFencedResult<PersistedRepositoryWorkspace>> {
  // Stored exactly as `settleCreationAttempt` will read it back.
  const snapshot = parseCloudManifestSnapshot(input.snapshot);
  if (snapshot === null) {
    throw new RangeError('snapshot must be a valid manifest snapshot');
  }
  const requestFingerprint = fingerprintCloudRepositoryRequest(input.request);
  const store = options.store ?? createCloudRepositoryStore();
  try {
    return await store.runFencedAttemptWrite(lease, async (tx, state) => {
      if (
        fingerprintCloudRepositoryRequest(state.attempt.request) !==
        requestFingerprint
      ) {
        throw repositoryIdempotencyConflict();
      }
      return state.attempt.cloudWorkspaceId === null
        ? insertRepositoryWorkspace(tx, state, {
            snapshot,
            repository: input.repository,
            children: input.children,
          })
        : replayRepositoryWorkspace(tx, state, state.attempt.cloudWorkspaceId);
    });
  } catch (error) {
    // Another create took this external id between the check and the insert.
    if (isUniqueConstraintError(error)) throw repositoryIdempotencyConflict();
    throw error;
  }
}

/**
 * A repository project as stored, for its owner: the listing summary and the
 * repository DTO, without a GitHub connection. Throws `CloudNotFoundError`
 * for a project the caller cannot see and for a Cowork project.
 */
export async function getOwnedRepositoryWorkspace(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
): Promise<OwnedRepositoryWorkspace> {
  const workspace = await getOwnedWorkspaceRow(
    userId,
    workspaceExternalId,
    requestContext,
  );
  if (workspace.executionKind !== 'REPOSITORY') {
    throw new CloudNotFoundError('workspace not found');
  }
  return {
    workspace: toWorkspaceSummary(workspace, [], workspace.account.id),
    repository: storedRepositoryDto(workspace, workspace.repositories),
  };
}

/**
 * How long an unfinished workspace sandbox claim is presumed to belong to a run
 * that is still working, before it is treated as abandoned and re-taken.
 *
 * Without a staleness window the CAS below would be a one-way door: workspace
 * creation or a first chat could stamp the claim and then die — Core
 * unreachable, the process killed, a 402 from the template's billing profile —
 * leaving the workspace with a claim nobody holds and no sandbox, so every
 * later chat would 503 forever. Sixty seconds, matching
 * `ACCOUNT_CLAIM_STALE_MS`, is well past the one or two Core calls the claim
 * covers and well inside a user's patience.
 *
 * Re-taking a stale claim cannot double-mint, because `createSandbox` is
 * idempotent on the workspace's externalId (see the facade): the re-taker's
 * create resolves to the very sandbox the dead run left standing, if it left
 * one at all.
 */
const WORKSPACE_SANDBOX_CLAIM_STALE_MS = 60_000;
const WORKSPACE_SANDBOX_JOIN_POLL_MS = 250;

async function joinWorkspaceSandbox(
  workspace: OwnedWorkspace,
  userId: number,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = performance.now() + CORE_SANDBOX_PROVISION_TIMEOUT_MS;
  const maxWaits = Math.ceil(
    CORE_SANDBOX_PROVISION_TIMEOUT_MS / WORKSPACE_SANDBOX_JOIN_POLL_MS,
  );
  for (let waits = 0; ; waits += 1) {
    signal?.throwIfAborted();
    const current = await prisma.cloudWorkspace.findUnique({
      where: { id: workspace.id },
      select: {
        accountId: true,
        externalId: true,
        archivedAt: true,
        purgedAt: true,
        coreSandboxId: true,
        account: { select: { userId: true } },
      },
    });
    signal?.throwIfAborted();
    if (
      !current ||
      current.accountId !== workspace.accountId ||
      current.account.userId !== userId ||
      current.externalId !== workspace.externalId ||
      current.archivedAt !== null ||
      current.purgedAt != null
    ) {
      throw new CloudNotFoundError('workspace not found');
    }
    if (current.coreSandboxId) return current.coreSandboxId;
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0 || waits >= maxWaits) {
      throw new CloudWorkspaceProvisioningError();
    }
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(
        finish,
        Math.min(WORKSPACE_SANDBOX_JOIN_POLL_MS, remainingMs),
      );
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
}

/**
 * THE workspace's sandbox: preferably bound during workspace creation, lazily
 * recovered by the first chat when needed, and attached by every chat after.
 * This remains the only function that stamps the claim or calls Core to mint.
 * Returns the id to attach the caller's session to.
 *
 * The bound case is a plain read inside this mint function. It consumes no new
 * capacity, so `assertFreshSandboxBudget` bypasses it unconditionally.
 *
 * The unbound case is a compare-and-set on the workspace row, and the CAS is
 * what makes "exactly one sandbox per workspace" true rather than likely:
 * concurrent callers all attempt it, one wins and provisions, and the losers
 * wait for its binding without minting another filesystem. The stamp it writes
 * is also the budget's clock
 * (`assertFreshSandboxBudget` counts stamped workspaces), so a claim is
 * accounted for from the moment it MAY mint rather than once it has.
 *
 * `coreSandboxId` is persisted BEFORE the session is created, so a crash in
 * between leaves a workspace that is bound rather than one that is ambiguous.
 * And if the crash lands before even that write, the deterministic name closes
 * the gap: Core resolves a re-issued create by name, so the next chat's claim
 * adopts the standing sandbox instead of buying a second one.
 */
export async function ensureWorkspaceSandbox(
  workspace: OwnedWorkspace,
  userId: number,
  options?: {
    signal?: AbortSignal;
    /**
     * Forwarded to `createSandbox` on a fresh mint; omitted means the facade's
     * DEFERRED default. Only the workspace-creation eager path asks for
     * IMMEDIATE — the first-chat path stays DEFERRED because its session's
     * first message ensures the VM moments later anyway, and an IMMEDIATE
     * there would only add a second materialization racing that ensure.
     */
    launchMode?: CoreSandboxLaunchMode;
  },
): Promise<string> {
  // First, before the bound-id fast return and the admission claim. This is
  // the PROJECT sandbox: a repository project has none (its chats run in
  // their worktree's sandbox), least of all one cut from the account
  // template, and an already-bound id is not handed out either.
  assertCloudExecutionTarget({ workspace, worktree: null });
  if (workspace.coreSandboxId) return workspace.coreSandboxId;

  const claimedAt = new Date();
  const admission = await claimWorkspaceSandboxAdmission({
    accountId: workspace.accountId,
    workspaceId: workspace.id,
    claimedAt,
    limit: MAX_FRESH_SANDBOXES_PER_WINDOW,
    windowMs: CLOUD_SANDBOX_TIMEOUT_MS,
    staleMs: WORKSPACE_SANDBOX_CLAIM_STALE_MS,
  });
  if (admission.retryAfterSeconds !== undefined) {
    throw new CloudProvisioningLimitError(admission.retryAfterSeconds);
  }
  if (!admission.claimed) {
    return joinWorkspaceSandbox(workspace, userId, options?.signal);
  }
  const provisioningToken = admission.provisioningToken;
  if (!provisioningToken) throw new CloudWorkspaceProvisioningError();
  let creationDispatched = false;
  try {
    // The Core calls below take only the abort signal; `launchMode` is a body
    // concern, folded into the create input, never a request option.
    const requestOptions =
      options?.signal === undefined ? undefined : { signal: options.signal };
    const sandboxTemplateId = await ensureSandboxTemplateId(
      {
        id: workspace.accountId,
        coreContextAccountId: workspace.coreContextAccountId,
        coreBillingProfileId: workspace.coreBillingProfileId,
        coreSandboxTemplateId: workspace.accountSandboxTemplateId,
      },
      requestOptions,
    );
    const facade = getCoreFacade();
    // The claim above owns the mint, but the workspace snapshot that entered
    // this function may predate a host-settings save that raced it. Re-read the
    // host fields AFTER the CAS so the declaration reflects the workspace as
    // claimed rather than as first loaded.
    const claimedRow = await prisma.cloudWorkspace.findUnique({
      where: { id: workspace.id },
    });
    const declaredPorts = effectiveHostPorts(claimedRow ?? workspace);
    // The workspace's externalId IS the name, and that is load-bearing: it is
    // the only idempotency key `POST /sandboxes` has. A host-enabled workspace
    // also declares its ports at creation (REG-2859 contract §2). The launch
    // mode rides along only when the caller chose one; a replay that adopts the
    // standing sandbox by name behaves identically under either mode.
    const launchMode =
      options?.launchMode === undefined
        ? {}
        : { launchMode: options.launchMode };
    const input = {
      name: workspace.externalId,
      sandboxTemplateId,
      ...launchMode,
      workspaceRuntime: 'SHARED_AGENT' as const,
      ...(declaredPorts === null ? {} : { ports: declaredPorts }),
    };
    async function createSandboxFor(body: typeof input): Promise<{
      externalId: string;
    }> {
      creationDispatched = true;
      return requestOptions === undefined
        ? facade.createSandbox(workspace.coreContextAccountId, body)
        : facade.createSandbox(
            workspace.coreContextAccountId,
            body,
            requestOptions,
          );
    }
    let sandbox: { externalId: string };
    try {
      sandbox = await createSandboxFor(input);
    } catch (error) {
      // A Core that predates the ports override (REG-2858 ships in parallel)
      // rejects the unknown `ports` key with a 400. That must not take the whole
      // mint down — the sandbox matters more than its ports — so retry once
      // without the override and leave the ports to the follow-up sync below.
      if (
        declaredPorts === null ||
        !(error instanceof CoreApiError) ||
        error.status !== 400
      ) {
        throw error;
      }
      logger.warn('sandbox create rejected the ports override; retrying bare', {
        workspaceId: workspace.id,
        error: error.message,
      });
      sandbox = await createSandboxFor({
        name: workspace.externalId,
        sandboxTemplateId,
        ...launchMode,
        workspaceRuntime: 'SHARED_AGENT',
      });
    }

    // The ports the last PATCH actually carried, for the benign-404 test below.
    let attemptedPorts: readonly number[] | null = declaredPorts;
    const declareSandboxPorts = async (
      ports: readonly number[] | null,
    ): Promise<void> => {
      attemptedPorts = ports;
      if (requestOptions === undefined) {
        await facade.updateSandboxPorts(
          workspace.coreContextAccountId,
          sandbox.externalId,
          ports === null ? null : [...ports],
        );
      } else {
        await facade.updateSandboxPorts(
          workspace.coreContextAccountId,
          sandbox.externalId,
          ports === null ? null : [...ports],
          requestOptions,
        );
      }
    };

    /**
     * Push `from` onto the sandbox and keep pushing while concurrent saves move
     * the row. Best effort, like the settings-save sync: the sandbox must bind
     * even when Core cannot take ports yet, so every failure mode here ends in
     * the durable drift marker rather than a thrown mint.
     */
    async function reconcileSandboxPorts(
      from: readonly number[] | null,
    ): Promise<void> {
      try {
        const result = await convergeSandboxHostPorts(
          workspace.id,
          from,
          declareSandboxPorts,
        );
        if (result.converged) return;
        logger.warn('workspace host ports did not converge while minting', {
          workspaceId: workspace.id,
          coreSandboxId: sandbox.externalId,
        });
      } catch (error) {
        logger.warn('workspace host ports were not synced to the new sandbox', {
          workspaceId: workspace.id,
          coreSandboxId: sandbox.externalId,
          error: error instanceof Error ? error.message : String(error),
        });
        // A 404 on a CLEAR is the one benign failure: it means Core predates the
        // ports feature entirely (REG-2858 not deployed yet), so no declaration
        // can exist there to drift from — stamping every host-off mint as
        // pending would put a spurious sync warning on unrelated saves instead.
        if (
          attemptedPorts === null &&
          error instanceof CoreApiError &&
          error.status === 404
        ) {
          return;
        }
      }
      // Same drift marker as the settings-save sync: the next settings save on
      // this workspace re-attempts the declaration.
      await prisma.cloudWorkspace
        .updateMany({
          where: { id: workspace.id },
          data: {
            hostPortsSyncPending: true,
            hostPortsSyncGeneration: { increment: 1 },
          },
        })
        .catch(() => undefined);
    }

    // Reconcile UNCONDITIONALLY — a clear included. The create is
    // name-idempotent, and an ADOPTED standing sandbox neither applies the
    // create-time override (contract §2) nor forgets ports an earlier
    // interrupted mint declared, so fresh-vs-adopted being indistinguishable
    // means the only safe move is to always re-declare the current effective
    // state, `null` when host mode is off.
    await reconcileSandboxPorts(declaredPorts);

    /**
     * Re-check the row once the binding is visible. A settings save that landed
     * DURING the mint saw an unbound workspace and deliberately skipped its own
     * sync, and the bind write itself is a window the pre-bind convergence could
     * not see past — so without this the row and the sandbox could diverge with
     * no marker and no later event guaranteed to repair them.
     */
    async function reconcileBoundSandboxPorts(): Promise<void> {
      const bound = await prisma.cloudWorkspace.findUnique({
        where: { id: workspace.id },
      });
      const currentPorts = bound ? effectiveHostPorts(bound) : attemptedPorts;
      if (hostPortsEqual(currentPorts, attemptedPorts)) return;
      await reconcileSandboxPorts(currentPorts);
    }

    const persisted = await prisma.$transaction(async (tx) => {
      await lockCloudWorkspace(tx, workspace.id);
      const result = await tx.cloudWorkspace.updateMany({
        where: { id: workspace.id, coreSandboxId: null },
        data: { coreSandboxId: sandbox.externalId },
      });
      await completeCloudProvisioningLocked(
        tx,
        workspace.id,
        provisioningToken,
        true,
      );
      return result;
    });
    if (persisted.count > 0) {
      await reconcileBoundSandboxPorts();
      return sandbox.externalId;
    }

    // Lost the write to a run whose claim we thought was stale. Both runs asked
    // for the same NAME, so Core handed both the same sandbox — but the persisted
    // value is the canonical one either way. This run already PATCHed that shared
    // sandbox, so it reconciles too rather than leaving its own stale
    // declaration standing on the winner's binding.
    const winner = await prisma.cloudWorkspace.findUnique({
      where: { id: workspace.id },
    });
    await reconcileBoundSandboxPorts();
    return winner?.coreSandboxId ?? sandbox.externalId;
  } catch (error) {
    // A timeout or 5xx can hide an accepted create. Retain its durable slot and
    // recover by deterministic name. Only clear a claim when no provider call
    // occurred, or Core definitively rejected this request before creation.
    const rejectedBeforeCreation =
      error instanceof CoreApiError &&
      [400, 401, 403, 404, 422].includes(error.status);
    if (!creationDispatched || rejectedBeforeCreation) {
      await releaseRejectedWorkspaceSandboxAdmission({
        workspaceId: workspace.id,
        provisioningToken,
        claimedAt,
      }).catch((releaseError: unknown): void => {
        logger.warn('cloud sandbox rejected claim could not be released', {
          workspaceId: workspace.id,
          token: provisioningToken,
          error: String(releaseError),
        });
      });
    }
    throw error;
  }
}

/**
 * Best-effort eager binding after the workspace row exists. The route has no
 * idempotency key, so a Core outage must not turn a successful insert into an
 * error that client retries duplicate. The capacity check is therefore
 * non-throwing here, while first-chat recovery keeps the route-level 429.
 *
 * The common mint boundary atomically counts and claims account capacity.
 * Ambiguous failures retain the slot; deterministic-name retries adopt the same
 * Core sandbox after the workspace claim lease expires.
 */
async function tryMintWorkspaceSandboxAtCreation(
  userId: number,
  workspace: OwnedWorkspace,
): Promise<string | null> {
  // Only a Cowork workspace has an account-template sandbox to bind; a
  // repository project skips the eager mint (and its spend gate) entirely
  // (REG-3021). `ensureWorkspaceSandbox` would refuse it anyway.
  if (workspace.executionKind === 'REPOSITORY') return null;
  // IMMEDIATE, not the facade's DEFERRED default: every chat in the workspace
  // shares this one VM (REG-2884), so materializing it at creation trades at
  // most 15 idle minutes of sandbox time (Core idle-stops at 15 minutes) for
  // a first chat whose VM boot began at workspace creation — typically
  // already RUNNING by the first message, at worst mid-boot — instead of
  // paying the full VM creation on its first turn. This is deliberately
  // fire-and-forget: the success log below records that Core ACCEPTED the
  // mint (Core may still be booting the VM), not that the sandbox is READY —
  // blocking workspace creation on readiness would defeat the point, and the
  // first chat's own ensure converges on the actual lifecycle state. Logged
  // on every outcome so mint coverage is measurable.
  //
  // IMMEDIATE also amplifies the soft bound's known capacity race: the
  // `readWorkspaceSandboxMints` check below is not atomic with the mint, so
  // N concurrent workspace creations can all observe room and all mint —
  // previously that overshoot was deferred rows costing nothing, now it is
  // real VMs. ACCEPTED as a transient, with concrete bounds for on-call:
  // worst case is one live VM per concurrent create request in the race
  // window beyond the soft cap of MAX_FRESH_SANDBOXES_PER_WINDOW (5 per
  // 40-minute window, archived workspaces counted), each behind the spend
  // gate below, each idle from birth and therefore reclaimed by Core's
  // 15-minute idle stop (30-minute provider timeout as the hard backstop).
  // Every workspace still mints at most once via the CAS. The durable,
  // atomic quota belongs Core-side (REG-2793/REG-2797) — see
  // `assertFreshSandboxBudget`, which records the same softness and forbids
  // stacking more canopy-side quota machinery on top of it.
  const launchMode: CoreSandboxLaunchMode = 'IMMEDIATE';
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new CoreApiError(504, 'agentic-core request timed out'));
  }, CORE_SANDBOX_PROVISION_TIMEOUT_MS);
  try {
    // Spend gate BEFORE any materialization. Workspace creation itself is
    // deliberately ungated — "an empty deferred workspace spends nothing" —
    // and the IMMEDIATE mint falsifies that premise: it provisions billed
    // Core compute. A user the balance check rejects gets no eager VM (the
    // workspace itself still succeeds); their first chat re-runs the gate on
    // the chat path and binds the sandbox there once funded.
    try {
      await assertCloudWorkOwner(userId, workspace.ownerOrganization);
      await measureCloudLatency('create_spend_gate', {}, () =>
        assertCloudFunding({
          userId,
          ownerOrganization: workspace.ownerOrganization,
          need: { kind: 'compute' },
        }),
      );
    } catch (balanceError) {
      // Only the typed insufficient-credits rejection is the expected
      // unfunded-user skip. Anything else — a balance or org-pool lookup
      // failing — is an infrastructure error and must reach the outer catch's
      // warn, or an outage masquerades as a wave of unfunded users.
      if (!(balanceError instanceof CloudBillingError)) throw balanceError;
      logger.info(
        'workspace sandbox mint skipped at creation; balance not spendable',
        {
          userId,
          workspaceId: workspace.id,
          launchMode,
          reason: balanceError.message,
        },
      );
      return null;
    }
    const held = await readWorkspaceSandboxMints(
      workspace.accountId,
      workspace.id,
    );
    if (held.length + 1 > MAX_FRESH_SANDBOXES_PER_WINDOW) {
      logger.info(
        'workspace sandbox mint skipped at creation; fresh-sandbox bound is full',
        {
          userId,
          workspaceId: workspace.id,
          mintedWorkspaces: held.length,
          cap: MAX_FRESH_SANDBOXES_PER_WINDOW,
          launchMode,
        },
      );
      return null;
    }
    const coreSandboxId = await ensureWorkspaceSandbox(workspace, userId, {
      signal: controller.signal,
      launchMode,
    });
    logger.info('workspace sandbox mint accepted at creation', {
      userId,
      workspaceId: workspace.id,
      coreSandboxId,
      launchMode,
    });
    return coreSandboxId;
  } catch (error) {
    // Refused ownership is an authorization result, not a best-effort eager
    // mint failure. Let the route return its typed 403 instead of creating a
    // workspace whose first visible operation is guaranteed to be refused.
    if (error instanceof WorkOwnerRefusedError) throw error;
    logger.warn(
      'workspace sandbox not minted at creation; first chat will bind it',
      {
        userId,
        workspaceId: workspace.id,
        launchMode,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * READY IS TERMINAL FOR PROVISIONING: no write in this saga may leave a settled
 * row in any other state — only archival takes a settled chat out of the
 * listings. Every provisioning-state transition below is therefore a
 * compare-and-set on the state its caller believed it was leaving, in the same
 * `updateMany` + `count` idiom the account and workspace claims use.
 *
 * The guard is load-bearing because two attempts at the SAME create run this
 * saga concurrently against ONE row — the client retries, the shell resubmits,
 * a proxy replays — and they deliberately share an externalId so Core hands
 * both the same session. Without the guard, the loser's id-only write demotes
 * the winner's settled row (`PENDING` on re-entry, `FAILED` when the loser then
 * dies), and because every read path filters to READY, the user's live,
 * billing chat disappears from the UI until the reconciler restores it.
 */
const NOT_SETTLED = { not: 'READY' } as const;

/**
 * Record a provisioning run that died after the row was claimed. Best effort by
 * design: the caller is already unwinding with the real failure, and a bookkeeping
 * write that cannot land must not replace it with a less useful error. A row that
 * misses this stamp stays PENDING and the reconciler treats it identically.
 *
 * It never writes `coreAgentSessionId` because it never has to: by the time a
 * failure can happen with a session in existence, `recordMintedSession` has
 * already persisted it.
 */
async function markProvisioningFailed(chat: {
  id: number;
  externalId: string;
}): Promise<void> {
  try {
    const failed = await prisma.cloudChat.updateMany({
      // A failure is only ever this ATTEMPT's failure. If a concurrent attempt
      // at the same create has already settled the row, its session is live and
      // this stamp would strand it behind the READY-only read filter.
      where: { id: chat.id, provisioningState: NOT_SETTLED },
      data: { provisioningState: 'FAILED' },
    });
    if (failed.count === 0) {
      // Nothing to repair: the row is settled, which is a better outcome than
      // the one this call was going to record.
      logger.debug('cloud chat provisioning failure landed on a settled row', {
        chatExternalId: chat.externalId,
      });
    }
  } catch (error) {
    logger.warn('cloud chat provisioning failure was not recorded', {
      chatExternalId: chat.externalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Persist the session id the INSTANT Core hands it over, still PENDING.
 *
 * The second write on the happy path, and it earns its cost: without it the only
 * record of a minted session lived in a local variable until the settle, so a
 * settle crash left the row PENDING with the `''` sentinel — which
 * `coreSessionLiveness` reads as "no session to adopt", so the reconciler
 * ARCHIVED a live, billing session. Persisting first turns that same crash into
 * a row the reconciler adopts. If this write is the one that fails, the caller
 * is no worse off than before it existed and the thrown error still names the
 * session.
 */
async function recordMintedSession(
  chat: { id: number; externalId: string },
  coreAgentSessionId: string,
  provisioningToken: string,
): Promise<void> {
  await recordCloudProvisioningSession(
    chat.id,
    coreAgentSessionId,
    provisioningToken,
  ).catch((error: unknown): never => {
    logger.error('cloud chat could not record its minted core session', {
      chatExternalId: chat.externalId,
      coreAgentSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new CloudProvisioningError(
      chat.externalId,
      coreAgentSessionId,
      error,
    );
  });
}

export async function releaseUnmintedProvisioning(
  workspaceId: number,
  token: string,
): Promise<void> {
  await prisma.$transaction(async (tx): Promise<void> => {
    await lockCloudWorkspace(tx, workspaceId);
    await completeCloudProvisioningLocked(tx, workspaceId, token);
  });
}
/** Recover a returned request's ambiguous outcome without replaying creation. */
async function recoverFailedSessionProvisioning(
  input: {
    workspaceId: number;
    accountId: string;
    chat: { id: number; externalId: string };
    token: string;
    key: string;
    dispatched: boolean;
  },
  error: unknown,
): Promise<void> {
  try {
    if (!input.dispatched || definitivelyRejectedProvisioning(error)) {
      await releaseUnmintedProvisioning(input.workspaceId, input.token);
      return;
    }
    const recovered =
      await getCoreFacade().findAgentSessionByClientIdempotencyKey(
        input.accountId,
        input.key,
      );
    if (recovered.deleted)
      throw new Error('Recovered provisioning session is already deleted');
    await recordMintedSession(input.chat, recovered.id, input.token);
  } catch (recoveryError) {
    logger.warn('cloud provisioning outcome remains unresolved', {
      workspaceId: input.workspaceId,
      chatExternalId: input.chat.externalId,
      token: input.token,
      clientIdempotencyKey: input.key,
      error:
        recoveryError instanceof Error
          ? recoveryError.message
          : String(recoveryError),
    });
  }
}

async function assertLiveWorkspaceForWrite(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  userId?: number,
): Promise<{ defaultPluginSelectionsRevision: number; itemGroups?: unknown }> {
  await lockCloudWorkspace(tx, workspaceId);
  const current = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    include: { account: true },
  });
  if (
    !current ||
    current.archivedAt !== null ||
    current.purgedAt !== null ||
    (userId !== undefined && current.account.userId !== userId)
  )
    throw new CloudLifecycleConflictError('Restore the project first.');
  return current;
}

/**
 * The task a tab joins, re-read under the workspace lock its archive takes
 * (CAN-2849). `taskChatExternalId` is the flattened root the parent screen
 * resolved, so it is exactly the row a task archive transitions.
 */
async function assertLiveTaskForTab(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  taskChatExternalId: string,
): Promise<void> {
  const root = await tx.cloudChat.findUnique({
    where: { externalId: taskChatExternalId },
  });
  if (
    !root ||
    root.workspaceId !== workspaceId ||
    root.archivedAt !== null ||
    root.purgedAt !== null
  )
    throw new CloudLifecycleConflictError(
      'Restore the task before adding a tab.',
    );
}

/**
 * A tab runs in its task's worktree: the task, re-read under the project
 * lock, must be bound to the same worktree the tab claims.
 */
async function assertTabInWorktree(
  tx: Prisma.TransactionClient,
  taskChatExternalId: string,
  worktreeId: number,
): Promise<void> {
  const root = await tx.cloudChat.findUnique({
    where: { externalId: taskChatExternalId },
    select: { cloudWorktreeId: true },
  });
  if (root?.cloudWorktreeId !== worktreeId) {
    throw new CloudWorktreeError('cloud-worktree-binding-invalid');
  }
}

/**
 * The worktree half of a fresh chat-row claim (REG-3022), inside the claim's
 * transaction and under the project lock it took: re-reads the worktree under
 * its own lock and re-applies the execution fence to it as it stands now
 * (never to the snapshot the request decided on), checks the task slot or the
 * tab's worktree, and admits the create's durable execution claim, keyed by
 * the chat's externalId (its Core idempotency key). Returns the row's
 * worktree columns.
 */
async function claimWorktreeChatLocked(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspace: OwnedWorkspace;
    readonly userId: number;
    readonly worktreeId: number;
    readonly chatExternalId: string;
    readonly taskChatExternalId: string | null;
    readonly execution: ChatExecutionHolder;
  },
): Promise<{ cloudWorktreeId: number; boundCoreSandboxId: string }> {
  const current = await readWorktreeLocked(
    tx,
    input.worktreeId,
    input.workspace.id,
  );
  const target = toOwnedChatWorktree(current);
  assertCloudExecutionTarget({ workspace: input.workspace, worktree: target });
  if (target.coreSandboxId === null) throw staleChatBindingError();
  if (input.taskChatExternalId === null) {
    await assertWorktreeRootSlotLocked(tx, current.id, input.chatExternalId);
  } else {
    await assertTabInWorktree(tx, input.taskChatExternalId, current.id);
  }
  input.execution.scope = await admitWorktreeExecutionLocked(tx, current, {
    userId: input.userId,
    worktreeId: current.id,
    kind: 'chat',
    sandboxId: target.coreSandboxId,
    lifecycleRevision: current.lifecycleRevision,
    idempotencyKey: input.chatExternalId,
  });
  return {
    cloudWorktreeId: current.id,
    boundCoreSandboxId: target.coreSandboxId,
  };
}

/**
 * Re-enters an unsettled create's or fork's chat row (REG-3022) inside the
 * reclaim's transaction, which already holds the project lock. `reclaim` is
 * the row's guarded reclaim write; it answers whether the write won.
 *
 * For a worktree chat the locks follow the contract order project → worktree
 * → chat: the worktree is locked (and re-read) before the reclaim writes the
 * chat row, so a job that locks the worktree and then its chats (archive,
 * recovery) cannot deadlock against a retry. Once the write has won, the
 * operation's durable execution claim is admitted in the same transaction,
 * against the sandbox the first attempt bound the row to: a retry whose first
 * attempt is still in flight rides that attempt's claim before any fence; any
 * other re-entry is fenced like a fresh one. A Cowork row takes no worktree
 * lock and admits no claim.
 */
async function reclaimUnderWorktreeLock(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspaceId: number;
    readonly userId: number;
    /** The row's worktree; null for a Cowork row. */
    readonly worktreeId: number | null;
    readonly kind: 'chat' | 'fork';
    /** The sandbox the first attempt bound the row to. */
    readonly boundCoreSandboxId: string | null;
    /** The operation's Core idempotency key. */
    readonly idempotencyKey: string;
    readonly execution: ChatExecutionHolder;
  },
  reclaim: () => Promise<boolean>,
): Promise<boolean> {
  const current =
    input.worktreeId === null
      ? null
      : await readWorktreeLocked(tx, input.worktreeId, input.workspaceId);
  if (!(await reclaim())) return false;
  if (current === null) return true;
  if (input.boundCoreSandboxId === null) throw staleChatBindingError();
  input.execution.scope = await admitWorktreeExecutionLocked(tx, current, {
    userId: input.userId,
    worktreeId: current.id,
    kind: input.kind,
    sandboxId: input.boundCoreSandboxId,
    lifecycleRevision: current.lifecycleRevision,
    idempotencyKey: input.idempotencyKey,
  });
  return true;
}

/**
 * A settled chat handed back as a retry's idempotent answer, re-read under
 * the workspace lock an archive takes (CAN-2849): an archived chat or project
 * is a conflict, never a chat for the caller to adopt.
 */
async function readSettledChatForRetry(
  workspaceId: number,
  userId: number,
  chatId: number,
): Promise<
  Prisma.CloudChatGetPayload<{
    include: { catalogBrand: { select: { key: true } } };
  }>
> {
  return prisma.$transaction(async (tx) => {
    await assertLiveWorkspaceForWrite(tx, workspaceId, userId);
    const row = await tx.cloudChat.findUnique({
      where: { id: chatId },
      include: { catalogBrand: { select: { key: true } } },
    });
    if (!row || row.archivedAt !== null || row.purgedAt !== null)
      throw new CloudLifecycleConflictError(
        'Restore the chat before continuing.',
      );
    return row;
  });
}

/** The sandbox a chat's new Core session attaches to. */
export type ChatSessionAttach =
  | { readonly kind: 'workspace' }
  | {
      readonly kind: 'worktree';
      readonly coreSandboxId: string;
      readonly sandboxStateChecked?: true;
    };

/**
 * Bind the workspace's sandbox, then mint the session onto it. Split out so the
 * caller can tell "failed before Core answered" (nothing to record) from
 * "failed after" (record the session id) without an escaping mutable binding.
 *
 * `idempotencyKey` is the chat row's `externalId`, NOT a fresh uuid. Core keys
 * its session-create dedupe on that header, so a per-attempt uuid meant a retry
 * of the same logical create — after an ambiguous network failure, or after a
 * canopy-side crash — minted a SECOND paid session. The row's externalId is the
 * right key precisely because it is the claim: unique-checked before any Core
 * call, and identical on every attempt at provisioning that same row. Sent bare
 * rather than prefixed: it is already a uuid and Core has only ever been handed
 * uuids here.
 *
 * Its callers refuse first (`assertCloudExecutionTarget`, census-pinned):
 * `provisionChat` for a new chat, and a rebuilt worktree's chat continuation
 * (`cloud-worktree-chat-continuation.ts`), which starts the chat's
 * replacement session on the worktree's current sandbox under its own key.
 */
export async function startCoreSession(
  workspace: OwnedWorkspace,
  input: {
    userId: number;
    agentDefinitionId: string;
    billingOwnerEmail?: string;
    billingOwnerExternalId?: string;
    title: string;
    modelDefinitionId?: string;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    protocolVersion?: 2;
    idempotencyKey: string;
    capabilityBundle?: SessionCapabilityBundle;
  },
  timings: ProvisionChatTimings | undefined,
  onDispatch: () => void,
  /**
   * Where the session runs: the project's shared sandbox (Cowork), or the
   * worktree's own sandbox as the chat's claim admitted it (REG-3022). A
   * worktree attach never mints, binds or admits a project sandbox.
   */
  attach: ChatSessionAttach,
): Promise<StartSessionResult> {
  let attachSandboxId: string;
  if (attach.kind === 'worktree') {
    if (attach.sandboxStateChecked !== true)
      await assertWorktreeSandboxWakeable(
        workspace.coreContextAccountId,
        attach.coreSandboxId,
      );
    attachSandboxId = attach.coreSandboxId;
  } else {
    const sandboxStartedAt = Date.now();
    try {
      attachSandboxId = await ensureWorkspaceSandbox(workspace, input.userId);
    } finally {
      if (timings) {
        timings.ensureWorkspaceSandboxMs = Date.now() - sandboxStartedAt;
      }
    }
  }
  const sessionStartedAt = Date.now();
  // Derive the live prompt from the claimed bundle, never fresh workspace
  // state. On claim re-entry this is the stored bundle from the first attempt,
  // keeping the row, Core's idempotent session, and its instructions aligned.
  const customInstructions = sessionCustomInstructions(input.capabilityBundle);
  try {
    onDispatch();
    return await getCoreFacade().startAgentSession(
      workspace.coreContextAccountId,
      {
        agentDefinitionId: input.agentDefinitionId,
        // The billing identity every cloud session start shares (the worktree
        // git control session builds it with the same helper).
        ...coreSessionBillingFields(workspace, {
          billingOwnerEmail: input.billingOwnerEmail,
          billingOwnerExternalId: input.billingOwnerExternalId,
        }),
        title: input.title,
        modelDefinitionId: input.modelDefinitionId,
        thinkingEffort: input.thinkingLevel,
        ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
        ...(input.protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
        // Unconditional: the project (Cowork) or the worktree (repository)
        // owns the sandbox, so a chat never ends up on a filesystem of its own.
        attachSandboxId,
        capabilityBundle: input.capabilityBundle,
        egressAllowedHosts: workspace.egressAllowedHosts,
        ...(customInstructions === undefined ? {} : { customInstructions }),
        // A protocol 2 chat whose bundle gives it the delegation tools runs
        // without native subagents (CAN-6301).
        ...(input.protocolVersion === 2 &&
        input.capabilityBundle !== undefined &&
        bundleOffersManagedDelegation(input.capabilityBundle.payload)
          ? { managedDelegation: true }
          : {}),
      },
      input.idempotencyKey,
    );
  } finally {
    if (timings) {
      timings.startAgentSessionMs = Date.now() - sessionStartedAt;
    }
  }
}

/**
 * Per-sub-step durations of one `provisionChat` attempt, emitted as a single
 * `cloud.chat_provisioned` event at settle (and on failure) so slow creates
 * name the step that made them slow instead of one opaque route-level
 * `durationMs`. Fields stay `undefined` for steps the attempt never reached;
 * a step that THREW still records the time it held before failing (the
 * `finally` writes above), which is exactly the number worth having when the
 * event carries `outcome: 'failed'`.
 */
interface ProvisionChatTimings {
  /** Template resolution + sandbox mint/read (`ensureWorkspaceSandbox`). */
  ensureWorkspaceSandboxMs?: number;
  /** Core `startAgentSession` (session mint under the idempotency key). */
  startAgentSessionMs?: number;
  /** `recordMintedSession` + the READY settle CAS + the settled read-back. */
  recordAndSettleMs?: number;
  /** Best-effort opening prompt post (absent when no prompt was sent). */
  openingTurnMs?: number;
}

/** The claimed row a provisioning attempt runs against. */
interface ChatClaim {
  readonly id: number;
  readonly externalId: string;
  /**
   * Model/thinking configuration the FIRST attempt recorded on the row. The
   * claim's externalId is Core's idempotency key, so a session an earlier
   * attempt minted carries THIS configuration; a re-entry must provision and
   * post its opening prompt with it, never with the retry request's values —
   * the same rule the capability-bundle digest already follows. A retry that
   * genuinely wants a different configuration needs a new externalId.
   */
  readonly modelDefinitionId: string | undefined;
  readonly modelSelectionMode: 'manual' | 'auto';
  readonly thinkingLevel: CoreThinkingUpdate | undefined;
  readonly fastMode: boolean | undefined;
  readonly protocolVersion: 1 | 2;
  /**
   * The key of the catalog brand the row stores (REG-3042): null when the
   * request brand had no row, whatever the request named.
   */
  readonly catalogBrand: string | null;
  /**
   * The sandbox the FIRST attempt bound the row to (REG-3022); null for
   * Cowork. The shared idempotency key means Core may answer with the session
   * that attempt started there, so a re-entry provisions on the same one.
   */
  readonly boundCoreSandboxId: string | null;
}

/**
 * The durable execution claim a worktree chat's create admits with its row
 * (REG-3022), held here so `createChat` settles it whatever happens inside
 * `provisionChat`. Stays null for a Cowork create.
 */
interface ChatExecutionHolder {
  scope: WorktreeExecutionScope | null;
}

/** A provisioned chat and the catalog brand its row stores. */
interface ProvisionedChat {
  readonly summary: CloudChatSummary;
  readonly catalogBrand: string | null;
}

/**
 * New chats are conversation v2 only (CAN-7747): the web cannot send to a v1
 * chat, so a create Core is not ready for is refused, retryably, instead of
 * making one.
 */
export async function selectNewChatProtocolVersion(
  coreContextAccountId: string,
): Promise<2> {
  const readiness =
    await getCoreFacade().getAgentConversationReadiness(coreContextAccountId);
  if (!readiness.available) throw new CloudConversationV2UnavailableError();
  return 2;
}

/**
 * Steps 3–6 of the saga: the ONLY place a cloud chat row or a Core agent session
 * is created. Entered with ownership and the spend gate already satisfied.
 */
async function provisionChat(
  workspace: OwnedWorkspace,
  input: {
    /**
     * An unsettled row from an earlier attempt at this same create, to be
     * re-provisioned rather than duplicated. Undefined = claim a fresh row.
     */
    claim?: ChatClaim;
    /** Pre-screened client-minted externalId, or undefined to generate one. */
    externalId?: string;
    /** `null` leaves the chat for `nameChatFromPrompt` to title. */
    title: string | null;
    prompt?: string;
    openingClientRequestId?: string;
    /** See `createChat`. */
    onEffect?: () => void;
    onOpeningTurnAccepted?: (input: {
      readonly chatExternalId: string;
      readonly coreAgentSessionId: string;
      readonly acceptedMessageId: string;
    }) => void | Promise<void>;
    /** Verified email of this user-owned session's ledger owner. */
    billingOwnerEmail?: string;
    billingOwnerExternalId?: string;
    modelDefinitionId?: string;
    modelSelectionMode?: 'manual' | 'auto';
    /**
     * The concrete model id the Core SESSION starts with — the id the caller's
     * model authorization actually approved. Equal to `modelDefinitionId` when
     * the request named a model; the authorized agent default otherwise, so
     * authorization and execution cannot diverge inside the definition cache
     * TTL. Undefined only when the agent definition names no default. Kept
     * separate from `modelDefinitionId` on purpose: the ROW still records the
     * user's selection (null = "default"), not the default it resolved to.
     */
    sessionModelDefinitionId?: string;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    protocolVersion: 1 | 2;
    taskChatExternalId: string | null;
    sidebarItemGroupId?: string;
    /**
     * Resolved capability bundle to activate at session start (REG-2782).
     * For a NEW claim this is freshly resolved and still in-memory — step 3
     * persists it by digest in the same transaction as the row insert, so a
     * failed or duplicate claim leaves no bundle row behind. When re-entering
     * an existing claim it is the stored bundle reloaded from the digest the
     * FIRST attempt recorded (`reloadClaimedCapabilityBundle`), which that
     * attempt's winning claim already persisted.
     */
    capabilityBundle?: SessionCapabilityBundle;
    /**
     * Original requested bundle to retry after session start when blob sync
     * had to hand Core a re-digested degraded bundle. Fresh claims persist it
     * as pending alongside the delivered active bundle.
     */
    pendingCapabilityBundle?: SessionCapabilityBundle;
    /** Recorded on a fresh claim; see `createChat`. */
    pluginSelectionOverrides?: PluginSelectionOverrides;
    appliedDefaultsRevision?: number;
    appliedOrganizationDefaultsRevision?: number | null;
    catalogBrand?: string;
    /** Recorded on a fresh claim; see `createChat`. */
    agentLineage?: CloudChatAgentLineage;
    /**
     * Internal id of the creating user, recorded as `createdByUserId` when a
     * fresh claim persists its capability bundle row.
     */
    userId: number;
    /**
     * The worktree a repository chat runs in, as `createChat` resolved it
     * (REG-3022); null for Cowork. Re-read under its lock before the claim.
     */
    worktree: ChatWorktreeRow | null;
    /** Receives this create's durable execution claim; the caller settles it. */
    execution: ChatExecutionHolder;
  },
): Promise<ProvisionedChat> {
  // The only chat-row claim and session start: refuse before either exists,
  // whoever the caller is. A fresh claim is fenced on the target as read here
  // and again under the locks below. A re-entered claim leaves its fence to
  // the locked admission, which finds the first attempt's own unsettled claim
  // before any fence (REG-3022).
  const worktreeTarget =
    input.worktree === null ? null : toOwnedChatWorktree(input.worktree);
  if (input.claim === undefined) {
    assertCloudExecutionTarget({ workspace, worktree: worktreeTarget });
  } else {
    assertCloudExecutionBinding({ workspace, worktree: worktreeTarget });
  }
  const config = getAgenticCoreConfig();

  // The configuration this attempt provisions with. A re-entered claim keeps
  // the model/thinking the FIRST attempt recorded on the row (like the bundle
  // digest, deliberately not re-stamped): the shared externalId means Core may
  // answer with the session that earlier attempt minted, and that session runs
  // the recorded configuration, not this request's.
  const modelDefinitionId = input.claim
    ? input.claim.modelDefinitionId
    : input.modelDefinitionId;
  const thinkingLevel = input.claim
    ? input.claim.thinkingLevel
    : input.thinkingLevel;
  const fastMode = input.claim ? input.claim.fastMode : input.fastMode;
  const protocolVersion = input.claim
    ? input.claim.protocolVersion
    : input.protocolVersion;

  // 3. Claim the row before anything exists in Core. The externalId unique
  // index is the claim: a colliding optimistic id fails HERE, where the only
  // casualty is a request, instead of after a session has been provisioned.
  // Re-entering on an existing claim skips the insert and keeps its externalId,
  // which is what makes the Core idempotency key below stable across attempts.
  let chat: ChatClaim;
  if (input.claim) {
    chat = input.claim;
    const lost = await prisma.$transaction(async (tx) => {
      await assertLiveWorkspaceForWrite(tx, workspace.id, input.userId);
      if (input.taskChatExternalId)
        await assertLiveTaskForTab(tx, workspace.id, input.taskChatExternalId);
      const reclaimed = await reclaimUnderWorktreeLock(
        tx,
        {
          workspaceId: workspace.id,
          userId: input.userId,
          worktreeId: input.worktree?.id ?? null,
          kind: 'chat',
          boundCoreSandboxId: chat.boundCoreSandboxId,
          idempotencyKey: chat.externalId,
          execution: input.execution,
        },
        async () => {
          const { count } = await tx.cloudChat.updateMany({
            // Guarded on the state the caller's lookup saw. Back to PENDING is
            // right for a FAILED row being provisioned again — that is not a
            // dead run, and the settle below is what decides its real outcome
            // — but a row another attempt settled between that lookup and
            // this write is DONE.
            where: {
              id: chat.id,
              provisioningState: NOT_SETTLED,
              archivedAt: null,
              purgedAt: null,
            },
            // The bundle digest is deliberately NOT re-stamped: the row keeps
            // the digest its FIRST attempt claimed, and the caller reloads
            // that same bundle for this retry
            // (`reloadClaimedCapabilityBundle`). The row's externalId is
            // Core's idempotency key, so an earlier attempt that DID reach
            // Core already minted a session carrying the recorded bundle —
            // re-stamping from this attempt's request stored a digest the
            // live session does not have.
            data: { provisioningState: 'PENDING' },
          });
          return count > 0;
        },
      );
      if (reclaimed) return undefined;
      // Read under the lock an archive takes, so the check below sees it.
      return {
        winner: await tx.cloudChat.findUnique({
          where: { id: chat.id },
          include: { catalogBrand: { select: { key: true } } },
        }),
      };
    });
    if (lost !== undefined) {
      const { winner } = lost;
      // Lost the re-entry, and only a settled row can lose it. That row is the
      // answer to this create — same externalId, so the same Core idempotency
      // key and the same session this attempt would have re-minted — so hand it
      // back as the idempotent success the externalId contract promises,
      // exactly as the settled-row screen in `createChat` would have. Unless an
      // archive has since taken it (CAN-2849): that is a conflict, not a chat.
      if (winner && winner.provisioningState === 'READY') {
        input.onEffect?.();
        if (winner.archivedAt !== null || winner.purgedAt !== null)
          throw new CloudLifecycleConflictError(
            'Restore the chat before continuing.',
          );
        return {
          summary: toChatSummary({ ...winner, worktree: input.worktree }),
          catalogBrand: winner.catalogBrand?.key ?? null,
        };
      }
      // The claim is gone. Chats are archived, never deleted, so this is a row
      // removed out of band; answer as though the id was never claimed.
      throw new CloudNotFoundError('chat not found');
    }
  } else {
    const capabilityBundle = input.capabilityBundle;
    const catalogBrandId =
      input.catalogBrand === undefined
        ? null
        : await catalogBrandIdOf(input.catalogBrand);
    // A worktree chat's id is known before the insert: it keys the create's
    // execution claim, admitted in the same transaction. A Cowork row keeps
    // the database default when the client minted none.
    const claimExternalId =
      input.externalId ?? (input.worktree === null ? undefined : randomUUID());
    const data = {
      workspaceId: workspace.id,
      // Written by `recordMintedSession`. A row is only ever read with a
      // session id on it because every read path filters to READY.
      coreAgentSessionId: '',
      coreProvisioningTracked: true,
      provisioningState: 'PENDING',
      title: input.title,
      modelDefinitionId: input.modelDefinitionId ?? null,
      modelSelectionMode:
        input.modelSelectionMode === 'auto' ? 'AUTO' : 'MANUAL',
      thinkingLevel: input.thinkingLevel ?? null,
      fastMode: input.fastMode ?? null,
      protocolVersion,
      taskChatExternalId: input.taskChatExternalId,
      ...(input.sidebarItemGroupId === undefined
        ? {}
        : { pendingSidebarItemGroupId: input.sidebarItemGroupId }),
      // The bundle reference is part of the claim: the bundle row commits in
      // the SAME transaction below, so even a crash between here and the
      // session start leaves a row whose selections are recoverable.
      activeCapabilityBundleDigest: capabilityBundle?.digest ?? null,
      syncedCapabilityBundleDigest: capabilityBundle?.digest ?? null,
      pendingCapabilityBundleDigest:
        input.pendingCapabilityBundle?.digest ?? null,
      ...(input.pendingCapabilityBundle === undefined
        ? {}
        : { pendingCapabilityBundleRetry: true }),
      ...(input.pluginSelectionOverrides === undefined
        ? {}
        : {
            pluginSelectionOverrides: toStorablePluginSelectionOverrides(
              input.pluginSelectionOverrides,
            ),
          }),
      ...(input.appliedDefaultsRevision === undefined
        ? {}
        : { appliedDefaultsRevision: input.appliedDefaultsRevision }),
      ...(input.appliedOrganizationDefaultsRevision === undefined
        ? {}
        : {
            appliedOrganizationDefaultsRevision:
              input.appliedOrganizationDefaultsRevision,
          }),
      catalogBrandId,
      ...(input.agentLineage === undefined
        ? {}
        : {
            spawnedByChatExternalId: input.agentLineage.spawnedByChatExternalId,
            agentSpawnDepth: input.agentLineage.depth,
          }),
      // Adopt the client-minted optimistic tab id so the placeholder tab
      // becomes the real chat when the summaries refetch (screened above).
      ...(claimExternalId ? { externalId: claimExternalId } : {}),
    } satisfies Prisma.CloudChatUncheckedCreateInput;
    const created = await prisma.$transaction(async (tx) => {
      const live = await assertLiveWorkspaceForWrite(
        tx,
        workspace.id,
        input.userId,
      );
      if (input.sidebarItemGroupId !== undefined) {
        if (
          input.taskChatExternalId !== null ||
          !isSidebarItemGroupId(input.sidebarItemGroupId)
        )
          throw new CloudLifecycleConflictError(
            'Invalid sidebar group target.',
          );
        // Validate storage without recreating a group deleted while creation was pending.
        readCloudItemGroups(live.itemGroups);
      }
      // Read under the lock the defaults writer takes: a bundle resolved
      // against defaults that changed since would open the chat on them.
      if (
        input.appliedDefaultsRevision !== undefined &&
        (live.defaultPluginSelectionsRevision ?? 0) !==
          input.appliedDefaultsRevision
      )
        throw new CloudWorkspaceDefaultsConflictError(
          WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
        );
      if (input.taskChatExternalId)
        await assertLiveTaskForTab(tx, workspace.id, input.taskChatExternalId);
      // A repository chat binds to its worktree and that worktree's current
      // sandbox, in the same transaction as its execution claim (REG-3022).
      const worktreeColumns =
        input.worktree === null || claimExternalId === undefined
          ? {}
          : await claimWorktreeChatLocked(tx, {
              workspace,
              userId: input.userId,
              worktreeId: input.worktree.id,
              chatExternalId: claimExternalId,
              taskChatExternalId: input.taskChatExternalId,
              execution: input.execution,
            });
      const claimed = await tx.cloudChat.create({
        data: { ...data, ...worktreeColumns },
      });
      if (capabilityBundle !== undefined)
        await getOrCreateCapabilityBundle(
          {
            bundle: capabilityBundle.payload,
            digest: capabilityBundle.digest,
            userId: input.userId,
            chatExternalId: claimed.externalId,
          },
          tx,
        );
      if (input.pendingCapabilityBundle !== undefined) {
        await getOrCreateCapabilityBundle(
          {
            bundle: input.pendingCapabilityBundle.payload,
            digest: input.pendingCapabilityBundle.digest,
            userId: input.userId,
            chatExternalId: claimed.externalId,
          },
          tx,
        );
      }
      return claimed;
    });
    chat = {
      id: created.id,
      externalId: created.externalId,
      modelDefinitionId,
      thinkingLevel,
      fastMode,
      modelSelectionMode:
        input.modelSelectionMode === 'auto' ? 'auto' : 'manual',
      protocolVersion,
      catalogBrand:
        catalogBrandId === null ? null : (input.catalogBrand ?? null),
      boundCoreSandboxId: created.boundCoreSandboxId ?? null,
    };
  }

  // Sub-step timings for this attempt, emitted as ONE `cloud.chat_provisioned`
  // event at settle or on failure — the route-level `durationMs` says a create
  // was slow; this event says which of the saga's Core/DB steps made it slow.
  const timings: ProvisionChatTimings = {};
  const provisioningStartedAt = Date.now();
  const logProvisioned = (
    outcome: 'ready' | 'failed',
    coreAgentSessionId: string | undefined,
    error?: unknown,
  ): void => {
    const event = {
      workspaceExternalId: workspace.externalId,
      chatExternalId: chat.externalId,
      ...(coreAgentSessionId === undefined ? {} : { coreAgentSessionId }),
      outcome,
      durationMs: Date.now() - provisioningStartedAt,
      ...timings,
      ...(error === undefined
        ? {}
        : { error: error instanceof Error ? error.message : String(error) }),
    };
    recordCloudLatency('provision_settled', {
      workspaceId: workspace.externalId,
      chatId: chat.externalId,
      agentSessionId: coreAgentSessionId,
      outcome,
      durationMs: event.durationMs,
      ...timings,
    });
    // Warn, not error, on failure: the throw is still on its way to the
    // instrumented route wrapper, which owns the single error-leveled line.
    if (outcome === 'failed') {
      logger.warn('cloud.chat_provisioned', event);
    } else {
      logger.info('cloud.chat_provisioned', event);
    }
  };

  // 4. Core provisioning, in two failure domains: before the session exists
  // (nothing to record but the failure) and after it does (the id is persisted
  // first, so the row is adoptable no matter what fails next). Binding the
  // workspace's sandbox is part of the first domain — including the CAS, whose
  // loser lands here as a retryable failure that leaves this row re-enterable.
  // A repository chat's session attaches to the sandbox its claim bound, and
  // its execution claim records the dispatch first (REG-3022).
  let attach: ChatSessionAttach = { kind: 'workspace' };
  if (input.worktree !== null) {
    if (chat.boundCoreSandboxId === null) throw staleChatBindingError();
    attach = { kind: 'worktree', coreSandboxId: chat.boundCoreSandboxId };
    await input.execution.scope?.dispatched();
  }
  const provisioningToken = await beginCloudProvisioning(
    workspace.id,
    input.userId,
    chat.id,
  );
  let sessionCreationDispatched = false;
  const session = await startCoreSession(
    workspace,
    {
      userId: input.userId,
      agentDefinitionId: config.cloudAgentId,
      billingOwnerEmail: input.billingOwnerEmail,
      billingOwnerExternalId: input.billingOwnerExternalId,
      // Core's own session title is cosmetic and separate from the sidebar's,
      // so an untitled chat still gets a readable one there.
      title: input.title ?? DEFAULT_CHAT_TITLE,
      // The AUTHORIZED model, pinned even when the request named none: passing
      // the raw (possibly absent) selection here let Core resolve its own live
      // default after the policy assertion had authorized a cached one.
      modelDefinitionId: input.sessionModelDefinitionId,
      thinkingLevel,
      fastMode,
      ...(protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
      idempotencyKey: chat.externalId,
      capabilityBundle: input.capabilityBundle,
    },
    timings,
    (): void => {
      sessionCreationDispatched = true;
    },
    attach,
  ).catch(async (error: unknown): Promise<never> => {
    await recoverFailedSessionProvisioning(
      {
        workspaceId: workspace.id,
        accountId: workspace.coreContextAccountId,
        chat,
        token: provisioningToken,
        key: chat.externalId,
        dispatched: sessionCreationDispatched,
      },
      error,
    );
    await markProvisioningFailed(chat);
    logProvisioned('failed', undefined, error);
    throw error;
  });
  const coreAgentSessionId = session.agentSessionId;
  input.onEffect?.();

  const recordAndSettleStartedAt = Date.now();
  const recordRecordAndSettle = (): void => {
    timings.recordAndSettleMs = Date.now() - recordAndSettleStartedAt;
  };

  // Before ANY other work: from here on the session exists and is billable, so
  // the row must point at it.
  await recordMintedSession(chat, coreAgentSessionId, provisioningToken).catch(
    (error: unknown): never => {
      recordRecordAndSettle();
      logProvisioned('failed', coreAgentSessionId, error);
      throw error;
    },
  );

  // 5. Settle. Guarded like every other transition, and this one is the only
  // producer of READY: it promotes a row this attempt owns (PENDING) and one a
  // LOSING concurrent attempt stamped FAILED while this one was still minting —
  // that stamp only ever meant "that attempt died", and this attempt is holding
  // the live session that disproves it. What it will not do is re-settle a row
  // an attempt has already settled, so a second winner is observable rather
  // than silent.
  const settled = await finalizeProvisionedChat(chat.id).catch(
    (error: unknown): never => {
      // Deliberately NOT stamped FAILED: that needs the very write that just
      // failed. The row stays PENDING — but it now CARRIES the session id, so
      // the reconciler adopts it instead of archiving a live session.
      logger.error('cloud chat settle failed with a live core session', {
        chatExternalId: chat.externalId,
        coreAgentSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      recordRecordAndSettle();
      logProvisioned('failed', coreAgentSessionId, error);
      throw new CloudProvisioningError(
        chat.externalId,
        coreAgentSessionId,
        error,
      );
    },
  );

  // The settled row, read back because a guarded write cannot return it. Either
  // this attempt settled it or the concurrent one did; both are READY, and both
  // reached Core under the same idempotency key, so the summary is the same
  // chat either way. A session id that DIFFERS would mean Core minted twice for
  // one key — worth a line in the log, never worth failing a live chat over.
  const row = await prisma.cloudChat.findUnique({ where: { id: chat.id } });
  if (
    row &&
    (row.archivedAt !== null ||
      row.purgedAt !== null ||
      row.provisioningState !== 'READY')
  )
    throw new CloudLifecycleConflictError(
      'Restore the chat before continuing.',
    );
  if (!row) {
    logger.error('cloud chat vanished between its settle and its read-back', {
      chatExternalId: chat.externalId,
      coreAgentSessionId,
    });
    recordRecordAndSettle();
    logProvisioned('failed', coreAgentSessionId);
    throw new CloudProvisioningError(
      chat.externalId,
      coreAgentSessionId,
      new Error('settled chat row could not be read back'),
    );
  }
  recordRecordAndSettle();
  if (settled.count === 0 && row.coreAgentSessionId !== coreAgentSessionId) {
    logger.warn('cloud chat was settled onto a different core session', {
      chatExternalId: chat.externalId,
      coreAgentSessionId,
      settledCoreAgentSessionId: row.coreAgentSessionId,
    });
  }

  await recordCloudMemoryIsolation(
    chat.externalId,
    coreAgentSessionId,
    input.userId,
  ).catch(() => {
    logger.warn('cloud memory isolation was not recorded', { count: 1 });
  });

  // 6. Opening turn. Best-effort: the chat row and its Core session already
  // exist, so a failed opening turn must not fail the create — a retry would
  // mint a duplicate chat. The caller re-sends the prompt as an ordinary turn.
  const prompt = input.prompt?.trim();
  if (prompt) {
    const openingTurnStartedAt = Date.now();
    try {
      // Marked before the opening turn and again once it settles (CAN-6105),
      // and fenced against an agent's archive (CAN-6332).
      const result = await withTurnEffectsMarked(chat.externalId, () =>
        withChatSendFence(chat.externalId, (send) =>
          send(() =>
            getCoreFacade().postMessage(
              workspace.coreContextAccountId,
              coreAgentSessionId,
              {
                text: prompt,
                clientRequestId: input.openingClientRequestId,
                modelDefinitionId,
                thinkingLevel,
                ...(fastMode === undefined ? {} : { fastMode }),
                additionalContext: coreHiddenContextItems([
                  cloudChatAddressContext({
                    projectId: workspace.externalId,
                    taskId: input.taskChatExternalId ?? chat.externalId,
                    chatId: chat.externalId,
                  }),
                ]),
              },
            ),
          ),
        ),
      );
      const streamPersisted = await persistStreamAfter(
        chat.externalId,
        result.streamAfter,
      );
      if (streamPersisted && input.onOpeningTurnAccepted !== undefined) {
        try {
          await input.onOpeningTurnAccepted({
            chatExternalId: chat.externalId,
            coreAgentSessionId,
            acceptedMessageId: result.message.id,
          });
        } catch (error) {
          logger.warn('cloud opening-turn acceptance callback failed', {
            chatExternalId: chat.externalId,
            coreAgentSessionId,
            acceptedMessageId: result.message.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      logger.warn('cloud opening prompt failed', {
        chatExternalId: chat.externalId,
        error: String(error),
      });
    } finally {
      timings.openingTurnMs = Date.now() - openingTurnStartedAt;
    }
  }

  logProvisioned('ready', coreAgentSessionId);
  return {
    summary: {
      ...toChatSummary({ ...row, worktree: input.worktree }),
      ...(input.openingClientRequestId === undefined
        ? {}
        : { openingClientRequestId: input.openingClientRequestId }),
    },
    catalogBrand: chat.catalogBrand,
  };
}

/**
 * Resolve the task chat a new tab hangs off, or null when this chat owns its own
 * task. The parent must live in this very workspace — that is the whole
 * ownership check, since the workspace is already proven to be the user's.
 * Answers the root task's id and the worktree the parent runs in (REG-3022),
 * which the tab inherits.
 */
async function resolveTaskChatParent(
  userId: number,
  workspace: OwnedWorkspace,
  taskChatExternalId: string | undefined,
): Promise<{
  readonly rootExternalId: string;
  readonly cloudWorktreeId: number | null;
} | null> {
  if (!taskChatExternalId) return null;
  if (!isUuid(taskChatExternalId)) {
    throw new CloudNotFoundError('task chat not found');
  }
  const parent = await prisma.cloudChat.findUnique({
    where: { externalId: taskChatExternalId },
  });
  if (
    !parent ||
    parent.archivedAt !== null ||
    parent.purgedAt != null ||
    parent.provisioningState !== 'READY' ||
    parent.workspaceId !== workspace.id
  ) {
    // A tab of a task whose worktree a combine moved out of this project.
    if (
      parent?.cloudWorktreeId != null &&
      parent.workspaceId !== workspace.id
    ) {
      const worktree = await prisma.cloudWorktree.findUnique({
        where: { id: parent.cloudWorktreeId },
        select: { externalId: true },
      });
      if (worktree !== null) {
        await assertCloudWorktreeNotMoved(
          userId,
          worktree.externalId,
          workspace.externalId,
        );
      }
    }
    throw new CloudNotFoundError('task chat not found');
  }
  // Flatten: a tab whose parent is itself a tab would hang off an id that is not
  // a worktree root, and the sidebar (which groups by
  // `taskChatExternalId ?? externalId`) could never render it. Re-parent to the
  // root task chat instead of nesting.
  return {
    rootExternalId: parent.taskChatExternalId ?? parent.externalId,
    cloudWorktreeId: parent.cloudWorktreeId ?? null,
  };
}

/**
 * The worktree a new chat runs in (REG-3022), resolved before anything is
 * read or reserved for the create: a tab inherits its task's worktree (a
 * different explicit `worktreeId` is a conflicting binding), and a new task in
 * a repository project names its worktree explicitly. Cowork names none. Not
 * found unless the worktree is a live member of this project, so a foreign id
 * is never told apart from a missing one. Decides the binding only; the
 * worktree's state is fenced later, where a retry has looked up its own claim.
 */
async function resolveChatCreateWorktree(
  userId: number,
  workspace: OwnedWorkspace,
  input: {
    readonly worktreeId: string | undefined;
    readonly parent: { readonly cloudWorktreeId: number | null } | null;
  },
): Promise<ChatWorktreeRow | null> {
  const parentWorktreeId = input.parent?.cloudWorktreeId ?? null;
  if (workspace.executionKind === 'COWORK') {
    // A Cowork chat never names a worktree, nor runs in one: the refusal the
    // decision table gives a Cowork chat bound to a worktree.
    if (input.worktreeId !== undefined || parentWorktreeId !== null) {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    }
    return null;
  }
  let row: ChatWorktreeRow | null = null;
  if (input.parent !== null) {
    // A tab inherits its task's worktree.
    if (parentWorktreeId === null) {
      throw new CloudWorktreeError(
        input.worktreeId === undefined
          ? 'cloud-worktree-binding-missing'
          : 'cloud-worktree-binding-invalid',
      );
    }
    row = await prisma.cloudWorktree.findUnique({
      where: { id: parentWorktreeId },
      select: CHAT_WORKTREE_SELECT,
    });
  } else if (input.worktreeId !== undefined) {
    if (!isUuid(input.worktreeId)) {
      throw new CloudNotFoundError('worktree not found');
    }
    row = await prisma.cloudWorktree.findUnique({
      where: { externalId: input.worktreeId.toLowerCase() },
      select: CHAT_WORKTREE_SELECT,
    });
    if (row === null) throw new CloudNotFoundError('worktree not found');
  }
  if (
    row !== null &&
    (row.cloudWorkspaceId !== workspace.id || row.purgedAt !== null)
  ) {
    // A new task in the project a combine moved the worktree out of.
    if (input.worktreeId !== undefined && row.purgedAt === null) {
      await assertCloudWorktreeNotMoved(
        userId,
        input.worktreeId,
        workspace.externalId,
      );
    }
    throw new CloudNotFoundError('worktree not found');
  }
  // A new task that names no worktree (an old client) is refused, never sent
  // to a project sandbox.
  assertCloudExecutionBinding({
    workspace,
    worktree: row === null ? null : toOwnedChatWorktree(row),
  });
  if (
    row !== null &&
    input.worktreeId !== undefined &&
    input.worktreeId.toLowerCase() !== row.externalId
  ) {
    // A tab of this task runs in the task's worktree, never another.
    throw new CloudWorktreeError('cloud-worktree-binding-invalid');
  }
  return row;
}

/**
 * Workspace sandboxes one user may cause per sandbox-lifetime window.
 *
 * A cloud sandbox is a 2-vCPU box held for 40 minutes, provisioned by a create
 * that takes an empty body and gates only on a non-empty wallet — so without a
 * bound a flag-enabled user can hold provider capacity repeatedly with zero
 * usage debits behind it. Reported by the PR #2320 security review; the durable
 * fix is a Core-side sandbox lease with a per-account quota (REG-2793 /
 * REG-2797).
 *
 * The unit is a WORKSPACE, because that is now exactly the unit of minting: a
 * workspace mints at most one sandbox, ever, and every chat after the first
 * attaches to it. The number is deliberately generous for one person working —
 * only a SIXTH workspace started inside 40 minutes can trip it, and no amount
 * of chatting in the first five can. A repository worktree (REG-3022) mints
 * its own sandbox per revision and spends from the same account budget, so
 * worktree mints count here too (`countHeldSandboxMints`).
 *
 * What the bound measures is the sandbox, not the workspace row: a slot is held
 * for the sandbox's lifetime whether or not the user has since deleted the
 * workspace, because deleting it releases nothing on Core's side. See
 * `readWorkspaceSandboxMints` — dropping archived rows from that count is what
 * turned this bound into a create-chat-delete-repeat loop.
 */
export const MAX_FRESH_SANDBOXES_PER_WINDOW = 5;

/** One held mint slot, as the bound orders them. */
interface HeldSandboxMint {
  readonly mintedAt: Date;
}

/**
 * The mint slots held for this account right now by its OTHER workspaces and
 * by every repository worktree (REG-3022: Cowork and worktree sandboxes share
 * one account budget, read by `countHeldSandboxMints`), oldest first.
 * Ordering is part of the read because `retryAfterSeconds` is derived from
 * the oldest one.
 *
 * Initially stamped at CLAIM time, not at success: `sandboxMintedAt` is written
 * by the CAS in `ensureWorkspaceSandbox` before Core is asked for anything, so
 * a workspace counts from the moment it may mint. The write-once stamp makes a
 * wedged claim self-limiting — it holds a slot for one window and then rolls
 * off, exactly like a successful one.
 *
 * The calling workspace is EXCLUDED rather than counted-and-adjusted, which is
 * what makes the check idempotent: a retry of a create whose workspace is
 * already stamped (a resumed row, a re-taken stale claim) must not see its own
 * slot as somebody else's and refuse itself one short of the cap.
 *
 * ARCHIVED workspaces are counted, deliberately. Archival revokes ACCESS; it
 * does not release RESOURCES. `archiveWorkspace` is a purely local soft-delete
 * that leaves `coreSandboxId` intact and never asks Core to release the box —
 * the facade exposes no release path — so the sandbox is still held for its
 * full `CLOUD_SANDBOX_TIMEOUT_MS`. Filtering archived rows out here made the
 * bound trivially bypassable: create → chat → delete → repeat mints unbounded
 * 40-minute 2-vCPU sandboxes while `held.length` stays at 0. Counting them
 * cannot leak a slot permanently, because `sandboxMintedAt >= windowStart`
 * already bounds the hold to the sandbox's real lifetime, and ownership stays
 * enforced by the account id (one `CloudAccount` per user).
 *
 * Capped at the cap because nothing downstream can use more — the only question
 * is whether the cap is already full.
 */
async function readWorkspaceSandboxMints(
  accountId: number,
  excludeWorkspaceId: number,
): Promise<readonly HeldSandboxMint[]> {
  return countHeldSandboxMints(
    prisma,
    accountId,
    new Date(),
    CLOUD_SANDBOX_TIMEOUT_MS,
    MAX_FRESH_SANDBOXES_PER_WINDOW,
    { workspaceId: excludeWorkspaceId },
  );
}

/** Seconds until the oldest counted mint rolls out of the window. */
function retryAfterSecondsFor(held: readonly HeldSandboxMint[]): number {
  const oldest = held[0];
  if (!oldest) return 1;
  return Math.max(
    1,
    Math.ceil(
      (oldest.mintedAt.getTime() + CLOUD_SANDBOX_TIMEOUT_MS - Date.now()) /
        1000,
    ),
  );
}

/**
 * Refuse a create that would push the account past
 * `MAX_FRESH_SANDBOXES_PER_WINDOW` fresh sandboxes (Cowork workspace and
 * repository worktree mints share the budget).
 *
 * This is a fast precheck. The common mint boundary repeats admission under an
 * account-scoped database lock and persists the workspace claim atomically.
 * Reattaching an existing id does not mint another sandbox and bypasses it.
 */
async function assertFreshSandboxBudget(
  userId: number,
  workspace: OwnedWorkspace,
): Promise<void> {
  if (workspace.coreSandboxId) return;

  const held = await readWorkspaceSandboxMints(
    workspace.accountId,
    workspace.id,
  );
  // +1 for the slot this create is about to take. `held` excludes this
  // workspace, so a workspace already holding one is never counted twice.
  if (held.length + 1 <= MAX_FRESH_SANDBOXES_PER_WINDOW) {
    return;
  }

  const retryAfterSeconds = retryAfterSecondsFor(held);
  logger.warn('cloud chat create hit the fresh-sandbox bound', {
    userId,
    workspaceId: workspace.id,
    // Capped by the read; ">= cap" is all this line ever needs to say.
    mintedWorkspaces: held.length,
    retryAfterSeconds,
  });
  throw new CloudProvisioningLimitError(retryAfterSeconds);
}

/**
 * The bundle a re-entered claim provisions with: the one whose digest the
 * FIRST attempt recorded on the row, reloaded from `capability_bundles` —
 * never re-derived from the retry's request. The claim's externalId is Core's
 * idempotency key, so a session an earlier attempt minted (even one this side
 * never heard about) carries the recorded bundle; resolving the retry's
 * selections instead is how the row came to claim a digest the live session
 * did not have. A retry that genuinely wants different selections needs a new
 * externalId, exactly like a retry that wants a different prompt.
 */
async function reloadClaimedCapabilityBundle(
  claim: ChatClaim,
  digest: string | null,
  ownerUserId: number,
): Promise<SessionCapabilityBundle | undefined> {
  if (digest === null) return undefined;
  const stored = await getCapabilityBundleByDigest(digest, prisma, {
    ownerUserId,
    chatExternalId: claim.externalId,
  });
  if (stored === null) {
    // Bundle rows are immutable and committed in the same transaction as the
    // claim that references them, so a missing row is an integrity failure,
    // not a race. Failing the
    // retry keeps the claim re-enterable; provisioning without the bundle
    // would mint (or adopt) a session whose toolset the row misrepresents.
    logger.error('claimed cloud chat references a bundle that is not stored', {
      chatExternalId: claim.externalId,
      digest,
    });
    throw new Error(
      `capability bundle "${digest}" claimed by chat "${claim.externalId}" is not stored`,
    );
  }
  return { digest, payload: stored.bundle };
}

/**
 * The warnings a SETTLED chat's active bundle recorded, for the idempotent
 * replay of a create that already finished: the retry response must carry the
 * same `capabilityWarnings` the winning attempt's did, and that attempt's
 * resolver output lives on in the stored bundle payload. Advisory, unlike
 * `reloadClaimedCapabilityBundle`: nothing is being provisioned here, so a
 * missing stored row is logged as the integrity failure it is but does not
 * fail the replay of a create that already succeeded.
 */
async function settledChatCapabilityWarnings(
  chat: {
    externalId: string;
    activeCapabilityBundleDigest: string | null;
  },
  ownerUserId: number,
): Promise<string[] | undefined> {
  const digest = chat.activeCapabilityBundleDigest;
  if (digest === null) return undefined;
  const stored = await getCapabilityBundleByDigest(digest, prisma, {
    ownerUserId,
    chatExternalId: chat.externalId,
  });
  if (stored === null) {
    logger.error('settled cloud chat references a bundle that is not stored', {
      chatExternalId: chat.externalId,
      digest,
    });
    return undefined;
  }
  return stored.bundle.warnings;
}

export async function createChat(
  userId: number,
  workspaceExternalId: string,
  input: {
    /** Context for callers also reading defaults; provisioning itself always rechecks ownership. */
    requestContext?: Request;
    /**
     * Client-minted externalId to adopt: the optimistic chat-tab id, or the
     * New Task submission's claim, which the shell holds across that
     * submission's retries. Must be a uuid to be honoured.
     */
    externalId?: string;
    /**
     * Whether the creating principal is a guest (CAN-3026).
     *
     * Passed as a fact rather than as a resolved model id so the guest pin is
     * resolved inside the saga, below the settled-retry early return and across
     * the claim re-entry path. See the resolution site for why both matter.
     */
    ownerIsGuest?: boolean;
    /** Evaluated from the authenticated route identity in this request. */
    modelLibraryRequiresPurchase?: boolean;
    /** Verified owner email supplied by the authenticated create route. */
    billingOwnerEmail?: string;
    billingOwnerExternalId?: string;
    /** Owner already resolved for model policy (`resolvePolicyOwner`). */
    policyOwner?: VerifiedWorkOwner;
    title?: string;
    /** Opening turn posted immediately after the session starts. */
    prompt?: string;
    openingClientRequestId?: string;
    /**
     * Called once the chat exists: Core minted its session, or the create
     * found it already settled. Anything this create throws after it comes
     * from a chat that exists, which a retry with the same `externalId`
     * reaches again.
     */
    onEffect?: () => void;
    onOpeningTurnAccepted?: (input: {
      readonly chatExternalId: string;
      readonly coreAgentSessionId: string;
      readonly acceptedMessageId: string;
    }) => void | Promise<void>;
    modelDefinitionId?: string;
    modelSelectionMode?: 'auto';
    /**
     * Fresh-create rollout assertion, deferred below idempotent replay and
     * claim recovery so a flag transition cannot strand work already won.
     */
    assertAutoModelRoutingAvailable?: () => Promise<void>;
    resolveAutoModelDefinitionId?: () => Promise<string>;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    /** Refuse, before any row or session exists, rather than provision a v1 chat. */
    requireConversationV2?: boolean;
    /**
     * Refuse, before any row or session exists, rather than provision under
     * a generated id when the client-minted one is taken.
     */
    requireExternalId?: boolean;
    /** Set => create as a TAB of that task chat (same workspace). */
    taskChatExternalId?: string;
    /**
     * The worktree a repository project's new task runs in (REG-3022), by its
     * externalId. A tab inherits its task's worktree and may only repeat it.
     * Required for a repository task, refused for Cowork; a repository create
     * without one is refused, never sent to a project sandbox.
     */
    worktreeId?: string;
    sidebarItemGroupId?: string;
    /**
     * Key of the creating owner's request brand, recorded as the chat's
     * catalog brand on a fresh claim (REG-3042). The bundle resolved here is
     * built against the same brand.
     */
    catalogBrand?: string;
    /**
     * The agent-started chat's parent and depth, recorded on a fresh claim
     * only; a re-entered or settled claim keeps what its first attempt wrote.
     */
    agentLineage?: CloudChatAgentLineage;
    /**
     * Deferred resolver for the capability bundle to activate at session
     * start (REG-2782). Deliberately a thunk, not a resolved bundle:
     * resolving selections walks the catalog, so the saga invokes it only
     * AFTER ownership, capacity, and spend all pass — a rejected create must
     * not do that work. Resolution is READ-ONLY: the resolved bundle stays
     * in-memory until `provisionChat` persists it in the same transaction as
     * the chat-row claim, so a create that never claims a row never writes a
     * `capability_bundles` row either. Never invoked when re-entering an
     * existing claim (the claim's recorded digest wins; see
     * `reloadClaimedCapabilityBundle`) or when the retried create already
     * settled. Absent = default toolset, byte-identical behavior to before
     * bundles existed.
     */
    prepareCapabilityBundle?: () => Promise<SessionCapabilityBundle>;
    /**
     * The chat's own selection changes relative to the workspace defaults
     * (REG-3015), and the defaults revision its bundle was resolved against.
     * Recorded on a fresh claim only; a re-entered claim keeps what its first
     * attempt recorded, like its bundle digest. A fresh claim is refused with
     * `CloudWorkspaceDefaultsConflictError` (`changed`) when the workspace is
     * no longer at that revision, so the caller rebuilds from the new
     * defaults instead of opening the chat on the old ones.
     */
    pluginSelectionOverrides?: PluginSelectionOverrides;
    appliedDefaultsRevision?: number;
    /**
     * The organization defaults revision the create's bundle was resolved
     * against (CAN-6237). Not checked at the claim: a later change only makes
     * the chat rebuild on its first turn.
     */
    appliedOrganizationDefaultsRevision?: number | null;
    /**
     * Model id the calling route already ran through
     * `assertCoreModelAllowedForUser` IN THIS SAME REQUEST (wrapped so a
     * checked `undefined` — "run the persona default" — is distinguishable
     * from "nothing was checked"). Used only to skip the redundant policy
     * re-assertion on the CLAIM RE-ENTRY path, and only when the claim's
     * stored model id is exactly the one the route checked: the org policy is
     * per-request work the route's own assertion just answered. Catalog
     * membership is NOT covered by that policy-only assertion and is
     * re-validated on every attempt regardless (see
     * `assertCloudModelStillInCatalog`) — a stored model the catalog has since
     * dropped must fail the retry. A fresh create still takes the full
     * `assertCloudModelSelectableForUser` check.
     */
    policyAssertedModelDefinitionId?: {
      readonly id: string | undefined;
      /**
       * The concrete model id the route's assertion resolved and authorized:
       * `id` itself when explicit, else the cloud agent's default at
       * assertion time. What the skipped path pins into session start so
       * authorization and execution stay bound to one resolution.
       */
      readonly resolvedId: string | undefined;
    };
  },
): Promise<CreateChatResult> {
  // Ownership BEFORE the spend gate: `assertSpendableBalance` reads the balance
  // through `getSpendableBalance`, which applies on-demand grants and so
  // writes to the ledger. Checking it first let a request for someone else's
  // workspace mutate the caller's ledger and answer 402 where it owes a 404.
  // Provisioning must re-read mutable archival state independently of the
  // defaults lookup, even when both calls belong to the same HTTP request.
  const workspace = await getOwnedWorkspace(userId, workspaceExternalId);
  await assertCloudWorkOwner(userId, workspace.ownerOrganization);
  const workspaceOwner = verifiedWorkOwnerForWorkspace(
    workspace.ownerOrganization,
  );
  // A newly picked gateway model becomes its Core definition (CAN-5811).
  input = {
    ...input,
    modelDefinitionId: await resolveCloudGatewaySelection(
      {
        userId,
        owner: workspaceOwner,
        accountId: workspace.coreContextAccountId,
      },
      input.modelDefinitionId,
    ),
  };
  const policyOwner = Object.prototype.hasOwnProperty.call(input, 'policyOwner')
    ? input.policyOwner
    : workspaceOwner;
  // The tab's parent is the second half of authz, so it resolves before the
  // spend gate too — same reason: a 404 must not move the caller's ledger.
  const parent = await resolveTaskChatParent(
    userId,
    workspace,
    input.taskChatExternalId,
  );
  const taskChatExternalId = parent?.rootExternalId ?? null;
  // The execution binding (REG-3022), before anything below can read or
  // write: a repository chat runs in exactly one worktree (a tab inherits its
  // task's) and never on a project sandbox; a Cowork chat names none.
  const worktree = await resolveChatCreateWorktree(userId, workspace, {
    worktreeId: input.worktreeId,
    parent,
  });
  const worktreeTarget =
    worktree === null ? null : toOwnedChatWorktree(worktree);
  // Screen the client-minted optimistic tab id BEFORE either gate. Three
  // outcomes, and which one fires is what decides whether a retry costs a second
  // paid Core session — and, for the settled one, whether it costs anything at
  // all: that chat already exists, so gating it would answer a request that
  // provisions nothing with 429 or 402 and strand the client on a create it had
  // already paid for and won.
  let adoptedExternalId: string | undefined;
  let claim: ChatClaim | undefined;
  let claimBundleDigest: string | null = null;
  if (input.externalId && isUuid(input.externalId)) {
    const candidate = input.externalId.toLowerCase();
    const existing = await prisma.cloudChat.findUnique({
      where: { externalId: candidate },
      include: { catalogBrand: { select: { key: true } } },
    });
    // A retry answers for the worktree it was created in, never another.
    const sameWorktree =
      (existing?.cloudWorktreeId ?? null) === (worktree?.id ?? null);
    if (!existing) {
      adoptedExternalId = candidate;
    } else if (
      input.requireExternalId === true &&
      (existing.taskChatExternalId ?? null) !== taskChatExternalId
    ) {
      // Same project, another task: a strict create never answers with it.
      throw new CloudChatExternalIdTakenError();
    } else if (existing.workspaceId === workspace.id && !sameWorktree) {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    } else if (
      existing.workspaceId === workspace.id &&
      existing.provisioningState === 'READY'
    ) {
      // A retry of a create that already finished. Hand back the chat, with
      // the warnings its stored bundle recorded — the replay's resolver
      // never runs, and dropping them here silently un-degraded a response
      // functionally identical to the one the winning attempt sent. Only a
      // live one, though (CAN-2849): an archived chat is a conflict, and
      // minting a fresh id for it would bring back a task its archive does
      // not cover.
      input.onEffect?.();
      const settled = await readSettledChatForRetry(
        workspace.id,
        userId,
        existing.id,
      );
      const capabilityWarnings = await settledChatCapabilityWarnings(
        settled,
        userId,
      );
      await publishCloudChatCreated({
        ownerUserId: userId,
        workspaceExternalId: workspace.externalId,
        chatExternalId: settled.externalId,
      });
      return {
        chat: await withCapabilityDetail(
          userId,
          toChatSummary({ ...settled, worktree }),
          settled.catalogBrand?.key ?? null,
        ),
        ...(capabilityWarnings === undefined ? {} : { capabilityWarnings }),
      };
    } else if (
      existing.workspaceId === workspace.id &&
      existing.archivedAt === null
    ) {
      // A retry of a create that did NOT finish. Re-provision THIS row instead
      // of minting a second one: `startCoreSession` keys Core's idempotency on
      // the row's externalId, so if the earlier attempt did reach Core, Core
      // returns that same session rather than billing a new one. Generating a
      // fresh id here — the old behaviour — is exactly how an ambiguous failure
      // turned into two paid sessions.
      claim = {
        id: existing.id,
        externalId: existing.externalId,
        modelDefinitionId: existing.modelDefinitionId ?? undefined,
        modelSelectionMode:
          existing.modelSelectionMode === 'AUTO' ? 'auto' : 'manual',
        // The column is a plain string; screen it back into the vocabulary
        // Core accepts the same way the message routes do. A value that fails
        // the screen provisions as "unspecified" rather than crashing a retry
        // on a row a newer vocabulary wrote.
        //
        // The column's NULL deliberately collapses "omitted" and the explicit
        // reset (`null`) into one state, and this reconstruction maps both to
        // `undefined`. That is safe because the claim only ever replays a
        // session CREATE: a fresh session has no prior setting for `null` to
        // reset, so reset-at-create and omitted-at-create both land on the
        // persona default — and when the first attempt DID reach Core, the
        // shared idempotency key hands back that attempt's session, which
        // already carries whatever the original request sent. The concrete
        // `off` level is a real CoreThinkingLevel and round-trips verbatim.
        thinkingLevel: isCoreThinkingLevel(existing.thinkingLevel)
          ? existing.thinkingLevel
          : undefined,
        fastMode: existing.fastMode ?? undefined,
        protocolVersion: existing.protocolVersion === 2 ? 2 : 1,
        catalogBrand: existing.catalogBrand?.key ?? null,
        boundCoreSandboxId: existing.boundCoreSandboxId ?? null,
      };
      claimBundleDigest = existing.activeCapabilityBundleDigest ?? null;
    }
    // Taken by another workspace, or an unsettled row the reconciler retired
    // (archived, so its Core session is gone): fall through to a generated id
    // rather than 409ing, which would tell the caller the id exists somewhere.
    // The fresh claim still re-checks the task and project under the lock.
    if (
      input.requireExternalId === true &&
      adoptedExternalId === undefined &&
      claim === undefined
    )
      throw new CloudChatExternalIdTakenError();
  }

  // The worktree's state fence (REG-3022), once a retry has looked up its own
  // in-flight claim: a re-entered create whose first attempt is still running
  // rides that attempt's claim. Anything else is fenced here, before the
  // capacity read, the spend gate and bundle work, and again under the locks
  // when the row is claimed.
  const ridesOwnClaim =
    claim !== undefined &&
    worktree !== null &&
    (await hasUnsettledWorktreeExecution(
      worktree.id,
      'chat',
      claim.externalId,
    ));
  if (!ridesOwnClaim) {
    assertCloudExecutionTarget({ workspace, worktree: worktreeTarget });
  }

  if (
    claim === undefined &&
    input.modelSelectionMode === 'auto' &&
    input.assertAutoModelRoutingAvailable !== undefined
  ) {
    await input.assertAutoModelRoutingAvailable();
  }

  // Validate the model this attempt will actually run, after ownership but
  // before the ledger-writing gates. A re-entered claim uses its STORED model,
  // not the retry body's. Catalog membership applies even without an org
  // policy, so a crafted internal or inactive Core id cannot reach a fresh or
  // resumed session — and it is re-proved on EVERY attempt, because it is a
  // property of the catalog now, not of the catalog an earlier attempt saw.
  //
  // Only the org-policy assert is skippable, on the claim re-entry path, and
  // only when the id this retry provisions with is exactly the one the calling
  // route already asserted in this request (see
  // `policyAssertedModelDefinitionId`): re-proving the policy here repeated
  // two Core definition fetches and an enforced-settings read per create for
  // an answer the route just produced.
  //
  // The assertion also RESOLVES the model: when the request names none, the
  // authorized id is the agent default the (cache-backed) policy check looked
  // at, and `sessionModelDefinitionId` pins that exact id into session start
  // below. Binding authorization to execution this way is what keeps the
  // definition cache TTL from becoming a policy gap — Core can never
  // re-resolve a different default than the one that was authorized.
  // The GUEST allowlist is applied HERE, not in the calling route (CAN-3026
  // review). Two things follow from the placement, and both are the point:
  //
  //  1. It is BELOW the settled-`READY` early return above, so an idempotent
  //     retry of a create that already finished pays no Core snapshot and no
  //     catalog read, and — more importantly — cannot answer 503 during a
  //     transient guest-model gap for a chat that already exists. Resolving in
  //     the route meant every retry re-resolved a value it then discarded.
  //
  //  2. It covers the CLAIM RE-ENTRY path, which the route could not reach at
  //     all. A re-entered claim deliberately provisions with the ROW'S stored
  //     model rather than this request's, so a guest resuming an unsettled
  //     claim minted before this gate shipped — or one whose stored model is
  //     NULL, which means "Core picks the persona default", i.e. any model —
  //     would otherwise start an expensive first turn with the allowlist never
  //     consulted. A stored model that is still allowed is kept as-is, so a
  //     guest legitimately on `deepseek-v4-pro` is not migrated.
  const creationAccess = await cloudAccess(
    userId,
    input.ownerIsGuest === true,
    workspace.ownerOrganization,
    input.modelLibraryRequiresPurchase === undefined
      ? undefined
      : () => Promise.resolve(input.modelLibraryRequiresPurchase === true),
  );
  if (
    claim === undefined &&
    (input.modelDefinitionId !== undefined ||
      input.modelSelectionMode === 'auto')
  ) {
    await assertModelLibrarySelection(
      userId,
      input.ownerIsGuest === true,
      input.modelSelectionMode === 'auto' ? undefined : input.modelDefinitionId,
      creationAccess,
      workspaceOwner,
    );
  }
  // Retry claims keep their stored model and its strict validation below.
  const requestedModelDefinitionId = claim
    ? claim.modelDefinitionId
    : await requestedChatModelDefinitionId(
        userId,
        workspace,
        input,
        policyOwner,
        creationAccess,
      );
  let provisioningModelDefinitionId =
    creationAccess !== 'unlocked'
      ? await resolveGuestProvisioningModelDefinitionId(
          userId,
          requestedModelDefinitionId,
          verifiedWorkOwnerForWorkspace(workspace.ownerOrganization),
          workspace.coreContextAccountId,
        )
      : requestedModelDefinitionId;
  const routeAssertedModel = input.policyAssertedModelDefinitionId;
  let sessionModelDefinitionId: string | undefined;
  if (
    claim !== undefined &&
    routeAssertedModel !== undefined &&
    routeAssertedModel.id === provisioningModelDefinitionId
  ) {
    await assertCloudModelStillInCatalog(
      userId,
      provisioningModelDefinitionId,
      policyOwner,
      workspaceOwner,
    );
    sessionModelDefinitionId =
      provisioningModelDefinitionId ?? routeAssertedModel.resolvedId;
  } else {
    const authorizedModelDefinitionId = await measureCloudLatency(
      'create_final_policy',
      { workspaceId: workspace.externalId },
      () =>
        assertCloudModelSelectableForUser(
          userId,
          provisioningModelDefinitionId,
          policyOwner,
          workspaceOwner,
        ),
    );
    sessionModelDefinitionId =
      provisioningModelDefinitionId ?? authorizedModelDefinitionId;
  }

  // Past here the create really does provision, so the gates apply. Capacity
  // bound before the spend gate, for the same reason ownership is: the gate
  // writes, and a 429 must not move the caller's ledger.
  //
  // On the resume branch too: the read excludes this workspace, so a retry is
  // measured against the OTHER workspaces exactly as a fresh create is. A
  // worktree chat attaches to its worktree's existing sandbox and mints
  // nothing, so it has no capacity to check (REG-3022).
  if (worktree === null) {
    await measureCloudLatency(
      'create_capacity',
      { workspaceId: workspace.externalId },
      () => assertFreshSandboxBudget(userId, workspace),
    );
  }
  // Spend gate before any Core resource is provisioned — a chat whose first turn
  // cannot be paid for should never exist. A resume owes it too: it has yet to
  // mint its session, so it is still a create that will bill. Workspace
  // creation may reserve deferred capacity, but has no spend gate because an
  // empty deferred workspace spends nothing.
  await measureCloudLatency('create_spend_gate', {}, () =>
    assertCloudFunding({
      userId,
      ownerOrganization: workspace.ownerOrganization,
      need: modelFundingNeed(userId, async () => provisioningModelDefinitionId),
    }),
  );

  // Auto resolution sits behind ownership, capacity, and spend admission so a
  // rejected create cannot incur a Jev request. Re-entered claims retain the
  // concrete model recorded by the first attempt and never route twice.
  if (claim === undefined && input.resolveAutoModelDefinitionId !== undefined) {
    provisioningModelDefinitionId = await measureCloudLatency(
      'create_auto_model_routing',
      { workspaceId: workspace.externalId },
      input.resolveAutoModelDefinitionId,
    );
    sessionModelDefinitionId = await assertCloudModelSelectableForUser(
      userId,
      provisioningModelDefinitionId,
      policyOwner,
      workspaceOwner,
    );
  }
  // A rejected request is not a new chat: choose its protocol only after
  // ownership, model policy, capacity, and spend admission all pass. An
  // unsettled retry skips evaluation and keeps the value claimed on its row.
  const protocolVersion = claim
    ? claim.protocolVersion
    : await selectNewChatProtocolVersion(workspace.coreContextAccountId);
  if (input.requireConversationV2 === true && protocolVersion !== 2) {
    throw new CloudConversationV2UnavailableError();
  }

  // Capability bundle work sits BEHIND every gate above: the resolver reads
  // the catalog, so it runs only for a create that authorization, capacity,
  // and spend have all admitted — for the same reason ownership precedes the
  // ledger-writing spend gate. Resolution here is in-memory only; the
  // `capability_bundles` row is written by `provisionChat`, atomically with
  // the chat-row claim, so a create that loses the claim persists nothing. A
  // re-entered claim never re-resolves: its externalId is Core's idempotency
  // key, so any session an earlier attempt minted carries the bundle the row
  // recorded at claim time, and re-deriving from THIS request's selections
  // could stamp a digest that session does not have. The recorded digest is
  // reloaded instead, keeping the retry deterministic.
  const resolvedCapabilityBundle = claim
    ? await reloadClaimedCapabilityBundle(claim, claimBundleDigest, userId)
    : await measureCloudLatency(
        'create_bundle',
        { workspaceId: workspace.externalId },
        async () => input.prepareCapabilityBundle?.(),
      );
  // A fresh claim is the only point at which the selected digest is still
  // mutable. Sync before persisting that claim so a blob failure can strip and
  // re-digest affected trees while the row, response warnings, and Core all
  // agree on the degraded bundle. Re-entered claims were already synced before
  // their first insert and must retain their recorded digest for Core's
  // session-create idempotency contract.
  const capabilityBundle =
    resolvedCapabilityBundle === undefined || claim !== undefined
      ? resolvedCapabilityBundle
      : await measureCloudLatency(
          'create_blob_sync',
          { workspaceId: workspace.externalId },
          () =>
            syncCapabilityBundleBlobs(
              workspace.coreContextAccountId,
              resolvedCapabilityBundle,
            ),
        );
  const openingClientRequestId = input.prompt?.trim()
    ? (input.openingClientRequestId ?? randomUUID())
    : undefined;
  // The worktree execution claim the row claim admits (REG-3022) is settled
  // here, whatever happens inside the saga.
  const execution: ChatExecutionHolder = { scope: null };
  const provisionInput: Parameters<typeof provisionChat>[1] = {
    worktree,
    execution,
    claim,
    externalId: adoptedExternalId,
    // Untitled on purpose when the caller supplies neither a title nor an
    // opening prompt: `null` is what `nameChatFromPrompt` looks for, and it is
    // what lets the first turn name the chat. The sidebar renders its own
    // placeholder for a null title, so nothing shows up blank.
    title:
      input.title?.trim() ||
      (input.prompt === undefined ? null : deriveChatTitle(input.prompt)),
    prompt: input.prompt,
    openingClientRequestId,
    onEffect: input.onEffect,
    onOpeningTurnAccepted: input.onOpeningTurnAccepted,
    billingOwnerEmail: input.billingOwnerEmail,
    billingOwnerExternalId: input.billingOwnerExternalId,
    // The model this create actually provisions with, NOT the request body's
    // (CAN-3026 review round 2). For a guest those differ — the allowlist gate
    // above may have replaced the requested (or absent) id — and persisting the
    // request's value would store a model the chat will never run, which
    // `toChatSummary` then renders. That is the same "summary naming a model
    // the chat will never run" defect `forkCloudChat` was fixed for. Today the
    // sole caller already forces `modelDefinitionId: undefined` for guests, so
    // this is belt-and-braces; persisting the provisioned id makes the
    // invariant structural instead of dependent on that caller.
    modelDefinitionId: provisioningModelDefinitionId,
    modelSelectionMode:
      claim?.modelSelectionMode === 'auto' ||
      input.modelSelectionMode === 'auto'
        ? 'auto'
        : 'manual',
    sessionModelDefinitionId,
    thinkingLevel: input.thinkingLevel,
    fastMode: input.fastMode,
    protocolVersion,
    taskChatExternalId,
    sidebarItemGroupId: input.sidebarItemGroupId,
    capabilityBundle,
    // Never expose an unsynchronized tree digest as pending during a rolling
    // deploy: an older sender could otherwise attach and promote it without
    // performing the blob handshake. A degraded create uses its executable
    // tree-stripped bundle and can be explicitly restaged later.
    pendingCapabilityBundle: undefined,
    ...(input.pluginSelectionOverrides === undefined
      ? {}
      : { pluginSelectionOverrides: input.pluginSelectionOverrides }),
    ...(input.appliedDefaultsRevision === undefined
      ? {}
      : { appliedDefaultsRevision: input.appliedDefaultsRevision }),
    ...(input.appliedOrganizationDefaultsRevision === undefined
      ? {}
      : {
          appliedOrganizationDefaultsRevision:
            input.appliedOrganizationDefaultsRevision,
        }),
    ...(input.catalogBrand === undefined
      ? {}
      : { catalogBrand: input.catalogBrand }),
    ...(input.agentLineage === undefined
      ? {}
      : { agentLineage: input.agentLineage }),
    userId,
  };
  let provisioned: ProvisionedChat;
  try {
    provisioned = await provisionChat(workspace, provisionInput);
  } finally {
    await execution.scope?.settle();
  }
  const { summary, catalogBrand } = provisioned;
  await publishCloudChatCreated({
    ownerUserId: userId,
    workspaceExternalId: workspace.externalId,
    chatExternalId: summary.externalId,
  });
  // One source for BOTH the fresh and the re-entered path: the fresh bundle's
  // payload carries the resolver's warnings verbatim, and the reloaded one
  // carries the same array the FIRST attempt resolved — which also covers a
  // re-entry that lost its reclaim to a settled winner, since that row shares
  // this claim's digest (never re-stamped).
  return {
    // Projected for the brand the chat stored, which is null when the
    // request's brand has no row, as every later projection does.
    chat: await withCapabilityDetail(userId, summary, catalogBrand),
    ...(capabilityBundle === undefined
      ? {}
      : { capabilityWarnings: capabilityBundle.payload.warnings }),
  };
}

/**
 * `createChat`'s input, `worktreeId` included (REG-3022): what a worktree's
 * first chat is created from, persisted with the worktree's create intent.
 */
export type CreateCloudChatInput = Parameters<typeof createChat>[2];

/**
 * Resolve a chat by public id, enforcing ownership through its workspace.
 * Returns null (→ 404) when the chat does not exist, belongs to another user, is
 * archived (directly or through its workspace), or has not settled — an
 * unsettled row has no Core session to serve the request from, so it is
 * indistinguishable from one that was never created.
 *
 * This is the ACCESS gate for every Core-addressing route (messages, event
 * stream, artifacts, blobs, cancel), so it applies exactly the rejections
 * `getOwnedChatRow` applies to the write paths. Archival revokes access: it is
 * what makes the soft delete a delete as far as a client still holding the
 * externalId is concerned. It settles no debt (`runCloudUsageSweep` keeps
 * reconciling the retained Core session) and releases no resource (the
 * workspace sandbox is still held), which those two call sites own.
 *
 * `include` rather than `select` is load-bearing here: it is what puts
 * `archivedAt` on both rows in the first place.
 */
/** The owning account's user, as owner identity and flag evaluation read it. */
export const CLOUD_OWNER_ACCOUNT_INCLUDE = {
  user: {
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      role: true,
      isAnonymous: true,
      // personal-org-memberships: authorization -- Execution reads the authoritative workspace owner authorization memberships.
      organizationUsers: {
        select: {
          organizationId: true,
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        select: {
          organizationTeamId: true,
          organizationTeam: {
            select: { organizationId: true, externalId: true },
          },
        },
      },
    },
  },
} as const satisfies Prisma.CloudAccountInclude;

type CloudOwnerAccount = Prisma.CloudAccountGetPayload<{
  include: typeof CLOUD_OWNER_ACCOUNT_INCLUDE;
}>;

/**
 * A cloud account's Core context account and owner identity: what a chat's
 * Core reads address and its feature flags evaluate for.
 */
export function cloudOwnerIdentity(
  account: CloudOwnerAccount,
): Pick<OwnedChat, 'accountId' | 'userId' | 'ownerRoutingUser'> {
  const context = projectUserOrganizationContext(account.user);
  return {
    accountId: account.coreContextAccountId,
    userId: account.userId,
    ...(typeof account.user.email === 'string'
      ? {
          ownerRoutingUser: {
            id: account.user.id,
            externalId: account.user.externalId,
            email: account.user.email,
            name: account.user.name,
            role: account.user.role,
            personalOrganizationExternalId:
              context.personalOrganizationExternalId,
            organizationExternalIds: context.organizationExternalIds,
            organizationTeamExternalIds: context.organizationTeamExternalIds,
          },
        }
      : {}),
  };
}

export async function getOwnedChat(
  userId: number,
  chatExternalId: string,
): Promise<OwnedChat | null> {
  if (!isUuid(chatExternalId)) return null;
  const chat = await prisma.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    include: {
      workspace: {
        include: {
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { include: CLOUD_OWNER_ACCOUNT_INCLUDE },
        },
      },
      capabilityBundleDeliveryLease: {
        select: {
          leaseId: true,
          clientRequestId: true,
          deliveredDigest: true,
          acceptanceUnknownAt: true,
        },
      },
      catalogBrand: { select: { key: true } },
      // The worktree a repository chat runs in (REG-3022).
      cloudWorktree: { select: CHAT_WORKTREE_SELECT },
    },
  });
  if (!chat) return null;
  // Prisma reads each included relation in its own query, outside a
  // transaction, so a cascade delete between them can leave a required
  // relation null: such a chat is gone (CAN-10279).
  const workspace: typeof chat.workspace | null = chat.workspace;
  const account: typeof chat.workspace.account | null =
    workspace?.account ?? null;
  const owner: typeof chat.workspace.account.user | null =
    account?.user ?? null;
  if (owner === null || account?.userId !== userId) return null;
  if (
    chat.archivedAt !== null ||
    chat.purgedAt != null ||
    chat.workspace.archivedAt !== null
  ) {
    return null;
  }
  if (chat.provisioningState !== 'READY') return null;
  // A repository chat is reachable through its worktree, whatever that
  // worktree's state: an archived or recovering worktree keeps serving the
  // transcript, and only execution is refused (`assertCloudExecutionTarget`).
  // A repository chat bound to no worktree, to one outside its project, or
  // to a purged one is unusable, so Core-addressing routes fail closed on it
  // exactly as for a chat the caller cannot see.
  const worktreeRow = chat.cloudWorktree ?? null;
  if (
    worktreeRow !== null &&
    (worktreeRow.cloudWorkspaceId !== chat.workspaceId ||
      worktreeRow.purgedAt !== null)
  ) {
    return null;
  }
  if (chat.workspace.executionKind === 'REPOSITORY' && worktreeRow === null) {
    return null;
  }
  const worktree =
    worktreeRow === null ? null : toOwnedChatWorktree(worktreeRow);
  const boundCoreSandboxId = chat.boundCoreSandboxId ?? null;
  const ownerOrganizationContext = projectUserOrganizationContext(
    chat.workspace.account.user,
  );
  // Only an organization's workspace reads its layer (CAN-6237).
  const organizationDefaults = await readOrganizationCapabilityLayer(
    chat.workspace.ownerOrganization ?? null,
  );
  const workspaceOwnDefaultPluginSelections = storedPluginSelections(
    chat.workspace.externalId,
    chat.workspace.defaultPluginSelections ?? null,
  );
  return {
    chatId: chat.externalId,
    workspaceId: chat.workspace.externalId,
    taskId: chat.taskChatExternalId ?? chat.externalId,
    workspaceCoreSandboxId: chat.workspace.coreSandboxId,
    workspaceExecutionKind: chat.workspace.executionKind,
    worktree,
    boundCoreSandboxId,
    sandboxBinding: chatSandboxBinding({
      executionKind: chat.workspace.executionKind ?? 'COWORK',
      workspaceCoreSandboxId: chat.workspace.coreSandboxId,
      worktree,
      boundCoreSandboxId,
    }),
    ...(chat.title === undefined ? {} : { title: chat.title }),
    titleGeneration: chat.titleGeneration,
    coreAgentSessionId: chat.coreAgentSessionId,
    protocolVersion: chat.protocolVersion,
    continuedFromCoreSessionId: chat.continuedFromCoreSessionId,
    streamAfter: chat.streamAfter,
    modelDefinitionId: chat.modelDefinitionId,
    ...(chat.modelSelectionMode === 'AUTO'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    thinkingLevel: chat.thinkingLevel,
    ...(chat.fastMode === null ? {} : { fastMode: chat.fastMode }),
    ...cloudOwnerIdentity(chat.workspace.account),
    ownerIsGuest: chat.workspace.account.user.isAnonymous,
    resolveModelLibraryAccess: (() => {
      const resolve = createModelLibraryAccessResolver(
        { id: userId, isGuest: chat.workspace.account.user.isAnonymous },
        () =>
          isModelLibraryRequiresPurchaseForBrowserUser(
            chat.workspace.account.user,
          ),
      );
      let pending: Promise<ModelLibraryAccess> | undefined;
      return () =>
        (pending ??= (async () => {
          await assertCloudWorkOwner(
            ownerOrganizationContext,
            chat.workspace.ownerOrganization ?? null,
          );
          return resolve(
            verifiedWorkOwnerForWorkspace(chat.workspace.ownerOrganization),
          );
        })());
    })(),
    workspaceDefaultAgentInstructions: chat.workspace.defaultAgentInstructions,
    workspaceOwnerOrganizationId: chat.workspace.ownerOrganizationId,
    workspaceOwnerOrganization: chat.workspace.ownerOrganization ?? null,
    workspaceDefaultPluginSelections: chatDefaultPluginSelections(
      workspaceOwnDefaultPluginSelections,
      organizationDefaults,
    ),
    workspaceDefaultPluginSelectionsRevision:
      chat.workspace.defaultPluginSelectionsRevision ?? 0,
    workspaceOwnDefaultPluginSelections,
    workspaceMcpScopeFills: chat.workspace.mcpScopeFills,
    organizationDefaults,
    // An organization ref the layer no longer holds leaves the chat's own
    // additions too, so a pick does not outlive its removal (CAN-6240).
    pluginSelectionOverrides: withOnlyAllowedOrganizationOverrides(
      parsePluginSelectionOverrides(chat.pluginSelectionOverrides),
      organizationDefaults,
    ),
    appliedDefaultsRevision: chat.appliedDefaultsRevision ?? 0,
    appliedOrganizationDefaultsRevision:
      chat.appliedOrganizationDefaultsRevision ?? null,
    syncedCapabilityBundleDigest: chat.syncedCapabilityBundleDigest,
    activeCapabilityBundleDigest: chat.activeCapabilityBundleDigest,
    pendingCapabilityBundleDigest: chat.pendingCapabilityBundleDigest,
    retryCapabilityBundleDigest: chat.retryCapabilityBundleDigest,
    pendingCapabilityBundleRetry: chat.pendingCapabilityBundleRetry,
    capabilityDeliveryAcceptanceUnknown: Boolean(
      chat.capabilityBundleDeliveryLease?.acceptanceUnknownAt,
    ),
    ...(chat.capabilityBundleDeliveryLease?.acceptanceUnknownAt !== null &&
    chat.capabilityBundleDeliveryLease?.acceptanceUnknownAt !== undefined &&
    chat.capabilityBundleDeliveryLease.clientRequestId !== null &&
    chat.capabilityBundleDeliveryLease.deliveredDigest !== null
      ? {
          capabilityDeliveryEvidence: {
            leaseId: chat.capabilityBundleDeliveryLease.leaseId,
            clientRequestId: chat.capabilityBundleDeliveryLease.clientRequestId,
            deliveredDigest: chat.capabilityBundleDeliveryLease.deliveredDigest,
          },
        }
      : {}),
    capabilityBundleStateVersion: chat.capabilityBundleStateVersion,
    catalogBrand: chat.catalogBrand?.key ?? null,
  };
}

/** The id of the brand row keyed `key`, or null when there is none. */
async function catalogBrandIdOf(key: string): Promise<number | null> {
  const brand = await prisma.brand.findUnique({
    where: { key },
    select: { id: true },
  });
  return brand?.id ?? null;
}

/** Version-guarded backfill attempts before {@link adoptChatCatalogBrand} stops. */
const CATALOG_BRAND_ADOPT_MAX_ATTEMPTS = 3;

/**
 * Give a chat without a catalog brand its OWNER's request brand (REG-3042),
 * on the owner's own turn or capability save. Only owner paths call this: a
 * shared chat's recipient never chooses the brand. Guarded on the
 * capability-state version like every other capability-state write, and
 * advancing it, so a bundle decided under the old state cannot be staged as
 * if the brand had always been set. A conflict re-reads the chat and
 * continues from it: a brand another writer set wins. A brand with no row
 * leaves the chat as it is; its builds keep falling back to the request.
 */
export async function adoptChatCatalogBrand(
  chat: OwnedChat,
  brandKey: string,
): Promise<OwnedChat> {
  if ((chat.catalogBrand ?? null) !== null) return chat;
  const brandId = await catalogBrandIdOf(brandKey);
  if (brandId === null) return chat;
  let current = chat;
  for (let attempt = 0; attempt < CATALOG_BRAND_ADOPT_MAX_ATTEMPTS; attempt++) {
    const applied = await prisma.cloudChat.updateMany({
      where: {
        externalId: current.chatId,
        capabilityBundleStateVersion: current.capabilityBundleStateVersion,
        catalogBrandId: null,
        // The same freeze `transitionChatCapabilityState` honors: a handoff
        // whose acceptance is unknown pins the state until it settles.
        OR: [
          { capabilityBundleDeliveryLease: { is: null } },
          {
            capabilityBundleDeliveryLease: {
              is: { acceptanceUnknownAt: null },
            },
          },
        ],
      },
      data: {
        catalogBrandId: brandId,
        capabilityBundleStateVersion: { increment: 1 },
      },
    });
    if (applied.count > 0)
      return {
        ...current,
        catalogBrand: brandKey,
        capabilityBundleStateVersion: current.capabilityBundleStateVersion + 1,
      };
    const fresh = await getOwnedChat(current.userId, current.chatId);
    if (fresh === null) return current;
    if ((fresh.catalogBrand ?? null) !== null) return fresh;
    current = fresh;
  }
  return current;
}

async function persistStreamAfter(
  chatExternalId: string,
  streamAfter: string | undefined,
): Promise<boolean> {
  // An omitted cursor means Core opened no new boundary, not that the chat has
  // none: overwriting the stored one with null is what makes a later reload
  // bootstrap answer `livenessUnknown` instead of resuming the live stream.
  if (streamAfter === undefined) return true;
  try {
    await prisma.cloudChat.update({
      where: { externalId: chatExternalId },
      data: { streamAfter },
    });
    return true;
  } catch (error) {
    // Core has accepted and is billing the turn. Failing the response here
    // would invite a duplicate paid send; keep the live response usable and
    // make the degraded reload path observable.
    logger.warn('cloud stream cursor not persisted', {
      chatExternalId,
      streamAfter,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Whether Core definitively did not take a turn's post: it was never sent,
 * the chat's send fence refused it, or Core refused it outright. A timeout,
 * a transport failure, a 5xx or any other refusal may still have landed.
 */
function corePostNotAccepted(error: unknown, postAttempted: boolean): boolean {
  return (
    !postAttempted ||
    // The send fence refused it before Core was called (CAN-6332).
    isChatSendFenceRefusal(error) ||
    (error instanceof CoreApiError &&
      error.status === 409 &&
      (error.code === 'AGENT_SESSION_ALREADY_TERMINAL' ||
        // Core emits the KEY spelling; retain the legacy code during rollout.
        error.code === 'IDEMPOTENCY_KEY_CONFLICT' ||
        error.code === 'IDEMPOTENCY_CONFLICT' ||
        // Core refused a superseded command (CAN-6856).
        error.code === 'CONVERSATION_COMMAND_FENCED'))
  );
}

async function releaseCapabilityDeliveryBestEffort(
  lease: CapabilityBundleDeliveryLease,
): Promise<void> {
  try {
    await releaseCapabilityBundleDelivery(lease);
  } catch (error) {
    logger.warn('capability bundle delivery lease not released', {
      chatExternalId: lease.chatExternalId,
      leaseId: lease.leaseId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Rebuild the response for a turn Core has already canonically accepted.
 *
 * A browser that retried a send (network blip, tab reload) hands back the same
 * `clientRequestId`. Core replays it for free, but a bundle-bearing request is
 * fingerprinted WITH its bundle, so the retry must carry the exact digest the
 * original send delivered — hence the replay receipt. Returns undefined when
 * there is nothing to replay, and the caller falls through to a normal send.
 */
interface PostTurnReceipt {
  readonly message: { readonly id: string };
  readonly replayed: boolean;
  readonly resumed?: boolean;
  readonly streamAfter?: string;
}

type PostTurnResult<TResult extends PostTurnReceipt> = TResult & {
  capabilityBundles?: CapabilityBundleSessionState;
  capabilityBundleStateVersion?: number;
  capabilitySelections?: RemoteControlChatTabPluginSelections;
  inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  capabilityDefaultsRevision?: string;
  capabilityUnavailable?: CapabilityUnavailable[];
  warnings?: string[];
};

type PostTurnCore<TResult extends PostTurnReceipt> = (
  input: PostMessageInput,
  options?: { readonly signal?: AbortSignal },
) => Promise<TResult>;

interface PostTurnOptions<TResult extends PostTurnReceipt> {
  /**
   * The model this send carries. A replay passes the model Core already ran
   * the accepted turn on, when the transcript shows one, and posts that model
   * whatever this returns: Core fingerprints it.
   */
  readonly resolveModelDefinitionId?: (
    acceptedModelDefinitionId?: string,
  ) => Promise<string | undefined>;
  readonly after?: (callback: () => Promise<void>) => void;
  /**
   * The send's model, thinking and fast mode apply to its turn only and are
   * never saved as the chat's settings: a cloud run's message (CAN-6857),
   * as desktop applies a pipeline's per-message settings.
   */
  readonly keepChatSettings?: boolean;
  readonly postMessage?: PostTurnCore<TResult>;
  readonly acceptedRetry?: { readonly isLatest: boolean };
  /**
   * Called once Core accepted the turn (or replayed one it had accepted).
   * Anything thrown after it comes from a turn that was delivered.
   */
  readonly onEffect?: () => void;
  /** Aborts the turn's Core post; an aborted post may still have landed. */
  readonly signal?: AbortSignal;
  /**
   * A scheduled run's turn that leaves out accounts an "All projects" fill
   * added (CAN-10104): it runs on exactly the capability state its reconcile
   * read. A staged bundle that can't be loaded refuses it instead of sending
   * it without one, and with nothing staged a fence holds every other
   * handoff off until Core has taken the message, so Core's admission
   * snapshot is the bundle the reconcile checked.
   */
  readonly holdCapabilityState?: boolean;
}

function coreRequestOptions(
  signal: AbortSignal | undefined,
): { readonly signal: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal };
}

/**
 * The model Core ran the accepted turn at `acceptedIndex` on, read from that
 * turn's first answer. Absent until the turn has an answer, and never borrowed
 * from a later user turn's answer. Core answers on the model definition a send
 * names, so this is the id the send's fingerprint holds (the same reading
 * `latestAnsweredModelDefinitionId` relies on).
 */
function acceptedTurnModelDefinitionId(
  messages: readonly CoreMessage[],
  acceptedIndex: number,
): string | undefined {
  for (const message of messages.slice(acceptedIndex + 1)) {
    if (message.role === 'USER') return undefined;
    if (message.role === 'ASSISTANT' && message.model?.id) {
      return message.model.id;
    }
  }
  return undefined;
}

async function replayAcceptedTurn<TResult extends PostTurnReceipt>(
  chat: OwnedChat,
  input: PostMessageInput,
  options: PostTurnOptions<TResult> | undefined,
  postMessage: PostTurnCore<TResult>,
  resolveReplayInput: (
    acceptedModelDefinitionId: string | undefined,
  ) => Promise<PostMessageInput>,
): Promise<PostTurnResult<TResult> | undefined> {
  if (input.clientRequestId === undefined) return undefined;
  let isLatestTurn = options?.acceptedRetry?.isLatest ?? false;
  // Set when this replay found its turn in the transcript; an accepted retry
  // arrives with its model already resolved.
  let replayModel: { readonly accepted: string | undefined } | undefined;
  // The sender as Core accepted it; see `replayedCoreSender`.
  let replaySender: PostMessageInput['sender'];
  if (options?.acceptedRetry === undefined) {
    let messages: readonly CoreMessage[];
    try {
      messages = await getCoreFacade().listMessages(
        chat.accountId,
        chat.coreAgentSessionId,
      );
    } catch {
      return undefined;
    }
    const acceptedIndex = messages.findIndex(
      (message) => message.clientRequestId === input.clientRequestId,
    );
    if (acceptedIndex === -1) return undefined;
    isLatestTurn = !messages
      .slice(acceptedIndex + 1)
      .some((message) => message.role === 'USER');
    replayModel = {
      accepted: acceptedTurnModelDefinitionId(messages, acceptedIndex),
    };
    replaySender =
      input.sender === undefined
        ? undefined
        : replayedCoreSender(input.sender, messages[acceptedIndex]?.agentSent);
  }
  // A `clientRequestId` can name a turn from far back in the transcript. Only
  // the newest user turn may write chat-wide state: replaying an older one and
  // persisting its cursor or its model/thinking/fast-mode values would drag the
  // chat backwards to settings the user has since changed.
  let capabilityBundle: SessionCapabilityBundle | undefined;
  // Only the lease this very request anchored may be replayed from and settled.
  // An unresolved lease belonging to a DIFFERENT send stays untouched for its
  // own retry (or admin reconciliation) — borrowing its digest would re-post a
  // bundle this request never carried and promote it on acceptance. This
  // request then falls back to its own receipt, which is exact.
  const unresolvedDelivery = chat.capabilityDeliveryEvidence;
  const evidence =
    unresolvedDelivery?.clientRequestId === input.clientRequestId
      ? unresolvedDelivery
      : undefined;
  // An unknown acceptance with no attributable lease (a pre-receipt row, or one
  // claimed before its handoff was recorded) still blocks: there is no way to
  // tell whether it was this send's, so guessing could replay the wrong body.
  if (
    chat.capabilityDeliveryAcceptanceUnknown &&
    unresolvedDelivery === undefined
  ) {
    return undefined;
  }
  const replayDigest =
    evidence?.deliveredDigest ??
    (await getCapabilityBundleReplayDigest(chat.chatId, input.clientRequestId));
  if (replayDigest !== undefined) {
    const stored = await getCapabilityBundleByDigest(replayDigest, prisma, {
      ownerUserId: chat.userId,
      chatExternalId: chat.chatId,
    });
    if (stored === null) throw new CloudCapabilityDeliveryBusyError();
    const replayBundle = { digest: replayDigest, payload: stored.bundle };
    capabilityBundle =
      chat.syncedCapabilityBundleDigest === replayDigest
        ? replayBundle
        : await syncCapabilityBundleBlobs(chat.accountId, replayBundle);
    if (capabilityBundle.digest !== replayDigest) {
      throw new CloudCapabilityDeliveryBusyError();
    }
  }

  // Core fingerprints the model with the rest of the payload, so the replay
  // must carry the one the original send did. The model the turn ran on is
  // that one even when the chat's selection has moved since. A turn with no
  // answer yet re-resolves it the way its send did, so a selection refused
  // since then refuses the retry, as it did before the purchase gate.
  if (replayModel !== undefined) {
    input = await resolveReplayInput(replayModel.accepted);
  }
  if (replaySender !== undefined) input = { ...input, sender: replaySender };
  let result: TResult;
  try {
    result = await postMessage(
      { ...input, capabilityBundle },
      coreRequestOptions(options?.signal),
    );
  } catch (error) {
    if (
      replayModel !== undefined &&
      error instanceof CoreApiError &&
      error.status === 409
    ) {
      logger.warn('cloud turn replay refused by Core', {
        chatExternalId: chat.chatId,
        acceptedModelDefinitionId: replayModel.accepted ?? null,
        postedModelDefinitionId: input.modelDefinitionId ?? null,
      });
    }
    throw error;
  }
  if (!result.replayed) {
    throw new CoreApiError(
      502,
      'agentic-core did not replay a canonically accepted clientRequestId',
    );
  }
  options?.onEffect?.();
  if (isLatestTurn) {
    await persistAcceptedTurn(chat, input, result, options);
  }
  // A historical turn's cursor names a stream that closed turns ago; handing it
  // back would have the client attach there instead of to whatever is live now.
  // Answer with the chat-wide cursor, and with none at all when the chat has
  // none — an absent cursor already reads as "nothing to attach to".
  const replayResult = isLatestTurn
    ? result
    : {
        ...result,
        streamAfter: chat.streamAfter || undefined,
      };
  if (capabilityBundle === undefined) return replayResult;
  if (evidence === undefined) {
    // Replayed from the receipt, so the delivery already resolved and the chat
    // snapshot IS the committed state. Answer with it on the same terms the
    // live-lease path does, or the retrying client is left without the
    // capability state its lost first response carried.
    return {
      ...replayResult,
      ...(await committedCapabilityResponse(
        chat,
        {
          capabilityBundles: sessionStateOf({
            activeDigest: chat.activeCapabilityBundleDigest,
            pendingDigest: chat.pendingCapabilityBundleDigest,
          }),
          capabilityBundleStateVersion: chat.capabilityBundleStateVersion,
        },
        capabilityBundle,
      )),
    };
  }

  // Same trade the first-attempt path makes: Core has replayed and settled the
  // turn, so an unresolvable lease costs the client its committed capability
  // fields, never the message it already paid for.
  let committed: CommittedCapabilityState;
  try {
    const resolved = await resolveCapabilityBundleDelivery(
      evidence.leaseId,
      capabilityBundle.digest,
      'accepted',
    );
    committed = {
      capabilityBundles: sessionStateOf({
        activeDigest: resolved.activeDigest,
        pendingDigest: resolved.pendingDigest,
      }),
      capabilityBundleStateVersion: resolved.stateVersion,
    };
  } catch (error) {
    logger.warn('cloud capability delivery resolve failed after replay', {
      chatExternalId: chat.chatId,
      leaseId: evidence.leaseId,
      digest: capabilityBundle.digest,
      error: error instanceof Error ? error.message : String(error),
    });
    return replayResult;
  }
  return {
    ...replayResult,
    ...(await committedCapabilityResponse(chat, committed, capabilityBundle)),
  };
}

/**
 * The committed capability state plus the details for the digest it names, in
 * the shape every accepted turn that delivered `capabilityBundle` answers
 * with. The details come from the bundle in hand when it is the named one.
 */
async function committedCapabilityResponse(
  chat: OwnedChat,
  committed: CommittedCapabilityState,
  capabilityBundle: SessionCapabilityBundle,
): Promise<
  CommittedCapabilityState & {
    capabilitySelections?: RemoteControlChatTabPluginSelections;
    inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
    capabilityDefaultsRevision?: string;
    capabilityUnavailable?: CapabilityUnavailable[];
    warnings?: string[];
  }
> {
  const namedDigest =
    committed.capabilityBundles.pendingBundle?.digest ??
    committed.capabilityBundles.activeBundle?.digest;
  const details = await capabilityDetailsForDigest(namedDigest, {
    digest: capabilityBundle.digest,
    bundle: capabilityBundle.payload,
  });
  return {
    ...committed,
    ...capabilityDetailFields(
      details === undefined
        ? undefined
        : capabilityDetailsForChat(details, chat.catalogBrand),
    ),
    ...(details !== undefined && namedDigest === capabilityBundle.digest
      ? inheritedSelectionFields(chat, details.selections)
      : {}),
  };
}

/**
 * The part of `selections`, the bundle `chat` delivered, that its workspace
 * defaults supply (REG-3015), on the terms the capabilities PUT reports it:
 * only when the workspace has defaults and `chat` is not behind them, so they
 * are the ones the bundle was built from. Not behind, the answer also names
 * those defaults' stamp, as a save's does (CAN-9977).
 */
function inheritedSelectionFields(
  chat: OwnedChat,
  selections: RemoteControlChatTabPluginSelections,
): {
  inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  capabilityDefaultsRevision?: string;
} {
  const defaults = chat.workspaceDefaultPluginSelections ?? null;
  if (
    (chat.appliedDefaultsRevision ?? 0) <
      (chat.workspaceDefaultPluginSelectionsRevision ?? 0) ||
    organizationDefaultsBehind(
      chat.appliedOrganizationDefaultsRevision,
      chat.organizationDefaults?.revision,
    )
  ) {
    return {};
  }
  const stamp = {
    capabilityDefaultsRevision: pluginDefaultsRevision(
      chat.workspaceDefaultPluginSelectionsRevision ?? 0,
      chat.organizationDefaults,
    ),
  };
  if (isEmptyPluginSelection(defaults)) return stamp;
  return {
    ...stamp,
    inheritedCapabilitySelections: inheritedPluginSelections(
      defaults,
      chat.pluginSelectionOverrides ??
        legacyChatPluginSelectionOverrides(
          selections,
          workspaceOwnDefaultsOf(chat),
          chat.organizationDefaults,
        ),
    ),
  };
}

/**
 * Settle the sticky per-chat overrides a replayed turn carried. Core has
 * accepted and is billing it, so every write here stays non-fatal for the same
 * reason the normal send path swallows them.
 */
async function persistAcceptedTurnSettings(
  chat: OwnedChat,
  input: {
    readonly modelDefinitionId?: string;
    readonly thinkingLevel?: CoreThinkingUpdate;
    readonly fastMode?: boolean;
  },
): Promise<void> {
  if (
    input.modelDefinitionId &&
    input.modelDefinitionId !== chat.modelDefinitionId
  ) {
    try {
      await prisma.cloudChat.updateMany({
        where: {
          externalId: chat.chatId,
          modelDefinitionId: chat.modelDefinitionId ?? null,
        },
        data: { modelDefinitionId: input.modelDefinitionId },
      });
    } catch (error) {
      logger.warn('cloud model override not persisted', {
        chatExternalId: chat.chatId,
        error: String(error),
      });
    }
  }
  // These two unconditional preference updates share a row and failure
  // semantics, so settle them together. Model selection keeps its separate
  // compare-and-set above; capability delivery keeps its own transaction.
  const settings = {
    ...(input.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: input.thinkingLevel }),
    ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
  };
  if (Object.keys(settings).length > 0) {
    try {
      await prisma.cloudChat.update({
        where: { externalId: chat.chatId },
        data: settings,
      });
    } catch (error) {
      logger.warn('cloud turn settings not persisted', {
        chatExternalId: chat.chatId,
        error: String(error),
      });
    }
  }
}

async function persistAcceptedTurn(
  chat: OwnedChat,
  input: PostMessageInput,
  result: PostTurnReceipt,
  options?: {
    readonly after?: (callback: () => Promise<void>) => void;
    readonly keepChatSettings?: boolean;
  },
): Promise<void> {
  // The cursor is what a reload or second tab needs to attach to the live
  // stream, so it lands before the accepted turn is returned; only the
  // nonessential settings write is deferred.
  await persistStreamAfter(chat.chatId, result.streamAfter);
  // A cloud run's per-message settings belong to its turn alone.
  if (options?.keepChatSettings === true) return;
  const persistSettings = (): Promise<void> =>
    persistAcceptedTurnSettings(chat, input);
  if (options?.after !== undefined) options.after(persistSettings);
  else await persistSettings();
}

export function postTurn<TResult extends PostTurnReceipt>(
  chat: OwnedChat,
  input: {
    text: string;
    clientRequestId?: string;
    replayHint?: boolean;
    modelDefinitionId?: string;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    additionalContext?: PostMessageInput['additionalContext'];
    sender?: PostMessageInput['sender'];
  },
  options: PostTurnOptions<TResult> & {
    readonly postMessage: PostTurnCore<TResult>;
  },
): Promise<PostTurnResult<TResult>>;
export function postTurn(
  chat: OwnedChat,
  input: {
    text: string;
    clientRequestId?: string;
    replayHint?: boolean;
    modelDefinitionId?: string;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    additionalContext?: PostMessageInput['additionalContext'];
    sender?: PostMessageInput['sender'];
  },
  options?: PostTurnOptions<PostMessageResult>,
): Promise<PostTurnResult<PostMessageResult>>;
export async function postTurn(
  chat: OwnedChat,
  input: PostTurnInput,
  options?: PostTurnOptions<PostTurnReceipt>,
): Promise<PostTurnResult<PostTurnReceipt>> {
  // Every v1 and v2 send passes here: the server runs its turn-end effects
  // even if no browser reads the stream (CAN-6105).
  // Keyed by the turn's client request id, so a retry rides its own
  // in-flight claim instead of meeting a fence that claim already holds.
  // Counted in flight, so an agent's archive can't hide the turn as Core
  // accepts it (CAN-6332).
  // A superseded command is refused right before its Core post (CAN-6856).
  return withTurnEffectsMarked(chat.chatId, () =>
    withChatSendFence(
      chat.chatId,
      (send) =>
        withOwnedChatExecution(
          chat,
          'turn',
          `turn:${chat.chatId}:${input.clientRequestId ?? randomUUID()}`,
          (beforeDispatch) => {
            const postMessage = options?.postMessage ?? postMessageToCore(chat);
            return postTurnToCore(chat, input, {
              ...options,
              postMessage: async (messageInput, requestOptions) => {
                // A Cowork chat runs with no execution claim.
                if (beforeDispatch !== null) await beforeDispatch();
                return send(() => postMessage(messageInput, requestOptions));
              },
            });
          },
        ),
      undefined,
      input.clientRequestId === undefined
        ? {}
        : { commandId: input.clientRequestId },
    ),
  );
}

/**
 * Runs one Core dispatch of an owned chat (a turn, or a queued turn's
 * promotion) under its worktree's durable execution claim (REG-3022): admitted
 * under the project and worktree locks, so a worktree that is archiving,
 * archived, provisioning or recovering refuses it with its typed error, and a
 * session bound to a retired sandbox is refused until it is rehomed. `run`
 * records the dispatch through `beforeDispatch` immediately before calling
 * Core; the claim settles when it returns or throws. A Cowork chat runs with
 * no claim (`beforeDispatch` is null), exactly as before.
 */
export async function withOwnedChatExecution<T>(
  chat: OwnedChat,
  kind: 'turn',
  idempotencyKey: string,
  run: (beforeDispatch: (() => Promise<void>) | null) => Promise<T>,
): Promise<T> {
  const worktree = chat.worktree ?? null;
  const executionKind = chat.workspaceExecutionKind ?? 'COWORK';
  if (worktree === null && executionKind === 'COWORK') return run(null);
  assertCloudExecutionBinding({ workspace: { executionKind }, worktree });
  if (worktree === null || chat.boundCoreSandboxId == null) {
    throw staleChatBindingError();
  }
  const scope = await admitChatWorktreeExecution({
    userId: chat.userId,
    worktreeExternalId: worktree.externalId,
    kind,
    sandboxId: chat.boundCoreSandboxId,
    lifecycleRevision: worktree.lifecycleRevision,
    idempotencyKey,
  });
  try {
    return await run(() => scope.dispatched());
  } finally {
    await scope.settle();
  }
}

/** What `postTurn` sends; see its overloads. */
interface PostTurnInput {
  text: string;
  clientRequestId?: string;
  /**
   * The client believes this send may already have been accepted (a retry
   * after a failed or unanswered request). Only then is the transcript scan
   * `replayAcceptedTurn` needs worth a round trip to Core on every send.
   */
  replayHint?: boolean;
  modelDefinitionId?: string;
  thinkingLevel?: CoreThinkingUpdate;
  fastMode?: boolean;
  additionalContext?: PostMessageInput['additionalContext'];
  sender?: PostMessageInput['sender'];
}

/** The default Core send of a chat's turn. */
function postMessageToCore(chat: OwnedChat): PostTurnCore<PostTurnReceipt> {
  return (messageInput, requestOptions) =>
    requestOptions === undefined
      ? getCoreFacade().postMessage(
          chat.accountId,
          chat.coreAgentSessionId,
          messageInput,
        )
      : getCoreFacade().postMessage(
          chat.accountId,
          chat.coreAgentSessionId,
          messageInput,
          requestOptions,
        );
}

async function postTurnToCore(
  chat: OwnedChat,
  input: PostTurnInput,
  options?: PostTurnOptions<PostTurnReceipt>,
): Promise<PostTurnResult<PostTurnReceipt>> {
  const postMessage: PostTurnCore<PostTurnReceipt> =
    options?.postMessage ?? postMessageToCore(chat);
  const resolveModel = async (
    acceptedModelDefinitionId?: string,
  ): Promise<void> => {
    const resolveModelDefinitionId = options?.resolveModelDefinitionId;
    if (resolveModelDefinitionId !== undefined) {
      input = {
        ...input,
        modelDefinitionId: await measureCloudLatency(
          'model_policy',
          { chatId: chat.chatId },
          () => resolveModelDefinitionId(acceptedModelDefinitionId),
        ),
      };
    }
    // A replay re-posts the model Core accepted. Library access gates new
    // turns; narrowing an accepted model could only change Core's fingerprint.
    if (acceptedModelDefinitionId !== undefined) {
      input = { ...input, modelDefinitionId: acceptedModelDefinitionId };
      return;
    }
    const access = chat.resolveModelLibraryAccess
      ? await chat.resolveModelLibraryAccess()
      : await cloudAccess(
          chat.userId,
          chat.ownerIsGuest,
          chat.workspaceOwnerOrganization,
        );
    if (access !== 'unlocked')
      input = {
        ...input,
        modelDefinitionId: await resolveEffectiveChatModelDefinitionId(
          chat,
          input.modelDefinitionId,
        ),
      };
  };
  if (input.replayHint === true) {
    const replayed = await replayAcceptedTurn(
      chat,
      input,
      options,
      postMessage,
      async (acceptedModelDefinitionId) => {
        await resolveModel(acceptedModelDefinitionId);
        return input;
      },
    );
    if (replayed !== undefined) {
      recordCloudLatency('core_replay_recovered', {
        chatId: chat.chatId,
        agentSessionId: chat.coreAgentSessionId,
        acceptedMessageId: replayed.message.id,
      });
      return replayed;
    }
  }
  if (chat.capabilityDeliveryAcceptanceUnknown) {
    throw new CloudCapabilityDeliveryBusyError();
  }
  await assertCloudWorkOwner(
    chat.userId,
    chat.workspaceOwnerOrganization ?? null,
  );
  const modelResolved = resolveModel();
  await Promise.all([
    modelResolved,
    measureCloudLatency(
      'spend_gate',
      { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
      () =>
        assertCloudFunding({
          userId: chat.userId,
          ownerOrganization: chat.workspaceOwnerOrganization ?? null,
          // The turn's model, resolved only if credits can't pay for it.
          need: modelFundingNeed(chat.userId, async () => {
            await modelResolved;
            return input.modelDefinitionId ?? chat.modelDefinitionId;
          }),
        }),
    ),
  ]);
  // A caller that stopped during preparation sends nothing and claims no
  // delivery, so a staged bundle stays deliverable.
  options?.signal?.throwIfAborted();
  // Hot-swap promotion (REG-2782): a staged bundle rides THIS message to Core
  // as `{digest, payload}` — agentic-core's durable runner applies it at the
  // turn boundary (`selectTurnBundle`, REG-2778) so the swap never interrupts
  // a running turn. A digest whose row is missing or corrupt degrades to a
  // logged skip rather than blocking the user's paid message.
  let capabilityBundle: SessionCapabilityBundle | undefined;
  let deliveryLease: CapabilityBundleDeliveryLease | undefined;
  let fence: CapabilityBundleDeliveryLease | undefined;
  const pendingDigest =
    chat.pendingCapabilityBundleDigest ??
    chat.retryCapabilityBundleDigest ??
    null;
  if (pendingDigest !== null) {
    deliveryLease =
      (await claimCapabilityBundleDelivery(
        chat.chatId,
        pendingDigest,
        chat.capabilityBundleStateVersion,
      )) ?? undefined;
    if (deliveryLease === undefined) {
      throw new CloudCapabilityDeliveryBusyError();
    }
    try {
      const stored = await getCapabilityBundleByDigest(pendingDigest, prisma, {
        ownerUserId: chat.userId,
        chatExternalId: chat.chatId,
      });
      if (stored !== null) {
        const staged = { digest: pendingDigest, payload: stored.bundle };
        capabilityBundle =
          chat.syncedCapabilityBundleDigest === pendingDigest
            ? staged
            : await syncCapabilityBundleBlobs(chat.accountId, staged);
        if (capabilityBundle.digest !== pendingDigest) {
          try {
            await getOrCreateCapabilityBundle({
              bundle: capabilityBundle.payload,
              digest: capabilityBundle.digest,
              userId: chat.userId,
              chatExternalId: chat.chatId,
            });
          } catch (error) {
            logger.warn('degraded capability bundle could not be persisted', {
              chatExternalId: chat.chatId,
              sourceDigest: pendingDigest,
              degradedDigest: capabilityBundle.digest,
              error: error instanceof Error ? error.message : String(error),
            });
            capabilityBundle = undefined;
          }
        }
      } else {
        logger.warn('pending capability bundle digest has no stored bundle', {
          chatExternalId: chat.chatId,
          digest: pendingDigest,
        });
      }
    } catch (error) {
      if (error instanceof CapabilityBundleStorageError) {
        await releaseCapabilityDeliveryBestEffort(deliveryLease);
        throw error;
      }
      logger.warn('pending capability bundle could not be loaded', {
        chatExternalId: chat.chatId,
        digest: pendingDigest,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (
      options?.holdCapabilityState === true &&
      capabilityBundle === undefined
    ) {
      await releaseCapabilityDeliveryBestEffort(deliveryLease);
      throw new CloudCapabilityDeliveryBusyError();
    }
  } else if (options?.holdCapabilityState === true) {
    fence =
      (await claimCapabilityBundleFence(
        chat.chatId,
        chat.activeCapabilityBundleDigest,
        chat.capabilityBundleStateVersion,
      )) ?? undefined;
    if (fence === undefined) throw new CloudCapabilityDeliveryBusyError();
  }
  if (deliveryLease !== undefined && options?.signal?.aborted === true) {
    await releaseCapabilityDeliveryBestEffort(deliveryLease);
    options.signal.throwIfAborted();
  }
  if (deliveryLease !== undefined && capabilityBundle !== undefined) {
    if (
      !(await beginCapabilityBundleDeliveryHandoff(
        deliveryLease,
        capabilityBundle.digest,
        input.clientRequestId,
      ))
    ) {
      await releaseCapabilityDeliveryBestEffort(deliveryLease);
      throw new CloudCapabilityDeliveryBusyError();
    }
  } else if (deliveryLease !== undefined) {
    await releaseCapabilityDeliveryBestEffort(deliveryLease);
    deliveryLease = undefined;
  }
  let result: PostTurnReceipt;
  let handoffTimeout: ReturnType<typeof setTimeout> | undefined;
  let stopFollowingCaller = (): void => {};
  let handoffTimedOut = false;
  // Only a post that reached Core's client may leave a handoff
  // acceptance-unknown; one never attempted is given back as not accepted.
  let postAttempted = false;
  try {
    options?.signal?.throwIfAborted();
    const messageInput = {
      text: input.text,
      clientRequestId: input.clientRequestId,
      modelDefinitionId: input.modelDefinitionId,
      thinkingLevel: input.thinkingLevel,
      ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
      capabilityBundle,
      ...(input.additionalContext === undefined
        ? {}
        : { additionalContext: input.additionalContext }),
      ...(input.sender === undefined ? {} : { sender: input.sender }),
    };
    // A fenced post is bounded like a handoff, inside its lease.
    if (deliveryLease === undefined && fence === undefined) {
      result = await measureCloudLatency(
        'core_post_message',
        { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
        () => {
          postAttempted = true;
          return postMessage(messageInput, coreRequestOptions(options?.signal));
        },
      );
    } else {
      const handoffController = new AbortController();
      const callerSignal = options?.signal;
      const abortHandoff = (): void => {
        handoffController.abort(callerSignal?.reason);
      };
      if (callerSignal?.aborted) abortHandoff();
      callerSignal?.addEventListener('abort', abortHandoff, { once: true });
      stopFollowingCaller = (): void => {
        callerSignal?.removeEventListener('abort', abortHandoff);
      };
      handoffTimeout = setTimeout(() => {
        handoffTimedOut = true;
        handoffController.abort(
          new CoreApiError(504, 'agentic-core message handoff timed out'),
        );
      }, CAPABILITY_BUNDLE_CORE_HANDOFF_TIMEOUT_MS);
      result = await measureCloudLatency(
        'core_post_message',
        { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
        () => {
          postAttempted = true;
          return postMessage(messageInput, {
            signal: handoffController.signal,
          });
        },
      );
    }
  } catch (error) {
    const messageNotAccepted = corePostNotAccepted(error, postAttempted);
    // A fence is held exactly while Core may still admit the post: one Core
    // may yet take runs out on its own, after the handoff timeout.
    if (fence !== undefined && messageNotAccepted)
      await releaseCapabilityDeliveryBestEffort(fence);
    if (deliveryLease !== undefined && capabilityBundle !== undefined) {
      if (messageNotAccepted) {
        try {
          await resolveCapabilityBundleDelivery(
            deliveryLease.leaseId,
            capabilityBundle.digest,
            'not-accepted',
          );
        } catch (resolveError) {
          logger.warn('rejected capability bundle delivery not restored', {
            chatExternalId: chat.chatId,
            leaseId: deliveryLease.leaseId,
            error:
              resolveError instanceof Error
                ? resolveError.message
                : String(resolveError),
          });
        }
      } else {
        try {
          await markCapabilityBundleDeliveryAcceptanceUnknown(
            deliveryLease,
            capabilityBundle.digest,
            handoffTimedOut ? 'client_timeout' : 'core_request_failed',
          );
        } catch (markError) {
          // The handoff was made durable before the request started, so failure
          // to refine its reason remains fail-closed as handoff_in_progress.
          logger.warn('capability bundle acceptance reason not persisted', {
            chatExternalId: chat.chatId,
            leaseId: deliveryLease.leaseId,
            error:
              markError instanceof Error
                ? markError.message
                : String(markError),
          });
        }
      }
    }
    throw error;
  } finally {
    if (handoffTimeout !== undefined) clearTimeout(handoffTimeout);
    stopFollowingCaller();
  }
  if (fence !== undefined) await releaseCapabilityDeliveryBestEffort(fence);
  recordCloudLatency('core_accepted', {
    chatId: chat.chatId,
    agentSessionId: chat.coreAgentSessionId,
    acceptedMessageId: result.message.id,
  });
  options?.onEffect?.();
  let committed: CommittedCapabilityState | undefined;
  if (capabilityBundle !== undefined && deliveryLease !== undefined) {
    // A returned Core response is authoritative acceptance. Resolve the
    // durable unknown row atomically with promotion; a local failure remains
    // blocked for explicit admin reconciliation instead of allowing a second
    // potentially competing delivery.
    try {
      const resolved = await resolveCapabilityBundleDelivery(
        deliveryLease.leaseId,
        capabilityBundle.digest,
        'accepted',
      );
      committed = {
        capabilityBundles: sessionStateOf({
          activeDigest: resolved.activeDigest,
          pendingDigest: resolved.pendingDigest,
        }),
        capabilityBundleStateVersion: resolved.stateVersion,
      };
    } catch (error) {
      logger.warn('accepted capability bundle remains unresolved', {
        chatExternalId: chat.chatId,
        digest: capabilityBundle.digest,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await persistAcceptedTurn(chat, input, result, options);
  // The authoritative post-promotion bundle state rides the response whenever
  // this turn carried a swap, so the client patches what the database actually
  // holds instead of promoting whatever digest its own state happened to have
  // staged when the send started. Its `capabilityBundleStateVersion` travels
  // with it — inseparably, by construction — because a client that also has a
  // capabilities PUT in flight can only tell which of the two responses is the
  // later state by comparing those versions.
  if (committed === undefined || capabilityBundle === undefined) return result;
  // Details for the digest this response NAMES, on the same terms the
  // capabilities PUT answers them. The delivered bundle is usually that digest
  // (pending → active, nothing left staged) and is already in memory, but a
  // capability save that staged a newer bundle mid-flight is PRESERVED by the
  // delivery recording — the response then names that newer pending digest,
  // and the client has no way to pair it with the right selections and
  // warnings on its own. Sending them here is what stops the picker from
  // showing the older bundle's configuration against the newer staged one.
  return {
    ...result,
    ...(await committedCapabilityResponse(chat, committed, capabilityBundle)),
  };
}

/**
 * Return an already accepted v2 turn from the authoritative snapshot without
 * rebuilding its fingerprint from mutable chat preferences. Snapshot presence
 * proves Core accepted the request; only the separately durable capability
 * handoff still needs settlement here.
 */
export async function recoverAcceptedConversationTurn(
  chat: OwnedChat,
  result: ConversationAcceptedTurn,
  options: {
    readonly isLatest: boolean;
    readonly settings: {
      readonly modelDefinitionId?: string;
      readonly thinkingLevel?: CoreThinkingUpdate;
      readonly fastMode?: boolean;
    };
    readonly after?: (callback: () => Promise<void>) => void;
  },
): Promise<PostTurnResult<ConversationAcceptedTurn>> {
  const clientRequestId = result.turn.clientRequestId;
  const unresolvedDelivery = chat.capabilityDeliveryEvidence;
  const evidence =
    unresolvedDelivery?.clientRequestId === clientRequestId
      ? unresolvedDelivery
      : undefined;
  if (
    chat.capabilityDeliveryAcceptanceUnknown &&
    unresolvedDelivery === undefined
  ) {
    throw new CloudCapabilityDeliveryBusyError();
  }
  const replayDigest =
    evidence?.deliveredDigest ??
    (await getCapabilityBundleReplayDigest(chat.chatId, clientRequestId));
  let recovered: PostTurnResult<ConversationAcceptedTurn> = result;
  if (replayDigest !== undefined) {
    const stored = await getCapabilityBundleByDigest(replayDigest, prisma, {
      ownerUserId: chat.userId,
      chatExternalId: chat.chatId,
    });
    if (stored === null) throw new CloudCapabilityDeliveryBusyError();
    const capabilityBundle = { digest: replayDigest, payload: stored.bundle };
    if (evidence === undefined) {
      recovered = {
        ...result,
        ...(await committedCapabilityResponse(
          chat,
          {
            capabilityBundles: sessionStateOf({
              activeDigest: chat.activeCapabilityBundleDigest,
              pendingDigest: chat.pendingCapabilityBundleDigest,
            }),
            capabilityBundleStateVersion: chat.capabilityBundleStateVersion,
          },
          capabilityBundle,
        )),
      };
    } else {
      try {
        const resolved = await resolveCapabilityBundleDelivery(
          evidence.leaseId,
          capabilityBundle.digest,
          'accepted',
        );
        recovered = {
          ...result,
          ...(await committedCapabilityResponse(
            chat,
            {
              capabilityBundles: sessionStateOf({
                activeDigest: resolved.activeDigest,
                pendingDigest: resolved.pendingDigest,
              }),
              capabilityBundleStateVersion: resolved.stateVersion,
            },
            capabilityBundle,
          )),
        };
      } catch (error) {
        logger.warn('cloud capability delivery resolve failed after recovery', {
          chatExternalId: chat.chatId,
          leaseId: evidence.leaseId,
          digest: capabilityBundle.digest,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  if (options.isLatest) {
    const persistSettings = (): Promise<void> =>
      persistAcceptedTurnSettings(chat, options.settings);
    if (options.after === undefined) await persistSettings();
    else options.after(persistSettings);
  }
  return recovered;
}

export async function postConversationTurn(
  chat: OwnedChat,
  input: Omit<
    CoreConversationSendInput,
    'thinkingEffort' | 'additionalContext' | 'sender'
  > & {
    readonly thinkingEffort?: CoreThinkingUpdate;
    readonly additionalContext?: PostMessageInput['additionalContext'];
    readonly sender?: PostMessageInput['sender'];
  },
  options?: {
    readonly acceptedRetry?: { readonly isLatest: boolean };
    readonly after?: (callback: () => Promise<void>) => void;
    readonly onEffect?: () => void;
    readonly signal?: AbortSignal;
    readonly keepChatSettings?: boolean;
    /** Announce `secret_requests` to Core with the post (agent secret requests). */
    readonly secretRequests?: boolean;
    /** See `postTurn` (CAN-10104). */
    readonly holdCapabilityState?: boolean;
  },
): Promise<
  ConversationAcceptedTurn & {
    readonly capabilityBundles?: CapabilityBundleSessionState;
    readonly capabilityBundleStateVersion?: number;
    readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
    readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
    readonly capabilityDefaultsRevision?: string;
    readonly warnings?: string[];
  }
> {
  const result = await postTurn(
    chat,
    {
      text: '',
      clientRequestId: input.clientRequestId,
      ...(options?.acceptedRetry === undefined ? {} : { replayHint: true }),
      modelDefinitionId: input.modelDefinitionId,
      thinkingLevel: input.thinkingEffort,
      fastMode: input.fastMode,
      additionalContext: input.additionalContext,
    },
    {
      ...(options?.acceptedRetry === undefined
        ? {}
        : { acceptedRetry: options.acceptedRetry }),
      ...(options?.after === undefined ? {} : { after: options.after }),
      ...(options?.onEffect === undefined
        ? {}
        : { onEffect: options.onEffect }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.keepChatSettings === true ? { keepChatSettings: true } : {}),
      ...(options?.holdCapabilityState === true
        ? { holdCapabilityState: true }
        : {}),
      postMessage: async (policyInput, requestOptions) => {
        const conversationInput = {
          clientRequestId: input.clientRequestId,
          content: input.content,
          ...(policyInput.modelDefinitionId === undefined
            ? {}
            : { modelDefinitionId: policyInput.modelDefinitionId }),
          ...(policyInput.thinkingLevel === undefined
            ? {}
            : { thinkingEffort: policyInput.thinkingLevel }),
          ...(policyInput.fastMode === undefined
            ? {}
            : { fastMode: policyInput.fastMode }),
          ...(policyInput.capabilityBundle === undefined
            ? {}
            : { capabilityBundle: policyInput.capabilityBundle }),
          ...(policyInput.additionalContext === undefined
            ? {}
            : { additionalContext: policyInput.additionalContext }),
          ...(input.sender === undefined ? {} : { sender: input.sender }),
        };
        const postOptions =
          options?.secretRequests === true
            ? { ...requestOptions, secretRequests: true }
            : requestOptions;
        const result =
          postOptions === undefined
            ? await getCoreFacade().postAgentConversationTurn(
                chat.accountId,
                chat.coreAgentSessionId,
                conversationInput,
              )
            : await getCoreFacade().postAgentConversationTurn(
                chat.accountId,
                chat.coreAgentSessionId,
                conversationInput,
                postOptions,
              );
        return result;
      },
    },
  );
  return result;
}

/**
 * The wire fields for a resolved (or unresolvable) details read, in the shape
 * the capabilities PUT already answers: absent selections mean refs-only, and
 * warnings always answer as a list so a cleared one lands as an emptying
 * rather than as stale leftovers.
 */
function capabilityDetailFields(
  details: CloudChatCapabilityDetails | undefined,
): {
  capabilitySelections?: RemoteControlChatTabPluginSelections;
  capabilityUnavailable?: CapabilityUnavailable[];
  warnings: string[];
} {
  return {
    ...(details === undefined
      ? {}
      : { capabilitySelections: details.selections }),
    ...(details?.unavailable === undefined
      ? {}
      : { capabilityUnavailable: details.unavailable }),
    warnings: details?.warnings ?? [],
  };
}

/** The capability-state columns as one unit: digests, retry intent, version. */
interface ChatCapabilityState {
  syncedDigest?: string | null;
  readonly activeDigest: string | null;
  readonly pendingDigest: string | null;
  readonly retryDigest: string | null;
  readonly retryPending: boolean;
  readonly deliveryAcceptanceUnknown: boolean;
  readonly version: number;
  /** Absent when the reader did not select the selection-state columns. */
  readonly selection?: {
    readonly overrides: PluginSelectionOverrides | null;
    readonly appliedDefaultsRevision: number;
    readonly appliedOrganizationDefaultsRevision: number | null;
  };
}

/**
 * A chat's plugin selection state (REG-3015): its overrides relative to the
 * workspace defaults and the defaults revision its bundle was built against.
 * Written only alongside (or as) a version-guarded capability-state
 * transition, so a writer that derived it from a stale read loses the race
 * instead of overwriting a newer choice.
 */
export interface ChatPluginSelectionState {
  readonly overrides: PluginSelectionOverrides;
  readonly appliedDefaultsRevision: number;
  /**
   * The organization defaults revision the bundle was built against
   * (CAN-6237); null = no organization layer. Absent leaves the recorded one
   * as it is.
   */
  readonly appliedOrganizationDefaultsRevision?: number | null;
}

function sameSelectionState(
  stored: ChatCapabilityState['selection'],
  next: ChatPluginSelectionState,
): boolean {
  return (
    stored !== undefined &&
    stored.appliedDefaultsRevision === next.appliedDefaultsRevision &&
    (next.appliedOrganizationDefaultsRevision === undefined ||
      stored.appliedOrganizationDefaultsRevision ===
        next.appliedOrganizationDefaultsRevision) &&
    samePluginSelectionOverrides(stored.overrides, next.overrides)
  );
}

/**
 * A capability-state answer paired with the database version it holds
 * (REG-2782). The version is what lets a client order two responses that
 * describe the same chat: the capabilities PUT and the message POST both
 * commit through `transitionChatCapabilityState`, so the higher version is
 * unambiguously the later state no matter which response the network delivers
 * first.
 *
 * Deliberately a SIBLING of `CapabilityBundleSessionState` rather than a field
 * inside it: that type is the protocol's runtime session contract (agentic-core
 * mirrors a reader for it), while this version is an `apps/web` row-concurrency
 * column with no meaning to the runtime.
 */
export interface CommittedCapabilityState {
  readonly capabilityBundles: CapabilityBundleSessionState;
  readonly capabilityBundleStateVersion: number;
}

/** Read → decide → transition attempts before a capability writer gives up. */
const CAPABILITY_TRANSITION_MAX_ATTEMPTS = 3;

async function readChatCapabilityState(
  chatExternalId: string,
  client: Pick<Prisma.TransactionClient, 'cloudChat'> = prisma,
): Promise<ChatCapabilityState | null> {
  const row = await client.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    select: {
      activeCapabilityBundleDigest: true,
      pendingCapabilityBundleDigest: true,
      retryCapabilityBundleDigest: true,
      pendingCapabilityBundleRetry: true,
      capabilityBundleStateVersion: true,
      syncedCapabilityBundleDigest: true,
      pluginSelectionOverrides: true,
      appliedDefaultsRevision: true,
      appliedOrganizationDefaultsRevision: true,
      capabilityBundleDeliveryLease: {
        select: { acceptanceUnknownAt: true },
      },
    },
  });
  if (!row) return null;
  return {
    syncedDigest: row.syncedCapabilityBundleDigest,
    activeDigest: row.activeCapabilityBundleDigest,
    pendingDigest: row.pendingCapabilityBundleDigest,
    retryDigest: row.retryCapabilityBundleDigest ?? null,
    retryPending: row.pendingCapabilityBundleRetry ?? false,
    deliveryAcceptanceUnknown: Boolean(
      row.capabilityBundleDeliveryLease?.acceptanceUnknownAt,
    ),
    version: row.capabilityBundleStateVersion,
    selection: {
      overrides: parsePluginSelectionOverrides(row.pluginSelectionOverrides),
      appliedDefaultsRevision: row.appliedDefaultsRevision ?? 0,
      appliedOrganizationDefaultsRevision:
        row.appliedOrganizationDefaultsRevision ?? null,
    },
  };
}

/**
 * The ONLY post-creation writer of the capability-state columns (REG-2782).
 * Applies `next` iff the row still holds `expectedVersion`, incrementing the
 * version in the same statement. Answers the version the row now holds, or
 * `null` when the state moved since it was read — then the caller re-reads and
 * re-decides rather than guessing what happened.
 *
 * The committed version comes back rather than a bare boolean because it is
 * what the response carries: the increment rides the same guarded statement,
 * so a hit lands on exactly `expectedVersion + 1` and no re-read is needed to
 * learn it.
 *
 * One invariant the delivery reconciliation leans on: stage and revert
 * transitions carry the active digest through unchanged — only a delivery
 * recording moves it. A version miss whose re-read still shows the anchored
 * active digest therefore proves no other delivery recorded in between.
 */
async function transitionChatCapabilityState(
  chatExternalId: string,
  expectedVersion: number,
  next: {
    activeDigest: string | null;
    pendingDigest: string | null;
    retryDigest: string | null;
    retryPending: boolean;
    syncedDigest?: string;
    selection?: ChatPluginSelectionState;
  },
  previousRetryPending: boolean,
  client: Pick<Prisma.TransactionClient, 'cloudChat'> = prisma,
): Promise<number | null> {
  const applied = await client.cloudChat.updateMany({
    where: {
      externalId: chatExternalId,
      capabilityBundleStateVersion: expectedVersion,
      // Once a Core handoff begins, acceptance can be unknown even after the
      // HTTP request ends. Freeze its source anchor until the exact delivery
      // is resolved so staging/revert cannot make reconciliation ambiguous.
      OR: [
        { capabilityBundleDeliveryLease: { is: null } },
        {
          capabilityBundleDeliveryLease: {
            is: { acceptanceUnknownAt: null },
          },
        },
      ],
    },
    data: {
      ...(next.syncedDigest === undefined
        ? {}
        : { syncedCapabilityBundleDigest: next.syncedDigest }),
      activeCapabilityBundleDigest: next.activeDigest,
      pendingCapabilityBundleDigest: next.pendingDigest,
      retryCapabilityBundleDigest: next.retryDigest,
      ...(next.retryPending === previousRetryPending
        ? {}
        : { pendingCapabilityBundleRetry: next.retryPending }),
      ...(next.selection === undefined
        ? {}
        : {
            pluginSelectionOverrides: toStorablePluginSelectionOverrides(
              next.selection.overrides,
            ),
            appliedDefaultsRevision: next.selection.appliedDefaultsRevision,
            ...(next.selection.appliedOrganizationDefaultsRevision === undefined
              ? {}
              : {
                  appliedOrganizationDefaultsRevision:
                    next.selection.appliedOrganizationDefaultsRevision,
                }),
          }),
      capabilityRetryWriterEpoch: { increment: 1 },
      capabilityBundleStateVersion: { increment: 1 },
    },
  });
  return applied.count > 0 ? expectedVersion + 1 : null;
}

/** The session state a committed {@link ChatCapabilityState} projects to. */
function sessionStateOf(state: {
  activeDigest: string | null;
  pendingDigest: string | null;
}): CapabilityBundleSessionState {
  return (
    capabilityBundleSessionStateForDigests({
      activeDigest: state.activeDigest,
      pendingDigest: state.pendingDigest,
    }) ?? {}
  );
}

/** A read that wrote nothing: the state, at the version it was read at. */
function committedStateOf(
  state: ChatCapabilityState,
): CommittedCapabilityState {
  return {
    capabilityBundles: sessionStateOf(state),
    capabilityBundleStateVersion: state.version,
  };
}

/**
 * What staging actually did, so the client learns its request's fate even
 * when a race re-shaped it: a revert that lost to a concurrent promotion is
 * re-expressed as a STAGE of the requested digest against the new active
 * bundle — `outcome: 'staged'` with the digest pending, never a silent drop.
 */
export type StageCapabilityBundleOutcome = 'staged' | 'reverted' | 'unchanged';

export interface StagedCapabilityBundle extends CommittedCapabilityState {
  readonly outcome: StageCapabilityBundleOutcome;
}

/** The selected, owned rows needed by a managed plugin commit. */
export interface ManagedChatCapabilityTarget {
  readonly chatId: number;
  readonly chatExternalId: string;
  readonly userId: number;
  readonly workspaceId: number;
  readonly workspaceExternalId: string;
  /** What a chat inherits: the organization layer, then the workspace's own. */
  readonly workspaceDefaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly workspaceDefaultPluginSelectionsRevision: number;
  /** The workspace's own stored defaults, what a prune changes (CAN-6237). */
  readonly workspaceOwnDefaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly organizationDefaults: OrganizationDefaultsLayer | null;
  readonly pluginSelectionOverrides: PluginSelectionOverrides | null;
  readonly appliedDefaultsRevision: number;
  readonly appliedOrganizationDefaultsRevision: number | null;
  readonly activeCapabilityBundleDigest: string | null;
  readonly pendingCapabilityBundleDigest: string | null;
  readonly retryCapabilityBundleDigest: string | null;
  readonly pendingCapabilityBundleRetry: boolean;
  readonly syncedCapabilityBundleDigest: string | null;
  readonly capabilityBundleStateVersion: number;
  readonly capabilityBundleDeliveryAcceptanceUnknown: boolean;
  readonly deliveredCapabilityBundleDigest: string | null;
  readonly catalogBrand: string | null;
  readonly cloudWorktreeId: number | null;
}

/**
 * Read a transaction-scoped capability target through the same owner,
 * readiness, workspace, and worktree fences as {@link getOwnedChat}.
 */
async function readManagedChatCapabilityTarget(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
): Promise<ManagedChatCapabilityTarget | null> {
  if (!isUuid(chatExternalId)) return null;
  const chat = await tx.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    include: {
      workspace: {
        select: {
          id: true,
          externalId: true,
          archivedAt: true,
          purgedAt: true,
          executionKind: true,
          defaultPluginSelections: true,
          defaultPluginSelectionsRevision: true,
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { select: { userId: true } },
        },
      },
      capabilityBundleDeliveryLease: {
        select: { acceptanceUnknownAt: true, deliveredDigest: true },
      },
      catalogBrand: { select: { key: true } },
      cloudWorktree: {
        select: { cloudWorkspaceId: true, purgedAt: true },
      },
    },
  });
  const worktree = chat?.cloudWorktree ?? null;
  if (
    chat === null ||
    chat.workspace.account.userId !== userId ||
    chat.archivedAt !== null ||
    chat.purgedAt !== null ||
    chat.provisioningState !== 'READY' ||
    chat.workspace.archivedAt !== null ||
    chat.workspace.purgedAt !== null ||
    (worktree !== null &&
      (worktree.cloudWorkspaceId !== chat.workspaceId ||
        worktree.purgedAt !== null)) ||
    (chat.workspace.executionKind === 'REPOSITORY' && worktree === null)
  ) {
    return null;
  }
  // The same layer `getOwnedChat` reads, inside the caller's transaction.
  const organizationDefaults = await readOrganizationCapabilityLayer(
    chat.workspace.ownerOrganization ?? null,
    tx,
  );
  const workspaceOwnDefaultPluginSelections = storedPluginSelections(
    chat.workspace.externalId,
    chat.workspace.defaultPluginSelections ?? null,
  );
  return {
    chatId: chat.id,
    chatExternalId: chat.externalId,
    userId: chat.workspace.account.userId,
    workspaceId: chat.workspaceId,
    workspaceExternalId: chat.workspace.externalId,
    workspaceDefaultPluginSelections: chatDefaultPluginSelections(
      workspaceOwnDefaultPluginSelections,
      organizationDefaults,
    ),
    workspaceDefaultPluginSelectionsRevision:
      chat.workspace.defaultPluginSelectionsRevision ?? 0,
    workspaceOwnDefaultPluginSelections,
    organizationDefaults,
    pluginSelectionOverrides: withOnlyAllowedOrganizationOverrides(
      parsePluginSelectionOverrides(chat.pluginSelectionOverrides),
      organizationDefaults,
    ),
    appliedDefaultsRevision: chat.appliedDefaultsRevision ?? 0,
    appliedOrganizationDefaultsRevision:
      chat.appliedOrganizationDefaultsRevision ?? null,
    activeCapabilityBundleDigest: chat.activeCapabilityBundleDigest,
    pendingCapabilityBundleDigest: chat.pendingCapabilityBundleDigest,
    retryCapabilityBundleDigest: chat.retryCapabilityBundleDigest ?? null,
    pendingCapabilityBundleRetry: chat.pendingCapabilityBundleRetry ?? false,
    syncedCapabilityBundleDigest: chat.syncedCapabilityBundleDigest,
    capabilityBundleStateVersion: chat.capabilityBundleStateVersion,
    capabilityBundleDeliveryAcceptanceUnknown: Boolean(
      chat.capabilityBundleDeliveryLease?.acceptanceUnknownAt,
    ),
    deliveredCapabilityBundleDigest:
      chat.capabilityBundleDeliveryLease?.deliveredDigest ?? null,
    catalogBrand: chat.catalogBrand?.key ?? null,
    cloudWorktreeId: chat.cloudWorktreeId,
  };
}

/** Transaction-local ownership wrapper for managed capability observations. */
export async function readManagedChatCapabilityTargetInTransaction(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
): Promise<
  | { readonly status: 'found'; readonly target: ManagedChatCapabilityTarget }
  | { readonly status: 'not_found' }
> {
  const target = await readManagedChatCapabilityTarget(
    tx,
    userId,
    chatExternalId,
  );
  return target === null
    ? { status: 'not_found' }
    : { status: 'found', target };
}

/**
 * Lock order for managed plugin commits: workspace/defaults, worktree combine
 * protection, content-addressed bundle reads, then the chat transition.
 */
export async function lockManagedChatCapabilityScopeInTransaction(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
): Promise<
  | { readonly status: 'ready'; readonly target: ManagedChatCapabilityTarget }
  | { readonly status: 'not_found' }
> {
  const initial = await readManagedChatCapabilityTarget(
    tx,
    userId,
    chatExternalId,
  );
  if (initial === null) return { status: 'not_found' };
  await lockCloudWorkspace(tx, initial.workspaceId);
  await assertWorkspaceNotCombining(tx, initial.workspaceId);
  if (initial.cloudWorktreeId !== null) {
    await lockCloudWorktree(tx, initial.cloudWorktreeId, initial.workspaceId);
    const worktree = await tx.cloudWorktree.findUnique({
      where: { id: initial.cloudWorktreeId },
      select: {
        cloudWorkspaceId: true,
        purgedAt: true,
        activeCombineId: true,
      },
    });
    if (
      worktree === null ||
      worktree.cloudWorkspaceId !== initial.workspaceId ||
      worktree.purgedAt !== null
    ) {
      return { status: 'not_found' };
    }
    if (worktree.activeCombineId !== null) throw cloudWorktreeCombining();
  }
  const target = await readManagedChatCapabilityTarget(
    tx,
    userId,
    chatExternalId,
  );
  if (target === null) return { status: 'not_found' };
  if (
    target.workspaceId !== initial.workspaceId ||
    target.cloudWorktreeId !== initial.cloudWorktreeId
  ) {
    throw new CloudCapabilityStateConflictError();
  }
  return { status: 'ready', target };
}

/**
 * Lock the chat row after workspace/worktree and bundle locks. The caller has
 * already checked ownership in the scope lock and must re-read it after this
 * lock before making a semantic decision.
 */
export async function lockManagedChatCapabilityRowInTransaction(
  tx: Prisma.TransactionClient,
  chatExternalId: string,
): Promise<{ readonly status: 'locked' } | { readonly status: 'not_found' }> {
  const rows = await tx.$queryRaw<Array<{ readonly id: number }>>`
    SELECT id
    FROM cloud_chats
    WHERE external_id = ${chatExternalId}::uuid
    FOR UPDATE
  `;
  return rows.length === 1 ? { status: 'locked' } : { status: 'not_found' };
}

export type ManagedChatCapabilityStageResult =
  | {
      readonly status: 'applied';
      readonly changed: boolean;
      readonly value: StagedCapabilityBundle;
    }
  | { readonly status: 'conflict' }
  | { readonly status: 'not_found' };

/**
 * Stage a prepared capability digest using the caller's transaction. The
 * caller must first acquire {@link lockManagedChatCapabilityScopeInTransaction};
 * this helper performs no transaction creation or network work.
 */
export async function stageManagedChatCapabilityBundleInTransaction(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
  digest: string,
  syncedDigest: string,
  selection: ChatPluginSelectionState,
): Promise<ManagedChatCapabilityStageResult> {
  const target = await readManagedChatCapabilityTarget(
    tx,
    userId,
    chatExternalId,
  );
  if (target === null) return { status: 'not_found' };
  const state = await readChatCapabilityState(chatExternalId, tx);
  if (state === null) return { status: 'not_found' };
  if (state.deliveryAcceptanceUnknown) return { status: 'conflict' };
  const unchanged =
    digest === state.pendingDigest ||
    (digest === state.activeDigest &&
      state.pendingDigest === null &&
      state.retryDigest === null);
  if (
    unchanged &&
    syncedDigest === state.syncedDigest &&
    sameSelectionState(state.selection, selection)
  ) {
    return {
      status: 'applied',
      changed: false,
      value: { ...committedStateOf(state), outcome: 'unchanged' },
    };
  }
  const revert = digest === state.activeDigest;
  const next = {
    syncedDigest,
    activeDigest: state.activeDigest,
    pendingDigest: unchanged ? state.pendingDigest : revert ? null : digest,
    retryDigest: unchanged ? state.retryDigest : null,
    retryPending: unchanged ? state.retryPending : false,
    selection,
  };
  const committedVersion = await transitionChatCapabilityState(
    chatExternalId,
    state.version,
    next,
    state.retryPending,
    tx,
  );
  if (committedVersion === null) return { status: 'conflict' };
  return {
    status: 'applied',
    changed: true,
    value: {
      capabilityBundles: sessionStateOf(next),
      capabilityBundleStateVersion: committedVersion,
      outcome: unchanged ? 'unchanged' : revert ? 'reverted' : 'staged',
    },
  };
}

/**
 * Stage (or revert) a hot-swapped capability bundle for a chat (REG-2782).
 * The bundle is already resolved and persisted by digest; this only moves the
 * chat row's reference columns, by the one decision table:
 *
 * - digest == pending → `unchanged`: the same swap is already staged;
 * - digest == active, nothing staged → `unchanged`: nothing to apply;
 * - digest == active, a swap staged → `reverted`: clear the stage;
 * - otherwise         → `staged`: pending = digest, handed to Core and
 *   promoted by the next `postTurn`.
 *
 * Always decided against a fresh read (two rapid swaps settle on the later
 * one), and committed with a version-guarded transition. A version miss means
 * a concurrent writer landed first; the SAME request is then re-decided
 * against the fresh row rather than dropped or degraded — in particular a
 * revert whose target a concurrent promotion just un-activated comes back as
 * a stage of that digest, so the caller's selection survives every
 * interleaving and the outcome says what it became. Bounded attempts; on
 * exhaustion the contention is surfaced as
 * {@link CloudCapabilityStateConflictError} for the caller to retry whole.
 */
export interface StageCapabilityBundleOptions {
  /** Plugin selection state recorded in the same transition (REG-3015). */
  readonly selection?: ChatPluginSelectionState;
  /**
   * Commit only while the chat still holds this capability-state version. A
   * reconciliation derived its selection from that read, so it gives up with
   * {@link CloudCapabilityStateConflictError} instead of re-deciding against
   * a newer choice the user made in the meantime.
   */
  readonly expectedVersion?: number;
  /**
   * Commit only while the workspace's defaults are still those `selection`
   * was split against (CAN-9977); see {@link holdDefaultsRevision}.
   */
  readonly holdDefaultsRevision?: true;
}

/**
 * The one check that a chat's selection save was worked out from the
 * workspace defaults still stored (CAN-9977). Holds the workspace row for the
 * rest of `tx`, so no defaults write lands before the chat row's does, and
 * refuses unless its defaults revision is `revision`, the one the save split
 * against. FOR KEY SHARE waits for the FOR UPDATE every defaults writer takes
 * (`lockCloudWorkspace`), not for plain workspace updates. Taken first, as
 * every writer orders these rows: workspace, worktree, chat.
 */
async function holdDefaultsRevision(
  tx: Prisma.TransactionClient,
  chatExternalId: string,
  revision: number,
): Promise<void> {
  const rows = await tx.$queryRaw<{ revision: number }[]>`
    SELECT w.default_plugin_selections_revision AS revision
    FROM cloud_workspaces w JOIN cloud_chats c ON c.workspace_id = w.id
    WHERE c.external_id = ${chatExternalId}::uuid
    FOR KEY SHARE OF w`;
  if (rows[0]?.revision !== revision)
    throw new CloudWorkspaceDefaultsConflictError(
      WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
    );
}

/** The fresh state, unless the caller's snapshot guard says to give up. */
async function readGuardedCapabilityState(
  chatExternalId: string,
  expectedVersion: number | undefined,
): Promise<ChatCapabilityState> {
  const state = await readChatCapabilityState(chatExternalId);
  if (!state) throw new CloudNotFoundError('chat not found');
  if (
    state.deliveryAcceptanceUnknown ||
    (expectedVersion !== undefined && state.version !== expectedVersion)
  ) {
    throw new CloudCapabilityStateConflictError();
  }
  return state;
}

export async function stageChatCapabilityBundle(
  chat: OwnedChat,
  digest: string,
  syncedDigest?: string,
  options?: StageCapabilityBundleOptions,
): Promise<StagedCapabilityBundle> {
  for (
    let attempt = 0;
    attempt < CAPABILITY_TRANSITION_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const state = await readGuardedCapabilityState(
      chat.chatId,
      options?.expectedVersion,
    );
    // Decide against the fresh row on every retry. A stale caller may believe
    // it is reverting to A while a concurrent turn has already promoted P;
    // checking the request's old chat snapshot would then misclassify the
    // requested transition.
    const unchanged =
      digest === state.pendingDigest ||
      (digest === state.activeDigest &&
        state.pendingDigest === null &&
        state.retryDigest === null);
    if (
      unchanged &&
      (syncedDigest === undefined || syncedDigest === state.syncedDigest) &&
      (options?.selection === undefined ||
        sameSelectionState(state.selection, options.selection))
    ) {
      return { ...committedStateOf(state), outcome: 'unchanged' };
    }
    const revert = digest === state.activeDigest;
    const next = {
      syncedDigest,
      activeDigest: state.activeDigest,
      pendingDigest: unchanged ? state.pendingDigest : revert ? null : digest,
      retryDigest: unchanged ? state.retryDigest : null,
      retryPending: unchanged ? state.retryPending : false,
      ...(options?.selection === undefined
        ? {}
        : { selection: options.selection }),
    };
    const transition = (client?: Prisma.TransactionClient) =>
      transitionChatCapabilityState(
        chat.chatId,
        state.version,
        next,
        state.retryPending,
        client,
      );
    const combineGuarded = !(
      next.pendingDigest === null ||
      unchanged ||
      chat.worktree == null
    );
    const heldRevision =
      options?.holdDefaultsRevision === true
        ? options.selection?.appliedDefaultsRevision
        : undefined;
    const committedVersion =
      !combineGuarded && heldRevision === undefined
        ? await transition()
        : await prisma.$transaction(async (tx) => {
            if (heldRevision !== undefined)
              await holdDefaultsRevision(tx, chat.chatId, heldRevision);
            // Add repository: a new staged bundle would hold a combine's
            // COMMIT with no turn to deliver it. Serialized with the
            // combine's claim, which refuses a staged bundle under this lock.
            const owner = combineGuarded
              ? await tx.cloudChat.findUnique({
                  where: { externalId: chat.chatId },
                  select: { cloudWorktreeId: true },
                })
              : null;
            if (owner?.cloudWorktreeId != null) {
              await lockCloudWorktree(tx, owner.cloudWorktreeId, null);
              const worktree = await tx.cloudWorktree.findUnique({
                where: { id: owner.cloudWorktreeId },
                select: { activeCombineId: true },
              });
              if (worktree?.activeCombineId != null) {
                throw cloudWorktreeCombining();
              }
            }
            return transition(tx);
          });
    if (committedVersion !== null) {
      return {
        capabilityBundles: sessionStateOf(next),
        capabilityBundleStateVersion: committedVersion,
        outcome: unchanged ? 'unchanged' : revert ? 'reverted' : 'staged',
      };
    }
  }
  throw new CloudCapabilityStateConflictError();
}

/**
 * Record a chat's plugin selection state without staging a bundle (REG-3015):
 * the swap resolved to nothing to build, but the chat's overrides or applied
 * defaults revision still moved. Same version-guarded transition as a stage,
 * with the bundle digests carried through unchanged; a no-op when the stored
 * state already matches.
 */
export async function recordChatPluginSelectionState(
  chat: OwnedChat,
  selection: ChatPluginSelectionState,
  options?: Omit<StageCapabilityBundleOptions, 'selection'>,
): Promise<CommittedCapabilityState> {
  for (
    let attempt = 0;
    attempt < CAPABILITY_TRANSITION_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const state = await readGuardedCapabilityState(
      chat.chatId,
      options?.expectedVersion,
    );
    if (sameSelectionState(state.selection, selection)) {
      return committedStateOf(state);
    }
    const transition = (client?: Prisma.TransactionClient) =>
      transitionChatCapabilityState(
        chat.chatId,
        state.version,
        {
          activeDigest: state.activeDigest,
          pendingDigest: state.pendingDigest,
          retryDigest: state.retryDigest,
          retryPending: state.retryPending,
          selection,
        },
        state.retryPending,
        client,
      );
    const committedVersion =
      options?.holdDefaultsRevision === true
        ? await prisma.$transaction(async (tx) => {
            await holdDefaultsRevision(
              tx,
              chat.chatId,
              selection.appliedDefaultsRevision,
            );
            return transition(tx);
          })
        : await transition();
    if (committedVersion !== null) {
      return {
        capabilityBundles: sessionStateOf(state),
        capabilityBundleStateVersion: committedVersion,
      };
    }
  }
  throw new CloudCapabilityStateConflictError();
}

/** Longest auto-derived title, in characters of the first prompt. */
const DERIVED_TITLE_MAX_LENGTH = 48;

/** Longest title a caller may set. */
export const MAX_CHAT_TITLE_LENGTH = 256;

/**
 * A chat row resolved for mutation. `getOwnedChat` answers the Core-addressing
 * questions (session, account); this one answers the local ones — which row,
 * in which workspace — and is the ownership gate for every write below.
 *
 * Archived rows are rejected: they are gone as far as the UI is concerned, so
 * renaming or re-archiving one is indistinguishable from addressing a chat that
 * never existed.
 */
export async function getOwnedChatRow(
  userId: number,
  chatExternalId: string,
): Promise<{
  id: number;
  workspaceId: number;
  workspaceExternalId: string;
  externalId: string;
  coreAgentSessionId: string;
  protocolVersion: number;
  accountId: string;
  title: string | null;
  modelDefinitionId: string | null;
  modelSelectionMode: 'MANUAL' | 'AUTO';
  thinkingLevel: string | null;
  fastMode: boolean | null;
  taskChatExternalId: string | null;
  activeCapabilityBundleDigest: string | null;
  pendingCapabilityBundleDigest: string | null;
  pluginSelectionOverrides: PluginSelectionOverrides | null;
  appliedDefaultsRevision: number;
  catalogBrandId: number | null;
  createdAt: Date;
  /** Owning account's user is a guest (CAN-3026). See `OwnedChat.ownerIsGuest`. */
  ownerIsGuest: boolean;
  resolveModelLibraryAccess: () => Promise<ModelLibraryAccess>;
  ownerOrganization: {
    id: number;
    externalId: string;
  } | null;
  /** The owning workspace's kind, for the paths that mint sessions. */
  workspaceExecutionKind: CloudWorkspaceExecutionKind;
  /**
   * The chat's worktree (REG-3022), whatever its state: local writes and
   * history reads keep working on an archived or recovering worktree, and the
   * paths that dispatch to Core fence on it. Null for a Cowork chat.
   */
  worktree: OwnedChatWorktree | null;
  /** The worktree's internal id, for the claims those paths admit. */
  cloudWorktreeId: number | null;
  /** The sandbox the chat's session was started on; null for Cowork. */
  boundCoreSandboxId: string | null;
}> {
  if (!isUuid(chatExternalId)) {
    throw new CloudNotFoundError('chat not found');
  }
  const chat = await prisma.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    include: {
      workspace: {
        include: {
          account: {
            include: {
              user: {
                select: { isAnonymous: true, email: true, externalId: true },
              },
            },
          },
          ownerOrganization: {
            select: { id: true, externalId: true },
          },
        },
      },
      cloudWorktree: { select: CHAT_WORKTREE_SELECT },
    },
  });
  const worktreeRow = chat?.cloudWorktree ?? null;
  if (
    !chat ||
    chat.archivedAt !== null ||
    chat.purgedAt != null ||
    chat.provisioningState !== 'READY' ||
    chat.workspace.archivedAt !== null ||
    chat.workspace.purgedAt != null ||
    chat.workspace.account.userId !== userId ||
    // A worktree outside the chat's project, or purged, is not reachable.
    (worktreeRow !== null &&
      (worktreeRow.cloudWorkspaceId !== chat.workspaceId ||
        worktreeRow.purgedAt !== null))
  ) {
    throw new CloudNotFoundError('chat not found');
  }
  return {
    id: chat.id,
    workspaceId: chat.workspaceId,
    workspaceExternalId: chat.workspace.externalId,
    externalId: chat.externalId,
    coreAgentSessionId: chat.coreAgentSessionId,
    protocolVersion: chat.protocolVersion,
    accountId: chat.workspace.account.coreContextAccountId,
    title: chat.title,
    modelDefinitionId: chat.modelDefinitionId,
    modelSelectionMode: chat.modelSelectionMode,
    thinkingLevel: chat.thinkingLevel,
    fastMode: chat.fastMode,
    taskChatExternalId: chat.taskChatExternalId,
    activeCapabilityBundleDigest: chat.activeCapabilityBundleDigest,
    pendingCapabilityBundleDigest: chat.pendingCapabilityBundleDigest,
    pluginSelectionOverrides: parsePluginSelectionOverrides(
      chat.pluginSelectionOverrides,
    ),
    appliedDefaultsRevision: chat.appliedDefaultsRevision ?? 0,
    catalogBrandId: chat.catalogBrandId ?? null,
    createdAt: chat.createdAt,
    ownerIsGuest: chat.workspace.account.user.isAnonymous,
    resolveModelLibraryAccess: (() => {
      const resolve = createModelLibraryAccessResolver(
        { id: userId, isGuest: chat.workspace.account.user.isAnonymous },
        () =>
          isModelLibraryRequiresPurchaseForBrowserUser(
            chat.workspace.account.user,
          ),
      );
      let pending: Promise<ModelLibraryAccess> | undefined;
      return () =>
        (pending ??= (async () => {
          await assertCloudWorkOwner(
            userId,
            chat.workspace.ownerOrganization ?? null,
          );
          return resolve(
            verifiedWorkOwnerForWorkspace(chat.workspace.ownerOrganization),
          );
        })());
    })(),
    ownerOrganization: chat.workspace.ownerOrganization ?? null,
    workspaceExecutionKind: chat.workspace.executionKind,
    worktree: worktreeRow === null ? null : toOwnedChatWorktree(worktreeRow),
    cloudWorktreeId: worktreeRow?.id ?? null,
    boundCoreSandboxId: chat.boundCoreSandboxId ?? null,
  };
}

/**
 * Core's refusal of a session that isn't conversation v2: what a send to an
 * older-format chat answers, and what a fork or continue of one answers
 * (CAN-6924).
 */
export function conversationProtocolMismatch(metadata: {
  readonly sessionId: string;
  readonly protocolVersion: number;
}): CoreApiError {
  return new CoreApiError(
    409,
    'Conversation protocol v2 is not active for this session',
    'AGENT_CONVERSATION_PROTOCOL_MISMATCH',
    { code: 'AGENT_CONVERSATION_PROTOCOL_MISMATCH', metadata },
  );
}

/**
 * The owned row, refused when it is an older-format (v1) chat (CAN-6924):
 * before a stale worktree session is rehomed, which would start another v1
 * session. The column is 1 or 2 (a CHECK constraint); only 1 refuses, so a
 * v2 chat never does. Core's protocol read after admission stays the
 * authority.
 */
function refusingOlderFormat<T extends { readonly protocolVersion: number }>(
  row: T,
  sourceSessionId: string,
): T {
  if (row.protocolVersion === 1)
    throw conversationProtocolMismatch({
      sessionId: sourceSessionId,
      protocolVersion: 1,
    });
  return row;
}

/** The conversation protocol Core recorded for a continuation source. */
async function continuationSourceProtocolVersion(
  accountId: string,
  sourceSessionId: string,
): Promise<1 | 2> {
  const session = await getCoreFacade().getAgentSession(
    accountId,
    sourceSessionId,
  );
  if (session.id !== sourceSessionId) {
    throw new CoreApiError(
      502,
      'agentic-core returned metadata for a different continuation source',
      CORE_CONTRACT_VIOLATION,
    );
  }
  // Published Core omits the field for persisted v1 sessions.
  return session.protocolVersion === 2 ? 2 : 1;
}

/** Core's answer when a key already holds a fork of a different request. */
function isIdempotencyKeyConflict(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'IDEMPOTENCY_KEY_CONFLICT'
  );
}

/**
 * What holds a v2 source's continuation key after Core refused the v2 request:
 * a fork a pre-fix binary minted without a protocol (live or deleted), or a v2
 * fork of an earlier, differently configured request.
 */
async function continuationKeyHolder(
  accountId: string,
  key: string,
): Promise<'pre-fix' | 'deleted' | 'v2'> {
  const receipt = await getCoreFacade().findAgentSessionByClientIdempotencyKey(
    accountId,
    key,
  );
  if (receipt.deleted) return 'deleted';
  return (await continuationSourceProtocolVersion(accountId, receipt.id)) === 2
    ? 'v2'
    : 'pre-fix';
}

/**
 * The durable execution claim of a fork or continue of a repository chat's
 * session (REG-3022), keyed by the fork's Core idempotency key; null for a
 * Cowork chat. A Core fork inherits the source session's sandbox, so it is
 * admitted against the sandbox the chat's session is bound to: a session
 * bound to a sandbox the worktree no longer uses is refused (it must be
 * rehomed first), never forked onto the retired one.
 */
async function admitSessionForkExecution(
  userId: number,
  source: {
    readonly worktree: OwnedChatWorktree | null;
    readonly boundCoreSandboxId: string | null;
  },
  idempotencyKey: string,
): Promise<WorktreeExecutionScope | null> {
  if (source.worktree === null) return null;
  if (source.boundCoreSandboxId === null) throw staleChatBindingError();
  return admitChatWorktreeExecution({
    userId,
    worktreeExternalId: source.worktree.externalId,
    kind: 'fork',
    sandboxId: source.boundCoreSandboxId,
    lifecycleRevision: source.worktree.lifecycleRevision,
    idempotencyKey,
  });
}

/**
 * Runs one Core dispatch under its worktree execution claim (none for a
 * Cowork chat): records the dispatch first and settles the claim after,
 * whatever the outcome.
 */
async function dispatchUnderClaim<T>(
  execution: WorktreeExecutionScope | null,
  dispatch: () => Promise<T>,
): Promise<T> {
  if (execution === null) return dispatch();
  try {
    await execution.dispatched();
    return await dispatch();
  } finally {
    await execution.settle();
  }
}

/**
 * Repoint one visible chat onto Core's native continuation fork.
 *
 * The expected source id comes from the terminal bootstrap. It makes a retry
 * after a lost response idempotent even though this write has already moved the
 * row: a row no longer pointing at that source is the completed answer. Core's
 * key covers concurrent invocations that both observed the old pointer.
 *
 * Capability digests deliberately remain untouched. Core inherits the active
 * session config, while a pending digest still describes the next turn Canopy
 * must deliver; clearing or promoting either locally would diverge from the
 * forked session.
 *
 * The replacement keeps the source's conversation protocol (CAN-4002), read
 * from Core rather than from the row or the client. Core fixes it per session,
 * so every retry of one source re-derives the same request and key.
 */
export async function continueCloudChat(
  userId: number,
  chatExternalId: string,
  expectedSourceSessionId: string,
  fastMode?: boolean,
): Promise<CloudChatSummary> {
  // A session a rebuild left on a retired sandbox continues on the current
  // one first (REG-3022 C3): a Core fork would inherit the retired sandbox.
  // The source then no longer matches `expectedSourceSessionId`, so the
  // rehomed chat is the answer and nothing is forked from the old session.
  const { continueStaleWorktreeChat } =
    await import('./cloud-worktree-chat-continuation');
  const source = await continueStaleWorktreeChat(
    userId,
    chatExternalId,
    refusingOlderFormat(
      await getOwnedChatRow(userId, chatExternalId),
      expectedSourceSessionId,
    ),
  );
  // Continuing forks a new Core session, which inherits the source session's
  // sandbox: a repository chat continues only in its worktree (REG-3022).
  const target = {
    workspace: { executionKind: source.workspaceExecutionKind },
    worktree: source.worktree,
  };
  assertCloudExecutionBinding(target);
  if (source.coreAgentSessionId !== expectedSourceSessionId) {
    return toChatSummary(source);
  }
  const continueKey = `cloud-chat-continue:${source.externalId}:${expectedSourceSessionId}`;
  // The worktree's fence, unless this retries a continue whose first attempt
  // is still running: that attempt's claim already holds the fence.
  if (
    source.cloudWorktreeId === null ||
    !(await hasUnsettledWorktreeExecution(
      source.cloudWorktreeId,
      'fork',
      continueKey,
    ))
  ) {
    assertCloudExecutionTarget(target);
  }
  // A guest's continue is pinned to a guest-allowed model, exactly as a fork
  // is (CAN-3026 review). This path mints a NEW Core session that inherits the
  // source's model and answers immediately with `toChatSummary`, so without
  // this the response advertises — and the picker renders — a model the chat's
  // next turn will not actually run, since the read chokepoint
  // (`resolveEffectiveChatModelDefinitionId`) repairs it only at turn time.
  //
  // Resolved AFTER the session-conflict early return above so a no-op continue
  // pays no Core snapshot or catalog read, and is not exposed to a transient
  // guest-model gap it has no reason to fail on.
  const guestModelDefinitionId =
    (await source.resolveModelLibraryAccess()) !== 'unlocked'
      ? await pinGuestChatModelDefinitionId(
          {
            chatId: source.externalId,
            userId,
            accountId: source.accountId,
            coreAgentSessionId: source.coreAgentSessionId,
            modelDefinitionId: source.modelDefinitionId,
            ownerOrganization: source.ownerOrganization,
          },
          // This caller writes the repaired id itself, in the same transaction
          // that rebinds the Core session — so the pin's own compare-and-set
          // would be a redundant second write of the same value.
          { persist: false },
        )
      : undefined;
  // Admission refuses a fenced worktree before any Core call (REG-3022).
  const execution = await admitSessionForkExecution(
    userId,
    source,
    continueKey,
  );
  const forkUnder = async (
    key: string,
    protocolVersion: 1 | 2,
  ): Promise<{ forked: ForkSessionResult; provisioningToken: string }> => {
    const provisioningToken = await beginCloudProvisioning(
      source.workspaceId,
      userId,
      source.id,
      key,
    );
    try {
      const forked = await getCoreFacade().forkAgentSession(
        source.accountId,
        expectedSourceSessionId,
        {
          mode: 'continue',
          startImmediately: false,
          ...(fastMode === undefined ? {} : { fastMode }),
          ...(protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
        },
        key,
      );
      return { forked, provisioningToken };
    } catch (error) {
      await recoverFailedSessionProvisioning(
        {
          workspaceId: source.workspaceId,
          accountId: source.accountId,
          chat: source,
          token: provisioningToken,
          key,
          // A refused v2 fingerprint minted nothing, and the key's holder may
          // be a pre-fix orphan that must not join this chat's history.
          dispatched: protocolVersion !== 2 || !isIdempotencyKeyConflict(error),
        },
        error,
      );
      throw error;
    }
  };
  // Every binary uses `continueKey`, so Core's unique key admits one
  // continuation per source even while pre-fix binaries (which send no
  // protocol) still serve requests. Core fingerprints `protocolVersion`: a v2
  // request meeting a pre-fix v1 fork here is refused rather than duplicated.
  // The source's protocol read and both attempts run under the worktree's
  // one execution claim (REG-3022), which settles whatever they answer.
  const { forked, provisioningToken } = await dispatchUnderClaim(
    execution,
    async (): Promise<Awaited<ReturnType<typeof forkUnder>>> => {
      const protocolVersion = await continuationSourceProtocolVersion(
        source.accountId,
        expectedSourceSessionId,
      );
      // An older-format chat can't continue (CAN-6924): nothing is forked.
      if (protocolVersion !== 2)
        throw conversationProtocolMismatch({
          sessionId: expectedSourceSessionId,
          protocolVersion,
        });
      try {
        return await forkUnder(continueKey, protocolVersion);
      } catch (error) {
        if (!isIdempotencyKeyConflict(error)) throw error;
        const holder = await continuationKeyHolder(
          source.accountId,
          continueKey,
        );
        if (holder === 'v2') throw error;
        // Binding a live pre-fix fork would downgrade the chat; Fork recovers it.
        if (holder === 'pre-fix')
          throw new CloudContinuationReceiptConflictError();
        // A deleted receipt keeps the shared key, so no binary can mint under
        // it again; the v2 request takes its own stable key.
        return forkUnder(
          `cloud-chat-continue-v2:${source.externalId}:${expectedSourceSessionId}`,
          protocolVersion,
        );
      }
    },
  );
  const settled = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, source.workspaceId);
    const current = await tx.cloudChat.findUnique({
      where: { id: source.id },
      include: { workspace: { include: { account: true } } },
    });
    if (!current || current.workspace.account.userId !== userId)
      throw new CloudNotFoundError('chat not found');
    if (
      current.archivedAt !== null ||
      current.purgedAt !== null ||
      current.workspace.archivedAt !== null ||
      current.workspace.purgedAt !== null
    ) {
      if (current.coreAgentSessionId !== forked.agentSessionId)
        await tx.cloudChatCoreSession.upsert({
          where: {
            chatId_coreAgentSessionId: {
              chatId: current.id,
              coreAgentSessionId: forked.agentSessionId,
            },
          },
          create: {
            chatId: current.id,
            coreAgentSessionId: forked.agentSessionId,
            supersededAt: new Date(),
            successorKind: 'ABANDONED',
          },
          update: {},
        });
      await completeCloudProvisioningLocked(
        tx,
        source.workspaceId,
        provisioningToken,
        true,
      );
      return null;
    }
    const recoveredHistory = await tx.cloudChatCoreSession.findUnique({
      where: {
        chatId_coreAgentSessionId: {
          chatId: source.id,
          coreAgentSessionId: forked.agentSessionId,
        },
      },
    });
    const changed = await tx.cloudChat.updateMany({
      where: { id: source.id, coreAgentSessionId: expectedSourceSessionId },
      data: {
        coreAgentSessionId: forked.agentSessionId,
        continuedFromCoreSessionId: expectedSourceSessionId,
        streamAfter: null,
        billedThroughCoreMessageId:
          recoveredHistory?.billedThroughCoreMessageId ?? null,
        usageSettledAt: null,
        // Persist the repaired pin in the same transaction that rebinds the
        // session, so the row, the returned summary, and the next turn's
        // chokepoint all agree on one model.
        ...(guestModelDefinitionId === undefined
          ? {}
          : { modelDefinitionId: guestModelDefinitionId }),
        ...(fastMode === undefined ? {} : { fastMode }),
      },
    });
    if (changed.count === 1)
      await tx.cloudChatCoreSession.deleteMany({
        where: { chatId: source.id, coreAgentSessionId: forked.agentSessionId },
      });
    if (changed.count === 1) {
      // A Core fork carries the source's history, so the chat's transcript
      // never reads this session again (`CORE_FORK`).
      const link = {
        successorKind: 'CORE_FORK',
        successorCoreAgentSessionId: forked.agentSessionId,
      } as const;
      await tx.cloudChatCoreSession.upsert({
        where: {
          chatId_coreAgentSessionId: {
            chatId: source.id,
            coreAgentSessionId: expectedSourceSessionId,
          },
        },
        create: {
          chatId: source.id,
          coreAgentSessionId: expectedSourceSessionId,
          supersededAt: new Date(),
          billedThroughCoreMessageId: current.billedThroughCoreMessageId,
          ...link,
        },
        update: link,
      });
    }
    if (
      changed.count === 0 &&
      current.coreAgentSessionId !== forked.agentSessionId
    )
      await tx.cloudChatCoreSession.upsert({
        where: {
          chatId_coreAgentSessionId: {
            chatId: source.id,
            coreAgentSessionId: forked.agentSessionId,
          },
        },
        create: {
          chatId: source.id,
          coreAgentSessionId: forked.agentSessionId,
          supersededAt: new Date(),
          successorKind: 'ABANDONED',
        },
        update: {},
      });
    await completeCloudProvisioningLocked(
      tx,
      source.workspaceId,
      provisioningToken,
      true,
    );
    const row = await tx.cloudChat.findUnique({ where: { id: source.id } });
    if (!row || row.provisioningState !== 'READY') {
      throw new CloudNotFoundError('chat not found');
    }
    return row;
  });
  if (!settled)
    throw new CloudLifecycleConflictError(
      'Restore the chat before continuing.',
    );
  return toChatSummary({ ...settled, worktree: source.worktree });
}

interface BranchForkRow {
  readonly id: number;
  readonly externalId: string;
  readonly workspaceId: number;
  readonly coreAgentSessionId: string;
  readonly provisioningState: string;
  readonly protocolVersion: number;
  readonly archivedAt: Date | null;
  readonly title: string | null;
  readonly modelDefinitionId: string | null;
  readonly modelSelectionMode: 'MANUAL' | 'AUTO';
  readonly thinkingLevel: string | null;
  readonly fastMode: boolean | null;
  readonly taskChatExternalId: string | null;
  readonly activeCapabilityBundleDigest: string | null;
  readonly pendingCapabilityBundleDigest: string | null;
  readonly createdAt: Date;
  /** The sandbox the fork's session inherits (REG-3022); null for Cowork. */
  readonly boundCoreSandboxId?: string | null;
}

/**
 * The worktree half of claiming a branch fork's row (REG-3022), inside the
 * claim's transaction under the project lock: the fork runs in the source's
 * worktree, on the sandbox the source session is bound to (Core's fork
 * inherits it), as a tab of that worktree's task, since a worktree holds one
 * task. Re-reads the worktree under its lock, fences it as it stands, and
 * admits the fork's durable execution claim. Returns the row's columns.
 */
async function claimForkInWorktreeLocked(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspace: { readonly id: number };
    readonly userId: number;
    readonly worktreeId: number;
    readonly source: {
      readonly externalId: string;
      readonly taskChatExternalId: string | null;
      readonly boundCoreSandboxId: string | null;
    };
    readonly idempotencyKey: string;
    readonly execution: ChatExecutionHolder;
  },
): Promise<{
  taskChatExternalId: string;
  cloudWorktreeId: number;
  boundCoreSandboxId: string;
}> {
  const current = await readWorktreeLocked(
    tx,
    input.worktreeId,
    input.workspace.id,
  );
  assertCloudExecutionTarget({
    workspace: { executionKind: 'REPOSITORY' },
    worktree: toOwnedChatWorktree(current),
  });
  const sandboxId = input.source.boundCoreSandboxId;
  if (sandboxId === null) throw staleChatBindingError();
  const root = input.source.taskChatExternalId ?? input.source.externalId;
  await assertLiveTaskForTab(tx, input.workspace.id, root);
  await assertTabInWorktree(tx, root, current.id);
  input.execution.scope = await admitWorktreeExecutionLocked(tx, current, {
    userId: input.userId,
    worktreeId: current.id,
    kind: 'fork',
    sandboxId,
    lifecycleRevision: current.lifecycleRevision,
    idempotencyKey: input.idempotencyKey,
  });
  return {
    taskChatExternalId: root,
    cloudWorktreeId: current.id,
    boundCoreSandboxId: sandboxId,
  };
}

/**
 * Create a new root task chat from Core's default branch fork.
 *
 * The browser owns a claim id and retains it after a failed request. Canopy
 * derives the row id from that claim plus the source chat/session, binding a
 * retry to its source without another persistence column. The row claims that
 * id before Core is called, and the same id participates in Core's idempotency
 * key, so a lost response or crash converges on one chat and one Core session.
 */
export async function forkCloudChat(
  userId: number,
  chatExternalId: string,
  expectedSourceSessionId: string,
  forkClaimId: string,
  options: {
    readonly agentLineage?: CloudChatAgentLineage;
    /**
     * Called once the fork exists: Core forked its session, or the claim
     * found it already settled. Anything thrown after it comes from a fork
     * that exists, which a retry with the same claim id reaches again.
     */
    readonly onEffect?: () => void;
  } = {},
): Promise<CloudChatSummary> {
  if (!isUuid(forkClaimId)) {
    throw new CloudNotFoundError('chat not found');
  }
  // A Core fork inherits its source's sandbox: a session a rebuild left on a
  // retired one is continued on the current sandbox first (REG-3022 C3), and
  // the fork of the old session is then refused as a stale source.
  const { continueStaleWorktreeChat } =
    await import('./cloud-worktree-chat-continuation');
  const source = await continueStaleWorktreeChat(
    userId,
    chatExternalId,
    refusingOlderFormat(
      await getOwnedChatRow(userId, chatExternalId),
      expectedSourceSessionId,
    ),
  );
  // A branch fork claims a chat row and forks a Core session, which inherits
  // the source session's sandbox: a repository chat's fork runs in the same
  // worktree, as a tab of its task (REG-3022).
  const target = {
    workspace: { executionKind: source.workspaceExecutionKind },
    worktree: source.worktree,
  };
  assertCloudExecutionBinding(target);
  const forkExternalId = branchForkExternalId(
    source.externalId,
    expectedSourceSessionId,
    forkClaimId,
  );
  const forkKey = `cloud-chat-fork:${forkExternalId}:${expectedSourceSessionId}`;
  // The fork's worktree execution claim, admitted with its row (or, on a
  // retry of an unsettled fork, found first); settled after the Core fork.
  const execution: ChatExecutionHolder = { scope: null };
  const title = source.title
    ? `Fork: ${source.title}`.slice(0, MAX_CHAT_TITLE_LENGTH)
    : 'Forked chat';
  // A guest's fork is stamped onto a guest-allowed model instead of copying the
  // source verbatim. The read chokepoint would repair it on the next turn
  // anyway, but this route answers with `toChatSummary` immediately, and a
  // summary naming a model the fork will never run is a lie the picker renders.
  //
  // DEFERRED, not awaited into `claimData` above: `claimData` is built before
  // the reclaim lookup below, and resolving here would (a) make every retry of
  // an already-READY fork pay a Core snapshot + full catalog round-trip for a
  // value the reclaim branch discards, and (b) turn a transient guest-model gap
  // into a 503 on a retry that should idempotently return the existing fork —
  // breaking the very idempotency contract this function is built around.
  const resolveClaimModelDefinitionId = async (): Promise<string | null> =>
    (await source.resolveModelLibraryAccess()) !== 'unlocked'
      ? await resolveGuestProvisioningModelDefinitionId(
          userId,
          source.modelDefinitionId ?? undefined,
          verifiedWorkOwnerForWorkspace(source.ownerOrganization),
          source.accountId,
        )
      : source.modelDefinitionId;
  const claimData = {
    externalId: forkExternalId,
    workspaceId: source.workspaceId,
    coreAgentSessionId: '',
    coreProvisioningTracked: true,
    streamAfter: null,
    billedThroughCoreMessageId: null,
    title,
    modelSelectionMode: source.modelSelectionMode,
    thinkingLevel: source.thinkingLevel,
    fastMode: source.fastMode,
    taskChatExternalId: null,
    ...(options.agentLineage === undefined
      ? {}
      : {
          spawnedByChatExternalId: options.agentLineage.spawnedByChatExternalId,
          agentSpawnDepth: options.agentLineage.depth,
        }),
    provisioningState: 'PENDING',
  } satisfies Prisma.CloudChatUncheckedCreateInput;

  const reclaim = async (
    row: BranchForkRow,
  ): Promise<{ ready: CloudChatSummary } | { claim: BranchForkRow }> => {
    if (row.workspaceId !== source.workspaceId) {
      throw new CloudNotFoundError('chat not found');
    }
    const lost = await prisma.$transaction(async (tx) => {
      await assertLiveWorkspaceForWrite(tx, source.workspaceId, userId);
      if (row.provisioningState !== 'READY') {
        const reclaimed = await reclaimUnderWorktreeLock(
          tx,
          {
            workspaceId: source.workspaceId,
            userId,
            worktreeId: source.cloudWorktreeId,
            kind: 'fork',
            boundCoreSandboxId: row.boundCoreSandboxId ?? null,
            idempotencyKey: forkKey,
            execution,
          },
          async () => {
            const { count } = await tx.cloudChat.updateMany({
              where: {
                id: row.id,
                provisioningState: NOT_SETTLED,
                archivedAt: null,
                purgedAt: null,
              },
              data: { provisioningState: 'PENDING' },
            });
            return count > 0;
          },
        );
        if (reclaimed) return undefined;
      }
      // Read under the lock an archive takes, so the check below sees it.
      return {
        winner: await tx.cloudChat.findUnique({ where: { id: row.id } }),
      };
    });
    if (lost === undefined) return { claim: row };
    const { winner } = lost;
    // A settled fork is the retry's idempotent answer, unless an archive has
    // since taken it (CAN-2849): that is a conflict, not a chat.
    if (winner?.provisioningState === 'READY') {
      options.onEffect?.();
      if (winner.archivedAt !== null || winner.purgedAt !== null)
        throw new CloudLifecycleConflictError(
          'Restore the chat before continuing.',
        );
      return {
        ready: toChatSummary({ ...winner, worktree: source.worktree }),
      };
    }
    throw new CloudNotFoundError('chat not found');
  };

  const existing = await prisma.cloudChat.findUnique({
    where: { externalId: forkExternalId },
  });
  let claimed: { ready: CloudChatSummary } | { claim: BranchForkRow };
  if (existing !== null) {
    claimed = await reclaim(existing);
  } else {
    if (source.coreAgentSessionId !== expectedSourceSessionId) {
      throw new CloudTerminalSourceConflictError();
    }
    // A fresh fork has no earlier attempt to ride: the worktree's fence
    // applies here, and again under the locks with the row claim.
    assertCloudExecutionTarget(target);
    try {
      // Resolve the guest pin HERE, on the fresh-create branch only — this is
      // the one path that actually writes `claimData`, and the only one whose
      // outcome depends on the value. See `resolveClaimModelDefinitionId`.
      // A v2 chat's fork stays v2 (CAN-7747), and a retry of this claim
      // re-sends the protocol its row recorded. An older-format chat can't
      // be forked (CAN-6924): refused before any row or Core session.
      const protocolVersion = await continuationSourceProtocolVersion(
        source.accountId,
        expectedSourceSessionId,
      );
      if (protocolVersion !== 2)
        throw conversationProtocolMismatch({
          sessionId: expectedSourceSessionId,
          protocolVersion,
        });
      const modelDefinitionId = await resolveClaimModelDefinitionId();
      const created = await prisma.$transaction(async (tx) => {
        await assertLiveWorkspaceForWrite(tx, source.workspaceId, userId);
        const currentSource = await tx.cloudChat.findUnique({
          where: { id: source.id },
        });
        if (
          !currentSource ||
          currentSource.archivedAt !== null ||
          currentSource.purgedAt !== null
        )
          throw new CloudLifecycleConflictError(
            'Restore the source chat first.',
          );
        const worktreeColumns =
          source.cloudWorktreeId === null
            ? {}
            : await claimForkInWorktreeLocked(tx, {
                workspace: { id: source.workspaceId },
                userId,
                worktreeId: source.cloudWorktreeId,
                source: {
                  externalId: currentSource.externalId,
                  taskChatExternalId: currentSource.taskChatExternalId,
                  boundCoreSandboxId: currentSource.boundCoreSandboxId ?? null,
                },
                idempotencyKey: forkKey,
                execution,
              });
        return tx.cloudChat.create({
          data: {
            ...claimData,
            // The fork runs the source's bundle with the choices it was built
            // from (REG-3015), as they are under this lock: a fill since the
            // first read may have pinned them (CAN-7661).
            activeCapabilityBundleDigest:
              currentSource.activeCapabilityBundleDigest,
            pendingCapabilityBundleDigest:
              currentSource.pendingCapabilityBundleDigest,
            pluginSelectionOverrides:
              currentSource.pluginSelectionOverrides ?? undefined,
            appliedDefaultsRevision: currentSource.appliedDefaultsRevision,
            catalogBrandId: currentSource.catalogBrandId,
            modelDefinitionId,
            protocolVersion,
            ...worktreeColumns,
          },
        });
      });
      claimed = { claim: created };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const winner = await prisma.cloudChat.findUnique({
        where: { externalId: forkExternalId },
      });
      if (winner === null) throw error;
      claimed = await reclaim(winner);
    }
  }
  const announce = async (
    summary: CloudChatSummary,
  ): Promise<CloudChatSummary> => {
    await publishCloudChatCreated({
      ownerUserId: userId,
      workspaceExternalId: source.workspaceExternalId,
      chatExternalId: summary.externalId,
    });
    // Filed as a new chat, so it answers the selection and defaults stamp the
    // listing would, for a picker opened on it before the next one (CAN-10037).
    return withCapabilityDetail(userId, summary, null);
  };
  if ('ready' in claimed) return announce(claimed.ready);
  const chat = claimed.claim;

  const { provisioningToken, forked } = await dispatchUnderClaim(
    execution.scope,
    async () => {
      const token = await beginCloudProvisioning(
        source.workspaceId,
        userId,
        chat.id,
        forkKey,
      );
      const session = await getCoreFacade()
        .forkAgentSession(
          source.accountId,
          expectedSourceSessionId,
          {
            startImmediately: false,
            ...(chat.protocolVersion === 2
              ? { protocolVersion: 2 as const }
              : {}),
          },
          forkKey,
        )
        .catch(async (error: unknown): Promise<never> => {
          await recoverFailedSessionProvisioning(
            {
              workspaceId: source.workspaceId,
              accountId: source.accountId,
              chat,
              token,
              key: forkKey,
              dispatched: true,
            },
            error,
          );
          await markProvisioningFailed(chat);
          throw error;
        });
      options.onEffect?.();
      return { provisioningToken: token, forked: session };
    },
  );

  await recordMintedSession(
    chat,
    forked.agentSessionId,
    provisioningToken,
  ).catch(async (error: unknown): Promise<never> => {
    await markProvisioningFailed(chat);
    throw error;
  });
  await finalizeProvisionedChat(chat.id).catch((error: unknown): never => {
    throw new CloudProvisioningError(
      chat.externalId,
      forked.agentSessionId,
      error,
    );
  });
  // Read back under the lock an archive takes (CAN-2849), so an archive of
  // the fork or its project is answered as the conflict it is: whether it
  // landed before the settle (which then failed the row) or after it.
  const row = await prisma.$transaction(async (tx) => {
    await assertLiveWorkspaceForWrite(tx, source.workspaceId, userId);
    return tx.cloudChat.findUnique({ where: { id: chat.id } });
  });
  if (row && (row.archivedAt !== null || row.purgedAt !== null))
    throw new CloudLifecycleConflictError(
      'Restore the chat before continuing.',
    );
  if (!row || row.provisioningState !== 'READY') {
    throw new CloudProvisioningError(
      chat.externalId,
      forked.agentSessionId,
      new Error('settled fork chat row could not be read back'),
    );
  }
  return announce(toChatSummary({ ...row, worktree: source.worktree }));
}

/** First line of a prompt, trimmed to something that fits a sidebar row. */
export function deriveChatTitle(prompt: string): string | null {
  const firstLine = prompt.trim().split('\n', 1)[0]?.trim() ?? '';
  if (firstLine.length === 0) return null;
  if (firstLine.length <= DERIVED_TITLE_MAX_LENGTH) return firstLine;
  // Cut on a word boundary when there is one near the limit, so a title reads
  // as a truncated sentence rather than a severed word.
  const clipped = firstLine.slice(0, DERIVED_TITLE_MAX_LENGTH);
  const lastSpace = clipped.lastIndexOf(' ');
  const stem =
    lastSpace > DERIVED_TITLE_MAX_LENGTH / 2
      ? clipped.slice(0, lastSpace)
      : clipped;
  return `${stem.trimEnd()}…`;
}

/**
 * Name an untitled chat from its opening prompt.
 *
 * Guarded on the captured naming generation and `title: null`. An explicit
 * rename or clear invalidates older tasks even when the title is null again.
 * An existing title also prevents a write, so only one background task wins.
 * Naming is best-effort and never a reason to fail the turn that produced it.
 *
 * Returns the title only when this call is the one that APPLIED it, so the
 * caller can hand it to the live client. A guarded-out write returns `null`:
 * the row already carries someone else's title, and echoing ours would re-title
 * the shell with a name the database never held.
 */
export async function nameChatFromPrompt(
  chatExternalId: string,
  prompt: string,
  titleGeneration = 0,
): Promise<string | null> {
  const title = deriveChatTitle(prompt);
  if (title === null || !isUuid(chatExternalId)) return null;
  const named = await prisma.cloudChat.updateMany({
    where: { externalId: chatExternalId, title: null, titleGeneration },
    data: { title },
  });
  return named.count > 0 ? title : null;
}

/** Runs after response; an explicit clear starts a new naming generation. */
export async function nameChatFromFirstMessage(
  chat: OwnedChat,
  acceptedPrompt?: string,
): Promise<void> {
  if (chat.title != null) return;
  try {
    const generation = chat.titleGeneration ?? 0;
    let prompt = acceptedPrompt;
    if (generation === 0) {
      // Before any explicit rename, concurrent tasks agree on the first turn.
      // After a clear, only the newly accepted prompt may name the chat again.
      const messages = await getCoreFacade().listMessages(
        chat.accountId,
        chat.coreAgentSessionId,
        { limit: 32 },
      );
      const first = messages.find((message) => message.role === 'USER');
      prompt = typeof first?.text === 'string' ? first.text : undefined;
    }
    if (prompt !== undefined) {
      const title = await nameChatFromPrompt(chat.chatId, prompt, generation);
      if (title !== null) {
        await upgradeChatTitleFromPrompt(
          chat.chatId,
          prompt,
          title,
          generation,
        );
      }
    } else {
      recordCloudLatency('cosmetic_naming_no_prompt', {
        chatId: chat.chatId,
        agentSessionId: chat.coreAgentSessionId,
      });
    }
  } catch {
    recordCloudLatency('cosmetic_naming_failed', {
      chatId: chat.chatId,
      agentSessionId: chat.coreAgentSessionId,
    });
  }
}

// Shared with the desktop summary helper so cloud and desktop chats receive
// titles in the same style.
const CHAT_TITLE_SYSTEM_PROMPT = SHORT_CHAT_TITLE_SYSTEM_PROMPT;
const CHAT_TITLE_MODEL = 'anthropic/claude-haiku-4.5';
const CHAT_TITLE_MAX_TOKENS = 64;
const CHAT_TITLE_TIMEOUT_MS = 10_000;
const CHAT_TITLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    title: { type: 'string' },
  },
} as const;

function sanitizeGeneratedChatTitle(raw: string): string | null {
  const sanitized = raw
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return sanitized.length > 0 ? sanitized : null;
}

/**
 * Best-effort background upgrade of the instant first-prompt title.
 *
 * The compare-and-set on `derivedTitle` and the captured generation ensures
 * a rename while inference is running always wins. Gateway, timeout, parsing,
 * and persistence failures all preserve the derived title and resolve `null`,
 * because title quality must never be able to fail a paid chat turn.
 */
export async function upgradeChatTitleFromPrompt(
  chatExternalId: string,
  prompt: string,
  derivedTitle: string,
  titleGeneration = 0,
): Promise<string | null> {
  if (
    !isUuid(chatExternalId) ||
    prompt.trim().length === 0 ||
    derivedTitle.length === 0
  ) {
    return null;
  }

  try {
    const llm = new GatewayLlmJson(
      {},
      {
        timeoutMs: CHAT_TITLE_TIMEOUT_MS,
        maxRetries: 0,
        budget: { maxRequests: 1, usedRequests: 0 },
        typedErrors: true,
      },
    );
    const completion = await llm.complete<{ title: string }>({
      model: CHAT_TITLE_MODEL,
      system: CHAT_TITLE_SYSTEM_PROMPT,
      user: `<user_message_to_summarize>${prompt}</user_message_to_summarize>`,
      schema: CHAT_TITLE_SCHEMA,
      maxTokens: CHAT_TITLE_MAX_TOKENS,
    });
    const title = sanitizeGeneratedChatTitle(completion.value.title);
    if (title === null) return null;

    const upgraded = await prisma.cloudChat.updateMany({
      where: {
        externalId: chatExternalId,
        title: derivedTitle,
        titleGeneration,
      },
      data: { title },
    });
    if (upgraded.count === 0) return null;
    // A repository worktree's root chat asks for its placeholder branch to be
    // named after the task (REG-3022 C8). Only a request: the rename runs
    // after the turn ends. Bounded and best effort; it never throws.
    await recordPendingBranchRename(chatExternalId, prompt, titleGeneration);
    return title;
  } catch (error) {
    logger.warn('cloud chat title upgrade failed', {
      chatExternalId,
      error,
    });
    return null;
  }
}

/** Read one owned, live chat through the canonical summary projection. */
export async function getChatSummary(
  userId: number,
  chatExternalId: string,
): Promise<CloudChatSummary> {
  return withCapabilityDetail(
    userId,
    toChatSummary(await getOwnedChatRow(userId, chatExternalId)),
    null,
  );
}

/** Rename a chat — the sidebar's "Set label". `null` clears the custom title. */
type ChatRow = Awaited<ReturnType<typeof prisma.cloudChat.update>>;

/** A chat row's update, with the task feed revision it appended (0 for none). */
type ChatRowWrite = (
  rowId: number,
  data: Prisma.CloudChatUpdateInput,
) => Promise<{ updated: ChatRow; feedRevision: number }>;

const writeChatRow: ChatRowWrite = async (rowId, data) => ({
  updated: await prisma.cloudChat.update({ where: { id: rowId }, data }),
  feedRevision: 0,
});

/**
 * A chat row's update in its own transaction, with the revision of the task
 * feed batch it appended (CAN-6346), so a client can order the change among
 * the feed's events. The feed's trigger is deferred to commit; it runs here
 * at once, right after the update. This writes one chat row, so the
 * trigger's chat-then-scope lock order holds, and the task's scope then stays
 * locked until commit: its revision is this change's. A change to no column
 * the feed watches (here, the title and the model) appends no batch and
 * answers 0.
 */
const writeChatRowInFeed: ChatRowWrite = (rowId, data) =>
  prisma.$transaction(async (tx) => {
    const [before] = await tx.$queryRaw<
      { title: string | null; model_definition_id: string | null }[]
    >`SELECT "title", "model_definition_id" FROM "cloud_chats" WHERE "id" = ${rowId} FOR UPDATE`;
    const updated = await tx.cloudChat.update({ where: { id: rowId }, data });
    if (
      before === undefined ||
      (before.title === updated.title &&
        before.model_definition_id === updated.modelDefinitionId)
    )
      return { updated, feedRevision: 0 };
    await tx.$executeRaw`SET CONSTRAINTS "cloud_chat_feed_record" IMMEDIATE`;
    const root = updated.taskChatExternalId ?? updated.externalId;
    const [batch] = await tx.$queryRaw<{ revision: bigint }[]>`
      SELECT "scope"."revision"
      FROM "cloud_chat_feed_scopes" AS "scope"
      JOIN "cloud_chats" AS "root" ON "root"."id" = "scope"."cloud_chat_id"
      JOIN "cloud_chat_feed_batches" AS "batch"
        ON "batch"."scope_id" = "scope"."id" AND "batch"."revision" = "scope"."revision"
      WHERE "root"."external_id" = ${root}::uuid
        AND "batch"."chat_external_id" = ${updated.externalId}::uuid`;
    return {
      updated,
      feedRevision: batch === undefined ? 0 : Number(batch.revision),
    };
  });

export async function renameChat(
  userId: number,
  chatExternalId: string,
  title: string | null,
): Promise<CloudChatSummary> {
  return (await renameChatWith(writeChatRow, userId, chatExternalId, title))
    .summary;
}

/** Renames a chat, with the task feed revision the rename appended (CAN-6346). */
export function renameChatInFeed(
  userId: number,
  chatExternalId: string,
  title: string | null,
): Promise<{ summary: CloudChatSummary; feedRevision: number }> {
  return renameChatWith(writeChatRowInFeed, userId, chatExternalId, title);
}

async function renameChatWith(
  write: ChatRowWrite,
  userId: number,
  chatExternalId: string,
  title: string | null,
): Promise<{ summary: CloudChatSummary; feedRevision: number }> {
  const row = await getOwnedChatRow(userId, chatExternalId);
  const { updated, feedRevision } = await write(row.id, {
    title,
    titleGeneration: { increment: 1 },
  });
  return {
    summary: toChatSummary({ ...updated, worktree: row.worktree }),
    feedRevision,
  };
}

/** Persist a chat's selected model before its next turn. */
export async function setChatModel(
  user: number | (BrowserFeatureFlagUser & { id: number }),
  chatExternalId: string,
  modelDefinitionId: string | null,
): Promise<CloudChatSummary> {
  return (
    await setChatModelWith(
      writeChatRow,
      user,
      chatExternalId,
      modelDefinitionId,
    )
  ).summary;
}

/**
 * Sets a chat's model, with the task feed revision the change appended
 * (CAN-6346).
 */
export function setChatModelInFeed(
  user: number | (BrowserFeatureFlagUser & { id: number }),
  chatExternalId: string,
  modelDefinitionId: string | null,
): Promise<{ summary: CloudChatSummary; feedRevision: number }> {
  return setChatModelWith(
    writeChatRowInFeed,
    user,
    chatExternalId,
    modelDefinitionId,
  );
}

async function setChatModelWith(
  write: ChatRowWrite,
  user: number | (BrowserFeatureFlagUser & { id: number }),
  chatExternalId: string,
  modelDefinitionId: string | null,
): Promise<{ summary: CloudChatSummary; feedRevision: number }> {
  const userId = typeof user === 'number' ? user : user.id;
  // Ownership comes first so a caller cannot probe model availability or
  // policy through a chat it cannot see.
  const row = await getOwnedChatRow(userId, chatExternalId);
  const verifiedOwner = verifiedWorkOwnerForWorkspace(row.ownerOrganization);
  if (modelDefinitionId !== null)
    modelDefinitionId = await resolveCloudGatewaySelection(
      { userId, owner: verifiedOwner, accountId: row.accountId },
      modelDefinitionId,
    );
  // A guest cannot select a model at all (CAN-3026) — including clearing it to
  // null, which would hand model choice back to the persona default. The route
  // gates are the fast path; this is the authority every caller goes through.
  await assertModelLibrarySelection(
    userId,
    row.ownerIsGuest,
    modelDefinitionId,
    await row.resolveModelLibraryAccess(),
    verifiedOwner,
  );
  if (modelDefinitionId === null) {
    const { updated, feedRevision } = await write(row.id, {
      modelDefinitionId: null,
      modelSelectionMode: 'MANUAL',
      ...(row.fastMode ? { fastMode: false } : {}),
    });
    return {
      summary: toChatSummary({ ...updated, worktree: row.worktree }),
      feedRevision,
    };
  }
  const owner =
    typeof user === 'number'
      ? verifiedOwner
      : await resolvePolicyOwner(user, verifiedOwner);
  const catalog = await loadCloudModelCatalogForUser(userId, {
    owner,
    workOwner: verifiedOwner,
    modelLibrary: 'unlocked',
  });
  const option = catalog.models.find(
    (candidate) => candidate.id === modelDefinitionId,
  );
  if (!option) {
    // Preserve the policy service's 403 for a blocked id while mapping an
    // otherwise hidden/internal/unknown model to the mutation's 400.
    await assertCoreModelAllowedForUser(
      userId,
      modelDefinitionId,
      owner,
      verifiedOwner,
    );
    throw new CloudInvalidModelError();
  }
  // Re-check after catalog construction to close a policy-change race.
  await assertCoreModelAllowedForUser(
    userId,
    modelDefinitionId,
    owner,
    verifiedOwner,
  );

  const { updated, feedRevision } = await write(row.id, {
    modelDefinitionId,
    modelSelectionMode: 'MANUAL',
    // An explicit empty declaration means the new model cannot carry the
    // previous model's sticky thinking override.
    ...(option.thinkingLevels?.length === 0 ? { thinkingLevel: null } : {}),
    ...(row.fastMode && option.fastModeSupported !== true
      ? { fastMode: false }
      : {}),
  });
  return {
    summary: toChatSummary({ ...updated, worktree: row.worktree }),
    feedRevision,
  };
}

/** Enable or disable per-turn Auto selection without clearing the concrete model. */
export async function setChatModelSelectionMode(
  userId: number,
  chatExternalId: string,
  mode: 'manual' | 'auto',
): Promise<CloudChatSummary> {
  const row = await getOwnedChatRow(userId, chatExternalId);
  if (mode === 'auto')
    await assertModelLibrarySelection(
      userId,
      row.ownerIsGuest,
      undefined,
      await row.resolveModelLibraryAccess(),
      verifiedWorkOwnerForWorkspace(row.ownerOrganization),
    );
  const updated = await prisma.cloudChat.update({
    where: { id: row.id },
    data: { modelSelectionMode: mode === 'auto' ? 'AUTO' : 'MANUAL' },
  });
  return toChatSummary({ ...updated, worktree: row.worktree });
}

/**
 * Soft-archive a chat: it leaves every listing, and Core keeps the session and
 * its transcript. Never a hard delete — a chat is paid-for history.
 *
 * Archiving a TASK chat takes its tabs with it. A tab whose parent is gone
 * projects as its own worktree (the sidebar groups on
 * `taskChatExternalId ?? externalId` and falls back when the parent is
 * missing), so leaving them behind would scatter the task the user just removed
 * back across the sidebar as orphan rows.
 */
export async function archiveChat(
  userId: number,
  chatExternalId: string,
): Promise<void> {
  await setChatLifecycle(userId, chatExternalId, 'archived');
}

/** Close one tab, promoting a surviving sibling when the task owner closes. */
export async function closeChatTab(
  userId: number,
  chatExternalId: string,
): Promise<void> {
  const owned = await getOwnedChatRow(userId, chatExternalId);
  await prisma.$transaction((tx) => closeChatTabLocked(tx, userId, owned));
  // A closed tab's delegates stop once the close committed (CAN-6301).
  await (
    await import('./cloud-managed-delegation')
  ).stopDelegatesOfRetiredChat(userId, chatExternalId, 'chat');
}

/**
 * `closeChatTab` in the caller's transaction (a keyed web core close,
 * CAN-6109). `workspaceExternalId`, when given, must still name the chat's
 * project under its lock: a chat a combine moved since is not found.
 */
export async function closeChatTabIn(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
  { workspaceExternalId }: { readonly workspaceExternalId?: string } = {},
): Promise<void> {
  const owned = isUuid(chatExternalId)
    ? await tx.cloudChat.findUnique({
        where: { externalId: chatExternalId.toLowerCase() },
        select: { id: true, workspaceId: true },
      })
    : null;
  if (!owned) throw new CloudNotFoundError('chat not found');
  await closeChatTabLocked(tx, userId, owned, workspaceExternalId);
}

/** Takes the project lock; the owner is re-checked under it. */
async function closeChatTabLocked(
  tx: Prisma.TransactionClient,
  userId: number,
  owned: { readonly id: number; readonly workspaceId: number },
  workspaceExternalId?: string,
): Promise<void> {
  // Serialize tab closes in this workspace. Re-read the relationship after
  // the lock: another close may have promoted this tab while we waited.
  await tx.$queryRaw`SELECT id FROM cloud_workspaces WHERE id = ${owned.workspaceId} FOR UPDATE`;
  const row = await tx.cloudChat.findUnique({ where: { id: owned.id } });
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: owned.workspaceId },
    include: { account: true },
  });
  if (
    workspaceExternalId !== undefined &&
    workspace?.externalId !== workspaceExternalId
  )
    throw new CloudNotFoundError('chat not found');
  if (
    !workspace ||
    workspace.account.userId !== userId ||
    workspace.archivedAt !== null ||
    workspace.purgedAt !== null ||
    !row ||
    row.archivedAt !== null ||
    row.purgedAt !== null
  )
    return;
  // A delegated child's row is archived only once Core has closed or
  // stopped its delegation (CAN-6298), never by closing it as a tab.
  if (row.delegationClaimedAt !== null)
    throw new CloudLifecycleConflictError('Stop the delegate instead.');
  if (row.cloudWorktreeId !== null) {
    await lockCloudWorktree(tx, row.cloudWorktreeId, owned.workspaceId);
    const worktree = await tx.cloudWorktree.findUnique({
      where: { id: row.cloudWorktreeId },
      select: { rootChatExternalId: true, firstMessage: true },
    });
    if (
      worktree?.rootChatExternalId === row.externalId &&
      cloudWorktreeFirstMessagePending(worktree.firstMessage)
    ) {
      throw new CloudLifecycleConflictError(
        'This chat still has a pending first message.',
      );
    }
  }
  if (row.taskChatExternalId !== null) {
    const root = await tx.cloudChat.findUnique({
      where: { externalId: row.taskChatExternalId },
    });
    if (!root || root.archivedAt !== null || root.purgedAt !== null) return;
  }
  let promotedTo: string | undefined;
  if (row.taskChatExternalId === null) {
    const successor = await tx.cloudChat.findFirst({
      where: {
        workspaceId: row.workspaceId,
        archivedAt: null,
        purgedAt: null,
        provisioningState: 'READY',
        delegationClaimedAt: null,
        taskChatExternalId: row.externalId,
      },
      orderBy: { externalId: 'asc' },
      select: { externalId: true },
    });
    await replaceCloudItemGroupMemberLocked(
      tx,
      workspace,
      row.externalId,
      successor?.externalId,
    );
    if (successor) {
      promotedTo = successor.externalId;
      await tx.cloudChat.updateMany({
        where: {
          workspaceId: row.workspaceId,
          externalId: { not: successor.externalId },
          taskChatExternalId: row.externalId,
        },
        data: { taskChatExternalId: successor.externalId },
      });
      await tx.cloudChat.updateMany({
        where: {
          workspaceId: row.workspaceId,
          externalId: successor.externalId,
          archivedAt: null,
          purgedAt: null,
        },
        data: { taskChatExternalId: null },
      });
      // New-chat watchers on the task follow it to its new root (CAN-6310).
      await tx.cloudAgentWatcher.updateMany({
        where: {
          status: { in: ['ACTIVE', 'FIRING'] },
          trigger: 'project_new_chat_started',
          targetWorktreeExternalId: row.externalId,
        },
        data: { targetWorktreeExternalId: successor.externalId },
      });
    }
  }
  await tx.cloudChat.updateMany({
    where: { id: row.id, archivedAt: null },
    data: {
      archivedAt: new Date(),
      ...(promotedTo === undefined ? {} : { taskChatExternalId: promotedTo }),
    },
  });
}

/**
 * Soft-archive a workspace. Its chats are left untouched: every listing filters
 * on the workspace's own `archivedAt`, and both ownership gates — `getOwnedChat`
 * for the Core-addressing reads and `getOwnedChatRow` for the local writes —
 * walk to the workspace, so nothing under an archived workspace stays reachable.
 *
 * Reachability is all this revokes. The workspace's Core sandbox is NOT
 * released (the facade has no such call), which is why it keeps its slot in the
 * fresh-sandbox bound, and its chats' Core sessions survive, which is why the
 * usage sweep keeps reconciling them.
 */
export async function archiveWorkspace(
  userId: number,
  workspaceExternalId: string,
): Promise<void> {
  await setWorkspaceLifecycle(userId, workspaceExternalId, 'archived');
}

/**
 * Read a stored `default_plugin_selections` value back into the protocol
 * shape. The column is written through `parsePluginSelectionsInput`, so a
 * value that fails to parse now is either a hand-edited row or a format an
 * older writer used. Degrade to "no defaults" rather than throwing: a chat
 * create must not be blocked by a preference it can simply not apply.
 */
export function storedPluginSelections(
  workspaceExternalId: string,
  value: Prisma.JsonValue | null,
): RemoteControlChatTabPluginSelections | null {
  if (value === null) return null;
  const parsed = parsePluginSelectionsInput(value);
  if (!parsed.ok) {
    logger.warn('cloud workspace default plugin selections are unreadable', {
      workspaceExternalId,
      error: parsed.error,
    });
    return null;
  }
  return parsed.selections;
}

function storedStarterPrompts(
  workspaceExternalId: string,
  value: Prisma.JsonValue | null,
): WorkspaceTemplateStarterPrompt[] | null {
  if (value === null) return null;
  const parsed = validateWorkspaceTemplateStarterPrompts(value);
  if (!parsed.ok) {
    logger.warn('cloud workspace starter prompts are unreadable', {
      workspaceExternalId,
      error: parsed.error,
    });
    return null;
  }
  return parsed.starterPrompts;
}

function storedStartPage(
  workspaceExternalId: string,
  value: Prisma.JsonValue | null,
): ProjectStartPage | null {
  if (value === null) return null;
  if (!isProjectStartPage(value)) {
    logger.warn('cloud workspace start page is unreadable', {
      workspaceExternalId,
    });
    return null;
  }
  return value;
}

/**
 * A ref's owner as stored (CAN-6235): only when it names an organization, so
 * a person's own refs keep exactly the shape they were stored in before.
 */
function storableRefOwner(owner: SelectionRefOwner | undefined): {
  owner?: Prisma.InputJsonObject;
} {
  return owner
    ? { owner: { type: owner.type, organizationId: owner.organizationId } }
    : {};
}

/**
 * Project normalized selections into the plain JSON object Prisma writes.
 * Built field by field rather than handed over wholesale: the protocol type
 * has no index signature (and carries a deprecated `bundleIds` alias), so
 * this is also what pins exactly which keys reach the column, including
 * normalized unresolved Try it capabilities only when non-empty.
 */
export function toStorablePluginSelections(
  selections: RemoteControlChatTabPluginSelections,
): Prisma.InputJsonObject {
  const unresolvedCapabilities = normalizeTryItCapabilities(
    selections.unresolvedCapabilities ?? [],
  );
  return {
    ...(unresolvedCapabilities.length === 0
      ? {}
      : {
          unresolvedCapabilities: unresolvedCapabilities.map((entry) => ({
            kind: entry.kind,
            sourceId: entry.sourceId,
            catalogId: entry.catalogId,
            name: entry.name,
          })),
        }),
    collectionIds: [...selections.collectionIds],
    skillRefs: selections.skillRefs.map((ref) => ({
      sourceId: ref.sourceId,
      skillName: ref.skillName,
      ...storableRefOwner(ref.owner),
    })),
    pluginRefs: selections.pluginRefs.map((ref) => ({
      marketplaceId: ref.marketplaceId,
      pluginName: ref.pluginName,
      ...storableRefOwner(ref.owner),
    })),
    mcpServerRefs: (selections.mcpServerRefs ?? []).map((ref) => ({
      serverId: ref.serverId,
      configId: ref.configId,
      ...storableRefOwner(ref.owner),
    })),
    ...(selections.mcpHttpAuthPreferences === undefined
      ? {}
      : {
          mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences.map(
            (preference) => ({
              target: { ...preference.target },
              handler: preference.handler,
            }),
          ),
        }),
  };
}

function toStorablePluginSelectionOverrides(
  overrides: PluginSelectionOverrides,
): Prisma.InputJsonObject {
  return {
    added: toStorablePluginSelections(overrides.added),
    removed: toStorablePluginSelections(overrides.removed),
  };
}

function toWorkspaceSettings(
  workspace: Prisma.CloudWorkspaceGetPayload<{ include: { account: true } }>,
  /** The repository rows the owned read loaded (immutable from settings). */
  repositories: readonly CloudWorkspaceRepositoryDetailRow[],
  ownedAccountId: number,
): CloudWorkspaceSettings {
  return {
    ...workspaceChatsHome(workspace, ownedAccountId),
    defaultModelDefinitionId: workspace.defaultModelDefinitionId ?? null,
    deletionRetentionDays: workspace.deletionRetentionDays,
    externalId: workspace.externalId,
    name: workspace.name,
    description: workspace.description,
    color: workspace.color,
    defaultAgentInstructions: workspace.defaultAgentInstructions,
    defaultPluginSelections: storedPluginSelections(
      workspace.externalId,
      workspace.defaultPluginSelections,
    ),
    ...(workspace.defaultPluginSelections !== null &&
    !parsePluginSelectionsInput(workspace.defaultPluginSelections).ok
      ? { defaultPluginSelectionsUnreadable: true as const }
      : {}),
    defaultPluginSelectionsRevision:
      workspace.defaultPluginSelectionsRevision ?? 0,
    starterPrompts: storedStarterPrompts(
      workspace.externalId,
      workspace.starterPrompts,
    ),
    startPage: storedStartPage(workspace.externalId, workspace.startPage),
    seededFromBlueprintExternalId: workspace.seededFromBlueprintExternalId,
    sharedTemplateExternalId: workspace.sharedTemplateExternalId,
    sharedTemplateContentHash: workspace.sharedTemplateContentHash,
    hostModeEnabled: workspace.hostModeEnabled,
    hostPorts: workspace.hostPorts,
    egressAllowedHosts: workspace.egressAllowedHosts ?? [],
    createdAtMs: workspace.createdAt.getTime(),
    executionKind: workspace.executionKind,
    repository: storedRepositoryDto(workspace, repositories),
  };
}

/**
 * The repository DTO of a stored workspace row. A REPOSITORY row whose stored
 * state fails the browser contract stays identifiable as REPOSITORY with a
 * null repository (never Cowork); the anomaly is logged by id only.
 */
function storedRepositoryDto(
  workspace: Parameters<typeof toCloudWorkspaceRepositoryDto>[0] & {
    readonly externalId: string;
  },
  repositories: readonly CloudWorkspaceRepositoryDetailRow[],
): CloudWorkspaceRepositoryDto | null {
  const repository = toCloudWorkspaceRepositoryDto(workspace, repositories);
  if (repository === null && workspace.executionKind === 'REPOSITORY') {
    logger.warn('cloud repository workspace has an unreadable stored state', {
      workspaceExternalId: workspace.externalId,
    });
  }
  return repository;
}

function workspaceSettingsPatchData(
  patch: CloudWorkspaceSettingsPatch,
): Partial<
  Pick<
    Prisma.CloudWorkspaceUncheckedCreateInput,
    | 'name'
    | 'description'
    | 'color'
    | 'defaultAgentInstructions'
    | 'defaultModelDefinitionId'
    | 'defaultPluginSelections'
    | 'starterPrompts'
    | 'startPage'
    | 'hostModeEnabled'
    | 'hostPorts'
    | 'deletionRetentionDays'
    | 'egressAllowedHosts'
  >
> {
  const data: Partial<
    Pick<
      Prisma.CloudWorkspaceUncheckedCreateInput,
      | 'name'
      | 'description'
      | 'color'
      | 'defaultAgentInstructions'
      | 'defaultModelDefinitionId'
      | 'defaultPluginSelections'
      | 'starterPrompts'
      | 'startPage'
      | 'hostModeEnabled'
      | 'hostPorts'
      | 'deletionRetentionDays'
      | 'egressAllowedHosts'
    >
  > = {};
  if (patch.deletionRetentionDays !== undefined)
    data.deletionRetentionDays = patch.deletionRetentionDays;
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.color !== undefined) data.color = patch.color;
  if (patch.defaultModelDefinitionId !== undefined) {
    data.defaultModelDefinitionId = patch.defaultModelDefinitionId;
  }
  if (patch.defaultAgentInstructions !== undefined) {
    data.defaultAgentInstructions = patch.defaultAgentInstructions;
  }
  if (patch.defaultPluginSelections !== undefined) {
    // `Prisma.DbNull` rather than `null`: on a `Json?` column a bare `null` is
    // ambiguous between the SQL NULL and the JSON `null` literal, and only the
    // former reads back as "no defaults".
    data.defaultPluginSelections =
      patch.defaultPluginSelections === null
        ? Prisma.DbNull
        : toStorablePluginSelections(patch.defaultPluginSelections);
  }
  if (patch.starterPrompts !== undefined) {
    data.starterPrompts =
      patch.starterPrompts === null
        ? Prisma.DbNull
        : patch.starterPrompts.map((prompt) => ({
            id: prompt.id,
            text: prompt.text,
          }));
  }
  if (patch.startPage !== undefined) {
    data.startPage =
      patch.startPage === null
        ? Prisma.DbNull
        : {
            kind: patch.startPage.kind,
            ...(patch.startPage.kind === 'file'
              ? {
                  ...(patch.startPage.repoId === undefined
                    ? {}
                    : { repoId: patch.startPage.repoId }),
                  path: patch.startPage.path,
                }
              : { url: patch.startPage.url }),
          };
  }
  if (patch.hostModeEnabled !== undefined) {
    data.hostModeEnabled = patch.hostModeEnabled;
  }
  if (patch.hostPorts !== undefined) data.hostPorts = [...patch.hostPorts];
  if (patch.egressAllowedHosts !== undefined)
    data.egressAllowedHosts = [...patch.egressAllowedHosts];
  return data;
}

/**
 * Completes a hidden workspace-template reservation in one conditional write.
 * This deliberately does not use the public settings ownership gate because
 * an in-progress reservation is archived and therefore unreachable there.
 * The account owner, active claim token, incomplete pin, and archived state
 * form the internal authorization and lifecycle boundary.
 */
export async function completeClaimedWorkspaceTemplateInstallation(input: {
  userId: number;
  workspaceId: number;
  claimToken: string;
  pinnedContentHash: string;
  settings: CloudWorkspaceSettingsPatch;
}): Promise<boolean> {
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, input.workspaceId);
    const result = await tx.cloudWorkspace.updateMany({
      where: {
        id: input.workspaceId,
        account: { userId: input.userId },
        archivedAt: { not: null },
        purgedAt: null,
        expiresAt: null,
        installedFromTemplateContentHash: null,
        installedFromTemplateClaimToken: input.claimToken,
      },
      data: {
        ...workspaceSettingsPatchData(input.settings),
        ...CLOUD_WORKSPACE_REVISION_BUMP,
        archivedAt: null,
        installedFromTemplateContentHash: input.pinnedContentHash,
        installedFromTemplateClaimToken: null,
        installedFromTemplateClaimedAt: null,
      },
    });
    return result.count === 1;
  });
}

/**
 * The ports a workspace's host settings actually declare on its Core sandbox:
 * the stored list while host mode is on, and `null` (Core's "clear") while it
 * is off. An empty list also reads as `null` — the contract treats the two
 * identically, and collapsing them here keeps the changed-detection below from
 * issuing a no-op Core call for `[]` → off.
 */
export function effectiveHostPorts(row: {
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
}): readonly number[] | null {
  return row.hostModeEnabled && row.hostPorts.length > 0 ? row.hostPorts : null;
}

export function hostPortsEqual(
  left: readonly number[] | null,
  right: readonly number[] | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.length === right.length &&
    left.every((port, index) => port === right[index])
  );
}

/**
 * How many times one request re-issues a Core port declaration while
 * concurrent saves keep moving the target. Bounded so a pathological write
 * loop cannot pin a request open; exhausting it falls back to the durable
 * `hostPortsSyncPending` marker rather than spinning.
 */
const HOST_PORTS_SYNC_MAX_ATTEMPTS = 3;

/** What a request managed to reconcile Core to. */
interface HostPortsSyncResult {
  /** Core carries the row's current declaration as of the last read. */
  readonly converged: boolean;
  /** The host settings Core was last reconciled against. */
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  /** Generation of the drift marker observed by the final convergence read. */
  readonly hostPortsSyncGeneration: number;
}

/**
 * Declare ports on a workspace's sandbox, then re-read the row and re-declare
 * while a concurrent save has moved the effective ports underneath.
 *
 * Saves are deliberately NOT serialized per workspace, so two overlapping
 * requests can otherwise land their Core PATCHes out of order and leave the
 * sandbox carrying the LOSER's declaration — with host mode that means ports
 * still forwarded after the newer save turned Host off. Re-reading after each
 * PATCH and pushing the row's current value converges on the latest persisted
 * declaration instead of on whichever request happened to finish last, without
 * a lock and without two requests ping-ponging at each other (each stops as
 * soon as Core matches the row).
 *
 * `declare` propagates its failure; the caller owns the fallback. Exhausting
 * the attempt bound answers `converged: false`, which the callers treat the
 * same as a failed sync: mark the drift durably so a later save repairs it.
 */
async function convergeSandboxHostPorts(
  workspaceId: number,
  initialPorts: readonly number[] | null,
  declare: (ports: readonly number[] | null) => Promise<void>,
): Promise<HostPortsSyncResult> {
  let ports = initialPorts;
  let hostModeEnabled = initialPorts !== null;
  let hostPorts: readonly number[] = initialPorts ?? [];
  let hostPortsSyncGeneration = 0;
  for (let attempt = 0; attempt < HOST_PORTS_SYNC_MAX_ATTEMPTS; attempt += 1) {
    await declare(ports);
    const row = await prisma.cloudWorkspace.findUnique({
      where: { id: workspaceId },
    });
    if (row) {
      hostModeEnabled = row.hostModeEnabled;
      hostPorts = row.hostPorts;
      hostPortsSyncGeneration = row.hostPortsSyncGeneration;
    }
    const current = row ? effectiveHostPorts(row) : ports;
    if (hostPortsEqual(current, ports)) {
      return {
        converged: true,
        hostModeEnabled,
        hostPorts,
        hostPortsSyncGeneration,
      };
    }
    ports = current;
  }
  return {
    converged: false,
    hostModeEnabled,
    hostPorts,
    hostPortsSyncGeneration,
  };
}

/** Core calls a request keeps in flight across a project's worktree sandboxes. */
const WORKTREE_SANDBOX_CORE_CONCURRENCY = 4;

/** `task` over `items`, at most `limit` at a time, results in item order. */
async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += limit) {
    results.push(
      ...(await Promise.all(items.slice(start, start + limit).map(task))),
    );
  }
  return results;
}

/** The host settings and drift marker generation a convergence observed. */
interface HostPortsObservation {
  readonly hostPortsSyncGeneration: number;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
}

/**
 * Record that a workspace's sandboxes may not carry its host settings, so any
 * later save re-attempts the sync (`hostPortsSyncPending`). Best effort: the
 * caller already has a warning to give.
 */
async function markHostPortsDrift(workspaceId: number): Promise<void> {
  await prisma.cloudWorkspace
    .updateMany({
      where: { id: workspaceId },
      data: {
        hostPortsSyncPending: true,
        hostPortsSyncGeneration: { increment: 1 },
      },
    })
    .catch(() => undefined);
}

/**
 * Generation-safe compare-and-clear of the drift marker, never an id-only or
 * value-only clear: a concurrent save that failed ITS sync may have re-marked
 * the row after our last read, even after settings cycled to the same values.
 * The generation guard admits only the exact marker this reconciliation
 * observed; a newer failure survives for the next save to act on.
 */
async function clearHostPortsDrift(
  workspaceId: number,
  observed: HostPortsObservation,
): Promise<void> {
  await prisma.cloudWorkspace.updateMany({
    where: {
      id: workspaceId,
      hostPortsSyncPending: true,
      hostPortsSyncGeneration: observed.hostPortsSyncGeneration,
      hostModeEnabled: observed.hostModeEnabled,
      hostPorts: { equals: [...observed.hostPorts] },
    },
    data: { hostPortsSyncPending: false },
  });
}

/**
 * What READY publication recorded before converging a worktree sandbox's
 * ports onto the project's current Host settings (REG-3022).
 */
export interface WorktreeHostPortsIntent {
  /** The ports the sandbox was created with (its spec's); never rewritten. */
  readonly frozenPorts: readonly number[] | null;
  /**
   * The drift marker generation this intent set, cleared once Core carries
   * the current settings. Null when a marker was already pending: that one
   * stays for the next save.
   */
  readonly markerGeneration: number | null;
}

/**
 * Records, in the caller's transaction and under its project lock, that a
 * worktree sandbox about to be published READY was created with ports the
 * project's current Host settings no longer declare. The project-wide sync
 * converges READY worktrees only, so a save made while the worktree was
 * CREATING never reached it. The intent is the project's drift marker, set
 * before any Core call: if the convergence never runs or fails, the next Host
 * save re-declares on every READY worktree. Null when the settings still
 * match the creation ports: nothing to converge.
 */
export async function recordWorktreeHostPortsIntentLocked(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  frozenPorts: readonly number[] | null,
): Promise<WorktreeHostPortsIntent | null> {
  const row = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: {
      hostModeEnabled: true,
      hostPorts: true,
      hostPortsSyncPending: true,
      hostPortsSyncGeneration: true,
    },
  });
  if (row === null) return null;
  if (hostPortsEqual(effectiveHostPorts(row), frozenPorts)) return null;
  await tx.cloudWorkspace.updateMany({
    where: { id: workspaceId },
    data: {
      hostPortsSyncPending: true,
      hostPortsSyncGeneration: { increment: 1 },
    },
  });
  return {
    frozenPorts,
    markerGeneration: row.hostPortsSyncPending
      ? null
      : row.hostPortsSyncGeneration + 1,
  };
}

/**
 * Converges the project's CURRENT desired host ports onto one worktree
 * sandbox that a job just made usable (REG-3022): a rebuild's verified
 * candidate before its cutover (C3), and a worktree whose READY publication
 * follows a setup the convergence skipped (`convergeWorktreeHostPorts` reads
 * READY worktrees only, so ports saved while it was CREATING or recovering
 * never reached it). The sandbox was created with the ports frozen in its
 * spec (`frozenPorts`, part of Core's create fingerprint, which this never
 * rewrites); nothing is called when the desired ports still equal them.
 * `declare` makes the Core call (the job verifies its guard inside it), never
 * under a database lock. Best effort, like every host-port sync: a failure,
 * or a save that keeps outpacing the bounded attempts, marks the project's
 * drift marker (the next save re-declares on every worktree) and answers
 * `converged: false`; it never throws for a Core failure. Once converged it
 * clears the marker generation the caller's intent set (`markerGeneration`,
 * READY publication's), and no other. `ports` is the declaration it
 * converged to (or meant to), which a rebuild's cutover compares again under
 * the project lock.
 */
export async function convergeWorktreeSandboxDesiredHostPorts(input: {
  readonly workspaceId: number;
  readonly frozenPorts: readonly number[] | null;
  readonly declare: (ports: readonly number[] | null) => Promise<void>;
  readonly markerGeneration?: number | null;
}): Promise<{
  readonly converged: boolean;
  readonly ports: readonly number[] | null;
}> {
  const row = await prisma.cloudWorkspace.findUnique({
    where: { id: input.workspaceId },
    select: { hostModeEnabled: true, hostPorts: true },
  });
  if (row === null) return { converged: false, ports: input.frozenPorts };
  const desired = effectiveHostPorts(row);
  if (hostPortsEqual(desired, input.frozenPorts)) {
    await clearIntendedHostPortsDrift(input, row);
    return { converged: true, ports: desired };
  }
  try {
    const synced = await convergeSandboxHostPorts(
      input.workspaceId,
      desired,
      input.declare,
    );
    if (synced.converged) {
      await clearIntendedHostPortsDrift(input, synced);
      return { converged: true, ports: effectiveHostPorts(synced) };
    }
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    logger.warn('worktree sandbox host ports not converged', {
      workspaceId: input.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await markHostPortsDrift(input.workspaceId);
  return { converged: false, ports: desired };
}

/** Clears the drift marker an intent set, for the settings Core now carries. */
async function clearIntendedHostPortsDrift(
  input: {
    readonly workspaceId: number;
    readonly markerGeneration?: number | null;
  },
  settings: {
    readonly hostModeEnabled: boolean;
    readonly hostPorts: readonly number[];
  },
): Promise<void> {
  if (input.markerGeneration === undefined || input.markerGeneration === null) {
    return;
  }
  await clearHostPortsDrift(input.workspaceId, {
    hostPortsSyncGeneration: input.markerGeneration,
    hostModeEnabled: settings.hostModeEnabled,
    hostPorts: settings.hostPorts,
  });
}

/** What converging the ports onto one worktree sandbox came to. */
type WorktreePortsOutcome =
  | { readonly kind: 'converged'; readonly observed: HostPortsObservation }
  | { readonly kind: 'moving' }
  | { readonly kind: 'failed' };

/** Whether every observation is the same marker over the same settings. */
function sameHostPortsObservation(
  observations: readonly HostPortsObservation[],
): boolean {
  const [first, ...rest] = observations;
  return (
    first !== undefined &&
    rest.every(
      (next) =>
        next.hostPortsSyncGeneration === first.hostPortsSyncGeneration &&
        next.hostModeEnabled === first.hostModeEnabled &&
        hostPortsEqual(next.hostPorts, first.hostPorts),
    )
  );
}

/**
 * The REPOSITORY half of the host-port sync (REG-3022): a repository project
 * owns no shared sandbox, so the saved declaration is converged onto the
 * sandbox of EVERY READY worktree instead, each through the same bounded
 * re-read loop as the Cowork sandbox and the same facade call. That call
 * declares ports and, on a running session, applies them live; it never wakes
 * a stopped sandbox, so neither does this.
 *
 * Best effort, like the project sandbox: a worktree that fails or keeps being
 * outpaced by concurrent saves marks the project's drift marker (the marker is
 * project-wide; the retry is idempotent per sandbox, so a later save simply
 * re-declares on all of them) and comes back as one warning, while the save and
 * the other worktrees stand. A worktree whose sandbox is lost or being rebuilt
 * is skipped: its recovery applies the then-current ports to the new sandbox.
 * The marker clears only when every worktree converged, and only for the exact
 * generation observed.
 */
async function convergeWorktreeHostPorts(input: {
  readonly userId: number;
  readonly workspaceId: number;
  readonly coreContextAccountId: string;
  readonly declaredPorts: readonly number[] | null;
  /** The row the save wrote, as the marker's baseline. */
  readonly saved: HostPortsObservation & {
    readonly hostPortsSyncPending: boolean;
  };
}): Promise<string[] | undefined> {
  const { workspaceId, declaredPorts, saved } = input;
  const rows = await prisma.cloudWorktree.findMany({
    where: {
      cloudWorkspaceId: workspaceId,
      state: 'READY',
      archivedAt: null,
      purgedAt: null,
      coreSandboxId: { not: null },
    },
    select: {
      externalId: true,
      coreSandboxId: true,
      sandboxRecoveryNeededAt: true,
      recoveryProgress: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const targets = rows.flatMap((row) =>
    row.coreSandboxId === null ||
    row.sandboxRecoveryNeededAt !== null ||
    row.recoveryProgress !== null
      ? []
      : [{ externalId: row.externalId, coreSandboxId: row.coreSandboxId }],
  );
  const outcomes = await mapWithLimit(
    targets,
    WORKTREE_SANDBOX_CORE_CONCURRENCY,
    async (target): Promise<WorktreePortsOutcome> => {
      try {
        const synced = await convergeSandboxHostPorts(
          workspaceId,
          declaredPorts,
          async (ports) => {
            await getCoreFacade().updateSandboxPorts(
              input.coreContextAccountId,
              target.coreSandboxId,
              ports === null ? null : [...ports],
            );
          },
        );
        return synced.converged
          ? { kind: 'converged', observed: synced }
          : { kind: 'moving' };
      } catch (error) {
        logger.warn('worktree host ports were saved but not synced to core', {
          userId: input.userId,
          workspaceId,
          worktreeId: target.externalId,
          coreSandboxId: target.coreSandboxId,
          error: error instanceof Error ? error.message : String(error),
        });
        // Same benign case as the project sandbox: a 404 on a CLEAR means Core
        // predates the ports feature, so no declaration exists to drift from.
        if (
          declaredPorts === null &&
          error instanceof CoreApiError &&
          error.status === 404
        ) {
          return { kind: 'converged', observed: saved };
        }
        return { kind: 'failed' };
      }
    },
  );

  if (outcomes.some((outcome) => outcome.kind === 'failed')) {
    await markHostPortsDrift(workspaceId);
    return [
      'Host settings were saved, but a worktree sandbox could not be updated. Save again to retry.',
    ];
  }
  if (outcomes.some((outcome) => outcome.kind === 'moving')) {
    // Writes kept outpacing the bounded attempts: reconciliation is genuinely
    // deferred, so mark the drift AND warn.
    await markHostPortsDrift(workspaceId);
    return [
      'Host settings were saved, but another change landed at the same time and a worktree sandbox may not match yet. Save again to reconcile it.',
    ];
  }
  if (saved.hostPortsSyncPending) {
    const observations = outcomes.flatMap((outcome) =>
      outcome.kind === 'converged' ? [outcome.observed] : [],
    );
    // Without any worktree sandbox there is nothing left to drift from. With
    // several, only one marker observed by all of them is safe to clear.
    if (observations.length === 0) {
      await clearHostPortsDrift(workspaceId, saved);
    } else if (sameHostPortsObservation(observations)) {
      await clearHostPortsDrift(workspaceId, observations[0]);
    }
  }
  return undefined;
}

/**
 * Transaction options for writes that change cloud plugin selections: a
 * workspace defaults write, and the removal of an account MCP connection
 * that strips its server from every selection.
 */
export const CLOUD_SELECTIONS_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 30_000,
} as const;

/** Rounds of re-reading chats whose guarded overrides write missed. */
const LEGACY_NORMALIZATION_MAX_ATTEMPTS = 3;

const LEGACY_CHAT_SELECT = {
  id: true,
  activeCapabilityBundleDigest: true,
  pendingCapabilityBundleDigest: true,
  capabilityBundleStateVersion: true,
  capabilityBundleDeliveryLease: {
    select: { acceptanceUnknownAt: true, deliveredDigest: true },
  },
} satisfies Prisma.CloudChatSelect;

type LegacyChat = Prisma.CloudChatGetPayload<{
  select: typeof LEGACY_CHAT_SELECT;
}>;

type GuardedChat = Pick<
  LegacyChat,
  'id' | 'capabilityBundleStateVersion' | 'capabilityBundleDeliveryLease'
>;

function hasUnresolvedDelivery(chat: GuardedChat): boolean {
  return Boolean(chat.capabilityBundleDeliveryLease?.acceptanceUnknownAt);
}

/**
 * The bundle a pre-override chat's selection is read from: the one it will
 * run next. While a Core handoff is unresolved that is the delivered bundle,
 * which the handoff hid from the chat row.
 */
function legacyBundleDigest(chat: LegacyChat): string | null {
  if (hasUnresolvedDelivery(chat)) {
    return (
      chat.capabilityBundleDeliveryLease?.deliveredDigest ??
      chat.activeCapabilityBundleDigest
    );
  }
  return (
    chat.pendingCapabilityBundleDigest ?? chat.activeCapabilityBundleDigest
  );
}

/**
 * Replace one chat's overrides, guarded on the capability version and the
 * overrides (`read`) it was read with; false when the guard missed.
 */
async function writeGuardedChatOverrides(
  tx: Prisma.TransactionClient,
  chat: GuardedChat,
  read: Prisma.CloudChatWhereInput['pluginSelectionOverrides'],
  overrides: PluginSelectionOverrides,
): Promise<boolean> {
  const pluginSelectionOverrides =
    toStorablePluginSelectionOverrides(overrides);
  const guard = {
    id: chat.id,
    capabilityBundleStateVersion: chat.capabilityBundleStateVersion,
    pluginSelectionOverrides: read,
  };
  // An unresolved handoff freezes the capability version: its resolution
  // requires the exact version the handoff left, so bumping it would wedge
  // the chat. Every capability writer is fenced off until then, and the
  // resolution itself bumps the version, so the guard alone keeps a stale
  // writer from replacing these overrides.
  const written = hasUnresolvedDelivery(chat)
    ? await tx.cloudChat.updateMany({
        where: {
          ...guard,
          capabilityBundleDeliveryLease: {
            is: { acceptanceUnknownAt: { not: null } },
          },
        },
        data: { pluginSelectionOverrides },
      })
    : await tx.cloudChat.updateMany({
        where: {
          ...guard,
          OR: [
            { capabilityBundleDeliveryLease: { is: null } },
            {
              capabilityBundleDeliveryLease: {
                is: { acceptanceUnknownAt: null },
              },
            },
          ],
        },
        data: {
          pluginSelectionOverrides,
          capabilityBundleStateVersion: { increment: 1 },
        },
      });
  return written.count > 0;
}

/**
 * Give every pre-override chat in a workspace explicit overrides derived
 * against the defaults it has been running under, before those defaults
 * change (REG-3015), so it keeps exactly the selection its bundle has and
 * only defaults added from then on reach it. Deriving them lazily after the
 * change, against the NEW defaults, would count a removed default the chat
 * only inherited as the chat's own addition and keep it. Each write is
 * guarded like a capability transition and bumps the version, so a
 * reconciliation that read the chat before this write cannot overwrite it.
 *
 * Every such chat must be pinned before the revision advances, so none is
 * skipped: a chat without a bundle selected nothing and leaves every outgoing
 * default out; a chat whose bundle is missing or unreadable has an unknown
 * selection, so it gets empty overrides (no explicit pick can be derived, and
 * it then simply inherits); and a chat whose guarded write missed is re-read
 * and retried. One that keeps moving past the bounded rounds refuses the
 * whole change.
 */
async function normalizeLegacyChatSelectionOverrides(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  defaults: RemoteControlChatTabPluginSelections | null,
  onlyChatId?: number,
): Promise<boolean> {
  const where = {
    workspaceId,
    purgedAt: null,
    pluginSelectionOverrides: { equals: Prisma.DbNull },
    ...(onlyChatId === undefined ? {} : { id: onlyChatId }),
  };
  let pending = await tx.cloudChat.findMany({
    where,
    select: LEGACY_CHAT_SELECT,
  });
  const requested = new Set<string>();
  const details = new Map<string, CloudChatCapabilityDetails>();
  let changed = false;
  for (let attempt = 0; pending.length > 0; attempt += 1) {
    if (attempt === LEGACY_NORMALIZATION_MAX_ATTEMPTS) {
      throw new CloudWorkspaceDefaultsConflictError(
        WORKSPACE_DEFAULTS_CONFLICT_CODES.chatsBusy,
      );
    }
    const unread = pending.flatMap((chat): string[] => {
      const digest = legacyBundleDigest(chat);
      if (digest === null || requested.has(digest)) return [];
      requested.add(digest);
      return [digest];
    });
    if (unread.length > 0) {
      for (const [digest, detail] of await getCapabilityBundleDetailsByDigests(
        unread,
        tx,
      )) {
        details.set(digest, detail);
      }
    }
    const missed: number[] = [];
    for (const chat of pending) {
      const digest = legacyBundleDigest(chat);
      const bundle = digest === null ? undefined : details.get(digest);
      const overrides =
        digest !== null && bundle === undefined
          ? NO_PLUGIN_SELECTION_OVERRIDES
          : legacyPluginSelectionOverrides(bundle?.selections, defaults);
      const written = await writeGuardedChatOverrides(
        tx,
        chat,
        { equals: Prisma.DbNull },
        overrides,
      );
      changed = changed || written;
      if (!written) missed.push(chat.id);
    }
    pending =
      missed.length === 0
        ? []
        : await tx.cloudChat.findMany({
            where: { ...where, id: { in: missed } },
            select: LEGACY_CHAT_SELECT,
          });
  }
  return changed;
}

interface WorkspacePluginDefaultsWrite {
  /** Derives the new defaults from the ones stored under the lock. */
  readonly next: (
    current: RemoteControlChatTabPluginSelections | null,
  ) => RemoteControlChatTabPluginSelections | null;
  /** Other workspace fields written in the same update. */
  readonly data?: Prisma.CloudWorkspaceUncheckedUpdateInput;
  /** Refuses the write when the stored revision is not this one. */
  readonly expectedRevision?: number;
  /**
   * Add repository: refuse (`cloud-worktree-combining`) while a combine names
   * the workspace, its plugin defaults being in the compatibility key.
   */
  readonly combineBarrier?: true;
}

/**
 * Write a workspace's default plugins (REG-3015) inside the caller's
 * transaction, under the workspace lock, so the check, the chat
 * normalization, and the defaults write land together or not at all. The
 * stored defaults are re-read under the lock: comparing against the unlocked
 * read could miss a concurrent change and skip the revision bump. When the
 * refs change, the workspace's pre-override chats are pinned against the
 * outgoing defaults first and the revision advances; a reorder or re-save of
 * the same refs is not a change, so it advances nothing.
 */
export async function writeWorkspacePluginDefaults(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  write: WorkspacePluginDefaultsWrite,
): Promise<Prisma.CloudWorkspaceGetPayload<{ include: { account: true } }>> {
  await lockCloudWorkspace(tx, workspaceId);
  if (write.combineBarrier === true) {
    await assertWorkspaceNotCombining(tx, workspaceId);
  }
  const current = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: {
      externalId: true,
      defaultPluginSelections: true,
      defaultPluginSelectionsRevision: true,
    },
  });
  if (current === null) throw new CloudNotFoundError('workspace not found');
  if (
    write.expectedRevision !== undefined &&
    (current.defaultPluginSelectionsRevision ?? 0) !== write.expectedRevision
  ) {
    throw new CloudWorkspaceDefaultsConflictError(
      WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
    );
  }
  const previous = storedPluginSelections(
    current.externalId,
    current.defaultPluginSelections,
  );
  const next = write.next(previous);
  const changed = !samePluginSelections(previous, next);
  if (changed) {
    await normalizeLegacyChatSelectionOverrides(tx, workspaceId, previous);
  }
  return tx.cloudWorkspace.update({
    where: { id: workspaceId },
    data: {
      ...write.data,
      defaultPluginSelections:
        next === null ? Prisma.DbNull : toStorablePluginSelections(next),
      ...(changed ? { defaultPluginSelectionsRevision: { increment: 1 } } : {}),
    },
    include: { account: true },
  });
}

export type ManagedWorkspacePluginPruneResult =
  | {
      readonly status: 'applied';
      readonly changed: boolean;
      readonly defaults: RemoteControlChatTabPluginSelections | null;
      readonly revision: number;
    }
  | { readonly status: 'conflict' }
  | { readonly status: 'not_found' };

/** Prune workspace defaults under a caller-owned transaction. */
export async function pruneWorkspaceDefaultPluginSelectionsInTransaction(
  tx: Prisma.TransactionClient,
  userId: number,
  workspaceId: number,
  expectedRevision: number,
  drop: RemoteControlChatTabPluginSelections,
): Promise<ManagedWorkspacePluginPruneResult> {
  await lockCloudWorkspace(tx, workspaceId);
  await assertWorkspaceNotCombining(tx, workspaceId);
  const current = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: {
      id: true,
      externalId: true,
      archivedAt: true,
      purgedAt: true,
      defaultPluginSelections: true,
      defaultPluginSelectionsRevision: true,
      account: { select: { userId: true } },
    },
  });
  if (
    current === null ||
    current.account.userId !== userId ||
    current.archivedAt !== null ||
    current.purgedAt !== null
  ) {
    return { status: 'not_found' };
  }
  const revision = current.defaultPluginSelectionsRevision ?? 0;
  if (revision !== expectedRevision) return { status: 'conflict' };
  const previous = storedPluginSelections(
    current.externalId,
    current.defaultPluginSelections,
  );
  const next =
    previous === null
      ? null
      : {
          ...subtractPluginSelections(previous, drop),
          ...(previous.mcpHttpAuthPreferences === undefined
            ? {}
            : { mcpHttpAuthPreferences: previous.mcpHttpAuthPreferences }),
        };
  const changed = !samePluginSelections(previous, next);
  const updated = await writeWorkspacePluginDefaults(tx, workspaceId, {
    combineBarrier: true,
    expectedRevision,
    next: () => next,
  });
  return {
    status: 'applied',
    changed,
    defaults: storedPluginSelections(
      updated.externalId,
      updated.defaultPluginSelections,
    ),
    revision: updated.defaultPluginSelectionsRevision ?? 0,
  };
}

/** Write a settings patch that carries default plugins (REG-3015). */
async function updateWorkspaceWithPluginDefaults(
  workspaceId: number,
  next: RemoteControlChatTabPluginSelections | null,
  data: Prisma.CloudWorkspaceUncheckedUpdateInput,
  expectedRevision: number | undefined,
): Promise<Prisma.CloudWorkspaceGetPayload<{ include: { account: true } }>> {
  return prisma.$transaction(async (tx) => {
    // Plugin defaults are in a combine's compatibility key (Task 5b).
    return writeWorkspacePluginDefaults(tx, workspaceId, {
      next: () => next,
      data,
      expectedRevision,
      combineBarrier: true,
    });
  }, CLOUD_SELECTIONS_TRANSACTION_OPTIONS);
}

/**
 * Drop capabilities confirmed gone (REG-3042) from a workspace's default
 * plugins, through the same locked, revision-guarded write a settings save
 * uses, so the drop advances the revision and every chat that inherited them
 * rebuilds without them. Answers the new defaults and revision, or null when
 * the defaults moved since `expectedRevision`; the next rebuild tries again.
 */
export async function pruneWorkspaceDefaultPluginSelections(
  userId: number,
  workspaceExternalId: string,
  /** Null prunes the defaults as they are now, under the workspace lock. */
  expectedRevision: number | null,
  drop: RemoteControlChatTabPluginSelections,
): Promise<{
  readonly defaults: RemoteControlChatTabPluginSelections | null;
  readonly revision: number;
} | null> {
  const workspace = await getOwnedWorkspaceRow(userId, workspaceExternalId);
  try {
    const updated = await prisma.$transaction(async (tx) => {
      // A combine froze these defaults in its compatibility key: the
      // prune waits for it (null below), never moving them mid-combine.
      return writeWorkspacePluginDefaults(tx, workspace.id, {
        combineBarrier: true,
        next: (current) =>
          current === null
            ? null
            : {
                ...subtractPluginSelections(current, drop),
                ...(current.mcpHttpAuthPreferences === undefined
                  ? {}
                  : {
                      mcpHttpAuthPreferences: current.mcpHttpAuthPreferences,
                    }),
              },
        ...(expectedRevision === null ? {} : { expectedRevision }),
      });
    }, CLOUD_SELECTIONS_TRANSACTION_OPTIONS);
    return {
      defaults: storedPluginSelections(
        updated.externalId,
        updated.defaultPluginSelections,
      ),
      revision: updated.defaultPluginSelectionsRevision ?? 0,
    };
  } catch (error) {
    if (error instanceof CloudWorkspaceDefaultsConflictError) return null;
    if (
      error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-combining'
    ) {
      return null;
    }
    throw error;
  }
}

export type { WorkspaceMcpAccountAddSkip } from './workspace-mcp-account-add';

/**
 * Whether a curated connection of the caller's is usable under the request's
 * brand, as chats load it (REG-3042): the request's brand must list the
 * server for cloud use, and the brand it was made under must still list it.
 * Other connections, and none, pass here; the guarded add
 * checks ownership and state under its locks. Runs on the root client before
 * that transaction, since a catalog cache miss reads the database too.
 */
export async function mcpAccountBrandUsable(
  userId: number,
  ref: { readonly serverId: string; readonly configId: string },
  brandExternalId: string,
): Promise<boolean> {
  const connection = await prisma.mcpConnection.findUnique({
    where: {
      userId_serverKey_configId: {
        userId,
        serverKey: ref.serverId,
        configId: ref.configId,
      },
    },
    select: { kind: true, brand: { select: { key: true } } },
  });
  if (connection === null || connection.kind !== 'CURATED') return true;
  // Cloud chats leave out a curated server the request's brand no longer
  // lists, or lists for desktop only, whichever brand made the connection.
  if (
    (
      await missingCloudUsableCuratedMcpKeys(brandExternalId, [ref.serverId])
    ).has(ref.serverId)
  )
    return false;
  return connectionBrandListsServer(
    connection.brand?.key ?? null,
    brandExternalId,
    ref.serverId,
  );
}

/**
 * Turn on one of the person's own accounts of a connector in a cloud
 * workspace's default plugins, only where none of their accounts of it is
 * chosen yet (CAN-8460, Use here), inside the caller's transaction so a keyed
 * caller commits the write and its receipt together. The account is checked
 * under its connection lock, which its removal takes before pruning its refs,
 * and then the owner, the stored defaults and the guard under the workspace
 * lock, in removal's order. A skip writes nothing: the defaults and their
 * revision stay as they are. Refuses `CloudNotFoundError` for a workspace
 * that isn't the caller's, `CloudMcpAccountRefError` when `ref` isn't one of
 * the caller's own connections of the server, and
 * `CloudWorkspaceDefaultsLimitError` when the defaults would no longer read
 * back (their refs are at the limit).
 */
export async function addWorkspaceMcpAccount(
  tx: Prisma.TransactionClient,
  userId: number,
  workspaceExternalId: string,
  input: {
    readonly ref: { readonly serverId: string; readonly configId: string };
    readonly replaceConfigIds: readonly string[];
    readonly onlyIfNoneSelected: boolean;
    /** The organization the caller read the recommendation for. */
    readonly expectedOrganizationId?: string;
  },
): Promise<{
  readonly written: boolean;
  readonly skipped?: WorkspaceMcpAccountAddSkip;
}> {
  await lockPersonalConnection(tx, {
    userId,
    serverKey: input.ref.serverId,
    configId: input.ref.configId,
  });
  // The row lock too: a disconnect updates the row without the advisory
  // lock, so it lands before this read or waits for this transaction.
  await tx.$queryRaw`SELECT id FROM mcp_connections WHERE user_id = ${userId} AND server_key = ${input.ref.serverId} AND config_id = ${input.ref.configId} FOR UPDATE`;
  const connection = await tx.mcpConnection.findUnique({
    where: {
      userId_serverKey_configId: {
        userId,
        serverKey: input.ref.serverId,
        configId: input.ref.configId,
      },
    },
    select: { ownerType: true, enabled: true, status: true },
  });
  // Only the caller's own account of the server: Use here never picks
  // someone else's account or an organization's connection.
  if (connection === null || connection.ownerType !== 'USER')
    throw new CloudMcpAccountRefError();
  // Turned off or signed out since the page read it: chats would skip it,
  // so the member fixes the account first and nothing is written.
  if (!connection.enabled || connection.status !== 'CONNECTED')
    throw new CloudMcpAccountUnusableError();
  // Read through the transaction, never the root client, which may need the
  // connection this transaction holds.
  const workspace = isUuid(workspaceExternalId)
    ? await tx.cloudWorkspace.findUnique({
        where: { externalId: workspaceExternalId },
        select: { id: true },
      })
    : null;
  if (workspace === null) throw new CloudNotFoundError('workspace not found');
  await lockCloudWorkspace(tx, workspace.id);
  const current = await tx.cloudWorkspace.findUnique({
    where: { id: workspace.id },
    select: {
      externalId: true,
      archivedAt: true,
      purgedAt: true,
      defaultPluginSelections: true,
      account: { select: { userId: true } },
      ownerOrganization: { select: { externalId: true } },
    },
  });
  if (
    current === null ||
    current.archivedAt !== null ||
    current.purgedAt !== null ||
    current.account.userId !== userId
  )
    throw new CloudNotFoundError('workspace not found');
  // A member removed from the owner organization no longer acts for it, even
  // before the workspace is archived: the organization isn't theirs to serve.
  if (
    current.ownerOrganization !== null &&
    (await liveOrganizationMembershipId(tx, userId, {
      externalId: current.ownerOrganization.externalId,
    })) === null
  )
    return { written: false, skipped: 'ownerChanged' };
  const decision = decideWorkspaceMcpAccountAdd(
    {
      previous: storedPluginSelections(
        current.externalId,
        current.defaultPluginSelections,
      ),
      storedValuePresent: current.defaultPluginSelections !== null,
      ownerOrganizationId: current.ownerOrganization?.externalId ?? null,
    },
    input,
  );
  if (decision.kind === 'skip')
    return { written: false, skipped: decision.skipped };
  if (decision.kind === 'unchanged') return { written: false };
  const { next } = decision;
  // What is stored must read back: past the parser's limits the whole set
  // would become unreadable, so refuse instead of writing it.
  if (!parsePluginSelectionsInput(toStorablePluginSelections(next)).ok)
    throw new CloudWorkspaceDefaultsLimitError();
  await writeWorkspacePluginDefaults(tx, workspace.id, {
    combineBarrier: true,
    next: () => next,
  });
  return { written: true };
}

/** An `mcpServerRefs` entry. */
interface McpServerRef {
  readonly serverId: string;
  readonly configId: string;
}

function isMcpServerRef(
  candidate: { serverId: string; configId: string },
  ref: McpServerRef,
): boolean {
  return (
    candidate.serverId === ref.serverId && candidate.configId === ref.configId
  );
}

/** `selections` without `ref` or an auth preference for it. */
function withoutMcpServerRef(
  selections: RemoteControlChatTabPluginSelections,
  ref: McpServerRef,
): RemoteControlChatTabPluginSelections {
  return {
    ...selections,
    mcpServerRefs: (selections.mcpServerRefs ?? []).filter(
      (candidate) => !isMcpServerRef(candidate, ref),
    ),
    ...(selections.mcpHttpAuthPreferences === undefined
      ? {}
      : {
          mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences.filter(
            (preference) =>
              preference.target.kind !== 'standalone' ||
              !isMcpServerRef(preference.target, ref),
          ),
        }),
  };
}

const OVERRIDES_CHAT_SELECT = {
  ...LEGACY_CHAT_SELECT,
  pluginSelectionOverrides: true,
} satisfies Prisma.CloudChatSelect;

/** Most chats one fill keeps as they are; with more, it changes nothing. */
const KEPT_CHATS_MAX = 1000;

/**
 * Apply {@link keepOverridesMcpServerChoice} to a locked workspace's chats, before a
 * fill moves its defaults from `previous` to `next` in this transaction. A
 * chat created before overrides is pinned first: what it runs is its choice.
 */
export async function keepChatMcpServerChoices(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  serverId: string,
  previous: RemoteControlChatTabPluginSelections | null,
  next: RemoteControlChatTabPluginSelections,
): Promise<void> {
  const locked = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM cloud_chats
    WHERE workspace_id = ${workspaceId} AND purged_at IS NULL
      AND (plugin_selection_overrides IS NULL OR jsonb_path_exists(
        plugin_selection_overrides,
        '$.*.mcpServerRefs[*] ? (@.serverId == $server || @.serverId starts with "account:")',
        jsonb_build_object('server', ${serverId}::text)))
    ORDER BY id LIMIT ${KEPT_CHATS_MAX + 1} FOR UPDATE`;
  if (locked.length > KEPT_CHATS_MAX)
    throw new Error(`More than ${KEPT_CHATS_MAX} chats to keep as they are`);
  await normalizeLegacyChatSelectionOverrides(tx, workspaceId, previous);
  const chats = await tx.cloudChat.findMany({
    where: { id: { in: locked.map(({ id }) => id) } },
    select: OVERRIDES_CHAT_SELECT,
  });
  for (const chat of chats) {
    const read = chat.pluginSelectionOverrides;
    const overrides = parsePluginSelectionOverrides(read);
    if (read === null || overrides === null) continue;
    const kept = keepOverridesMcpServerChoice(
      overrides,
      serverId,
      previous,
      next,
    );
    if (samePluginSelectionOverrides(overrides, kept)) continue;
    // Only a handoff resolved meanwhile can miss: its lease isn't locked.
    if (!(await writeGuardedChatOverrides(tx, chat, { equals: read }, kept)))
      throw new CloudWorkspaceDefaultsConflictError(
        WORKSPACE_DEFAULTS_CONFLICT_CODES.chatsBusy,
      );
  }
}

/**
 * Take `ref` out of the additions and removals of every chat its owner holds
 * with overrides. A curated server has other accounts, so there the ref stays
 * turned off: it reaches nothing any more, and records that the chat chose
 * (CAN-7661). Guarded like the legacy normalization, on the version and on
 * the exact overrides read, so a write that landed in between is re-read and
 * retried; one that keeps moving past the bounded rounds refuses the removal.
 */
async function removeMcpServerRefFromChatOverrides(
  tx: Prisma.TransactionClient,
  userId: number,
  ref: McpServerRef,
): Promise<void> {
  const contains = [{ serverId: ref.serverId, configId: ref.configId }];
  const where = {
    workspace: { account: { userId } },
    purgedAt: null,
    OR: [
      {
        pluginSelectionOverrides: {
          path: ['added', 'mcpServerRefs'],
          array_contains: contains,
        },
      },
      {
        pluginSelectionOverrides: {
          path: ['removed', 'mcpServerRefs'],
          array_contains: contains,
        },
      },
    ],
  } satisfies Prisma.CloudChatWhereInput;
  // Rows are written in id order, so concurrent removals lock them alike.
  let pending = await tx.cloudChat.findMany({
    where,
    select: OVERRIDES_CHAT_SELECT,
    orderBy: { id: 'asc' },
  });
  for (let attempt = 0; pending.length > 0; attempt += 1) {
    if (attempt === LEGACY_NORMALIZATION_MAX_ATTEMPTS) {
      throw new CloudWorkspaceDefaultsConflictError(
        WORKSPACE_DEFAULTS_CONFLICT_CODES.chatsBusy,
      );
    }
    const missed: number[] = [];
    for (const chat of pending) {
      const read = chat.pluginSelectionOverrides;
      const overrides = parsePluginSelectionOverrides(read);
      if (read === null || overrides === null) continue;
      const removed = withoutMcpServerRef(overrides.removed, ref);
      if (!ref.serverId.startsWith('custom:'))
        removed.mcpServerRefs?.push(...contains);
      const next = {
        added: withoutMcpServerRef(overrides.added, ref),
        removed,
      };
      if (samePluginSelectionOverrides(overrides, next)) continue;
      const written = await writeGuardedChatOverrides(
        tx,
        chat,
        { equals: read },
        next,
      );
      if (!written) missed.push(chat.id);
    }
    pending =
      missed.length === 0
        ? []
        : await tx.cloudChat.findMany({
            where: { ...where, id: { in: missed } },
            select: OVERRIDES_CHAT_SELECT,
            orderBy: { id: 'asc' },
          });
  }
}

/**
 * Take an account MCP server out of every cloud selection its owner holds
 * (REG-3015), inside the caller's transaction: used when a custom connection
 * is deleted, since its key dies with the row. First each owned workspace
 * whose defaults carry it, locked in ascending id order and written through
 * the same path as a settings save, so its pre-override chats are pinned
 * against the outgoing defaults and its revision advances; then the additions
 * and removals of every owned chat, including the ones just pinned. A
 * pre-override chat in any other workspace is not rewritten: its selection
 * lives only in its pinned bundle, which the producer already skips the
 * missing server from when it is rebuilt.
 *
 * Throws `CloudWorkspaceDefaultsConflictError` (`chatsBusy`) when a chat kept
 * moving; the caller's transaction then changes nothing and a retry clears it.
 *
 * With `filledBy`, only the projects whose stored fill names that connection
 * give up the ref (CAN-7661), and chats keep their own picks: "All projects"
 * put it there for that account, so it must not reach another one.
 */
export async function removeMcpServerRefFromCloudSelections(
  tx: Prisma.TransactionClient,
  userId: number,
  ref: McpServerRef,
  filledBy?: string,
): Promise<void> {
  const workspaces = await tx.cloudWorkspace.findMany({
    where: {
      account: { userId },
      purgedAt: null,
      defaultPluginSelections: {
        path: ['mcpServerRefs'],
        array_contains: [{ serverId: ref.serverId, configId: ref.configId }],
      },
      ...(filledBy === undefined
        ? {}
        : {
            mcpScopeFills: {
              path: [ref.serverId, 'filled', 'connectionId'],
              equals: filledBy,
            },
          }),
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const workspace of workspaces) {
    await writeWorkspacePluginDefaults(tx, workspace.id, {
      next: (current) =>
        current === null ? null : withoutMcpServerRef(current, ref),
    });
  }
  if (filledBy === undefined)
    await removeMcpServerRefFromChatOverrides(tx, userId, ref);
}

/** The settings dialog's read (REG-2847). */
export async function getWorkspaceSettings(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
): Promise<CloudWorkspaceSettings> {
  const workspace = await getOwnedWorkspaceRow(
    userId,
    workspaceExternalId,
    requestContext,
  );
  return toWorkspaceSettings(
    workspace,
    workspace.repositories,
    workspace.account.id,
  );
}

/**
 * The settings dialog's write (REG-2847): a partial update over the five
 * editable fields, answered with the settings as they now stand. Absent keys
 * are untouched and explicit `null`s clear — the route has already validated
 * every value, so this owns only ownership and persistence.
 *
 * Instruction changes deliberately do NOT fan out to existing chats. A chat's
 * capability bundle is pinned at claim time, and re-stamping live chats would
 * rewrite the toolset of sessions already running under it. New chats pick the
 * instructions up at create; an existing chat picks them up the next time its
 * bundle is rebuilt, which is what a capability hot-swap does.
 *
 * Plugin default changes DO reach existing chats (REG-3015), but never a live
 * session directly: they advance `defaultPluginSelectionsRevision`, and each
 * chat rebuilds its bundle from the new defaults plus its own overrides before
 * its next turn (`reconcileChatCapabilitiesBeforeTurn`). Such a write throws
 * `CloudWorkspaceDefaultsConflictError`, changing nothing, when
 * `expectedDefaultPluginSelectionsRevision` is stale or a pre-override chat
 * kept moving while it was being pinned; both clear on a reread and retry.
 *
 * Host-mode changes DO have one side effect (REG-2859): when the effective
 * declared ports changed and the workspace already has a bound Core sandbox,
 * the new ports are synced onto that sandbox — and Core's ports PATCH is
 * live-effective, dispatching a best-effort `UPDATE_PORTS` to a READY
 * sandbox's running session on top of persisting the declaration (see the
 * facade's `updateSandboxPorts`). That matters since the eager mint
 * (REG-2884): the workspace VM is materialized at creation, so a Host-mode
 * enable saved AFTER creation reaches the live VM here rather than waiting
 * for an idle-stop/rematerialize cycle. The sync is best effort and runs
 * AFTER the save — a Core that is down, or one that predates the ports
 * endpoint (REG-2858 ships in parallel; its absence is a 404), must not lose
 * the user's saved setting — so a failure comes back as a warning next to the
 * settled settings rather than as an error (the persisted declaration still
 * applies at the next materialization, exactly as before). An unbound
 * workspace skips the sync entirely; the mint path declares the ports when
 * the sandbox is bought.
 *
 * A REPOSITORY project (REG-3022) owns no shared sandbox, so the same sync
 * runs against the sandbox of every READY worktree instead
 * (`convergeWorktreeHostPorts`): one worktree's failure marks the project's
 * drift and warns, and never fails the save or the other worktrees.
 */
/** The settings write, applied only at `expectedRevision` (compare and set). */
async function updateWorkspaceAtRevision(
  workspaceId: number,
  expectedRevision: number,
  data: Prisma.CloudWorkspaceUncheckedUpdateInput,
  tx: Prisma.TransactionClient = prisma,
): Promise<Prisma.CloudWorkspaceGetPayload<{ include: { account: true } }>> {
  const { count } = await tx.cloudWorkspace.updateMany({
    where: { id: workspaceId, revision: expectedRevision },
    data,
  });
  if (count !== 1) throw new CloudLifecycleConflictError('workspace changed');
  return tx.cloudWorkspace.findUniqueOrThrow({
    where: { id: workspaceId },
    include: { account: true },
  });
}

export async function updateWorkspaceSettings(
  user: number | (BrowserFeatureFlagUser & { id: number }),
  workspaceExternalId: string,
  patch: CloudWorkspaceSettingsPatch,
  options: UpdateWorkspaceSettingsOptions = {},
): Promise<UpdateWorkspaceSettingsResult> {
  const userId = typeof user === 'number' ? user : user.id;
  const workspace = await getOwnedWorkspaceRow(userId, workspaceExternalId);
  // Add repository: what a combine's compatibility key froze waits for it,
  // decided under the project lock in the write's own transaction.
  const frozen = COMBINE_COMPATIBILITY_SETTINGS.some(
    (key) => patch[key] !== undefined,
  );
  const requestedDefaultModel = patch.defaultModelDefinitionId;
  if (requestedDefaultModel != null) {
    const verifiedOwner = verifiedWorkOwnerForWorkspace(
      workspace.ownerOrganization,
    );
    // A default on an unpicked gateway model saves its Core definition.
    const defaultModel = await resolveCloudGatewaySelection(
      {
        userId,
        owner: verifiedOwner,
        accountId: workspace.account.coreContextAccountId,
      },
      requestedDefaultModel,
    );
    patch = { ...patch, defaultModelDefinitionId: defaultModel };
    const owner =
      typeof user === 'number'
        ? verifiedOwner
        : await resolvePolicyOwner(user, verifiedOwner);
    const access = await cloudAccess(
      userId,
      false,
      workspace.ownerOrganization,
    );
    await assertModelLibrarySelection(
      userId,
      false,
      defaultModel,
      access,
      verifiedOwner,
    );
    await assertCloudModelSelectableForUser(
      userId,
      defaultModel,
      owner,
      verifiedOwner,
    );
  }
  const data: Prisma.CloudWorkspaceUncheckedUpdateInput = {
    ...workspaceSettingsPatchData(patch),
    ...(REVISIONED_SETTINGS.some((key) => patch[key] !== undefined)
      ? CLOUD_WORKSPACE_REVISION_BUMP
      : {}),
  };
  if (
    options.expectedRevision !== undefined &&
    patch.defaultPluginSelections !== undefined
  ) {
    throw new Error('expectedRevision does not apply to plugin defaults.');
  }
  const updated =
    patch.defaultPluginSelections !== undefined
      ? await updateWorkspaceWithPluginDefaults(
          workspace.id,
          patch.defaultPluginSelections,
          data,
          options.expectedDefaultPluginSelectionsRevision,
        )
      : frozen
        ? await prisma.$transaction(async (tx) => {
            await lockCloudWorkspace(tx, workspace.id);
            await assertWorkspaceNotCombining(tx, workspace.id);
            return options.expectedRevision !== undefined
              ? updateWorkspaceAtRevision(
                  workspace.id,
                  options.expectedRevision,
                  data,
                  tx,
                )
              : tx.cloudWorkspace.update({
                  where: { id: workspace.id },
                  data,
                  include: { account: true },
                });
          })
        : options.expectedRevision !== undefined
          ? await updateWorkspaceAtRevision(
              workspace.id,
              options.expectedRevision,
              data,
            )
          : await prisma.cloudWorkspace.update({
              where: { id: workspace.id },
              data,
              include: { account: true },
            });

  const declaredPorts = effectiveHostPorts(updated);
  // Settings never write repository rows, so the owned read's are current.
  const settings = toWorkspaceSettings(
    updated,
    workspace.repositories,
    workspace.account.id,
  );
  // Sync whenever the patch TOUCHED a host field (not merely when the diff
  // against the pre-update snapshot is visible — a concurrent save can make a
  // real change look like a no-op from a stale snapshot), and ALSO while a
  // previous sync is known to have failed (`hostPortsSyncPending`): without
  // that, a failed clear would be permanent. A host-field save on a bound
  // workspace therefore always re-declares, which is idempotent on Core.
  const hostTouched =
    patch.hostModeEnabled !== undefined || patch.hostPorts !== undefined;
  const hostSyncRequested =
    hostTouched ||
    updated.hostPortsSyncPending ||
    !hostPortsEqual(effectiveHostPorts(workspace), declaredPorts);
  if (updated.executionKind === 'REPOSITORY') {
    // No shared sandbox: converge onto the project's worktree sandboxes. A
    // save that touches no host setting reads and calls nothing.
    if (!hostSyncRequested) return { settings };
    const warnings = await convergeWorktreeHostPorts({
      userId,
      workspaceId: workspace.id,
      coreContextAccountId: updated.account.coreContextAccountId,
      declaredPorts,
      saved: updated,
    });
    return warnings === undefined ? { settings } : { settings, warnings };
  }
  const syncNeeded = updated.coreSandboxId !== null && hostSyncRequested;
  if (!syncNeeded || updated.coreSandboxId === null) return { settings };
  const coreSandboxId = updated.coreSandboxId;
  const accountId = updated.account.coreContextAccountId;
  try {
    // Concurrency model (deliberate): saves are NOT serialized per workspace,
    // so this pushes and then RE-READS, re-declaring while a concurrent save
    // keeps moving the row — Core converges on the latest persisted
    // declaration instead of on whichever request's PATCH landed last. Without
    // that, a stale enable finishing after a newer disable would leave ports
    // publicly forwarded while the row says Host is off.
    const synced = await convergeSandboxHostPorts(
      workspace.id,
      declaredPorts,
      async (ports) => {
        await getCoreFacade().updateSandboxPorts(
          accountId,
          coreSandboxId,
          ports === null ? null : [...ports],
        );
      },
    );
    if (!synced.converged) {
      // Writes kept outpacing the bounded attempts. Mark the drift AND warn:
      // reconciliation is genuinely deferred here, so the caller is told
      // rather than shown a clean save over a sandbox that may still differ.
      await markHostPortsDrift(workspace.id);
      return {
        settings,
        warnings: [
          'Host settings were saved, but another change landed at the same time and the workspace sandbox may not match yet. Save again to reconcile it.',
        ],
      };
    }
    if (updated.hostPortsSyncPending) {
      await clearHostPortsDrift(workspace.id, synced);
    }
    return { settings };
  } catch (error) {
    logger.warn('workspace host ports were saved but not synced to core', {
      userId,
      workspaceId: workspace.id,
      coreSandboxId,
      error: error instanceof Error ? error.message : String(error),
    });
    // Same benign case as the mint path: a 404 on a CLEAR means Core predates
    // the ports feature (REG-2858 not deployed), so no declaration exists
    // there to drift from — no warning, no marker, nothing is out of sync.
    if (
      declaredPorts === null &&
      error instanceof CoreApiError &&
      error.status === 404
    ) {
      return { settings };
    }
    // Record the drift durably so the retry the warning promises is real: any
    // later save on this workspace re-attempts the sync via `syncNeeded`.
    await markHostPortsDrift(workspace.id);
    return {
      settings,
      warnings: [
        'Host settings were saved, but the workspace sandbox could not be updated. Save again to retry.',
      ],
    };
  }
}

/**
 * The live forwarded URLs on a workspace's sandbox (REG-2860) — the Host tab's
 * read. Ownership-checked like every workspace read, but past that gate it
 * deliberately cannot fail on Core's account: no bound sandbox answers empty
 * without a Core round-trip, and a Core error (a stopped or reaped sandbox, a
 * Core that is down) degrades to the same empty shape with a warning. Host
 * mode off still reads the declared-port snapshot but suppresses live route
 * details. A routes read is display — never worth a 500.
 *
 * A REPOSITORY project (REG-3022) owns no shared sandbox: its top-level
 * fields stay empty and `worktrees` carries one entry per READY worktree.
 */
export async function getWorkspaceSandboxRoutes(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceSandboxRoutes> {
  const workspace = await getOwnedWorkspace(userId, workspaceExternalId);
  // A repository project owns no shared sandbox: its payload is its worktrees'.
  const worktrees =
    workspace.executionKind === 'REPOSITORY'
      ? { worktrees: await readWorktreeSandboxRoutes(workspace) }
      : {};
  if (workspace.coreSandboxId === null) {
    return {
      hostModeEnabled: workspace.hostModeEnabled,
      sandboxStatus: null,
      declaredPorts: workspace.hostPorts,
      routes: [],
      expiresAtMs: null,
      ...worktrees,
    };
  }
  try {
    const sandbox = await getCoreFacade().getSandbox(
      workspace.coreContextAccountId,
      workspace.coreSandboxId,
    );
    return {
      hostModeEnabled: workspace.hostModeEnabled,
      ...projectSandboxRoutes(sandbox, workspace),
      ...worktrees,
    };
  } catch (error) {
    logger.warn('workspace sandbox routes could not be read from core', {
      userId,
      workspaceId: workspace.id,
      coreSandboxId: workspace.coreSandboxId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      hostModeEnabled: workspace.hostModeEnabled,
      sandboxStatus: null,
      declaredPorts: workspace.hostPorts,
      routes: [],
      expiresAtMs: null,
      warnings: ['The workspace sandbox could not be checked right now.'],
      ...worktrees,
    };
  }
}

/**
 * What a Core sandbox read becomes on the Host tab, for the project sandbox
 * and for a worktree's alike: host mode off still reads the declared-port
 * snapshot but suppresses the live route details.
 */
function projectSandboxRoutes(
  sandbox: {
    readonly status: string;
    readonly declaredPorts?: readonly number[] | null;
    readonly routes: readonly CloudWorkspaceSandboxRoute[];
    readonly expiresAt: string | null;
  },
  workspace: {
    readonly hostModeEnabled: boolean;
    readonly hostPorts: readonly number[];
  },
): Pick<
  CloudWorkspaceSandboxRoutes,
  'sandboxStatus' | 'declaredPorts' | 'routes' | 'expiresAtMs'
> {
  const expiresAtMs =
    sandbox.expiresAt === null ? Number.NaN : Date.parse(sandbox.expiresAt);
  const declaredPorts = sandbox.declaredPorts ?? workspace.hostPorts;
  if (!workspace.hostModeEnabled) {
    return {
      sandboxStatus: null,
      declaredPorts,
      routes: [],
      expiresAtMs: null,
    };
  }
  return {
    sandboxStatus: sandbox.status,
    declaredPorts,
    routes: sandbox.routes,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
  };
}

/**
 * The Host tab entries of a REPOSITORY project: one per READY worktree,
 * oldest first. Each is read on its own, so a stopped or reaped sandbox, or a
 * Core that is down, degrades only that entry to the empty shape with a
 * warning; a worktree without a recorded sandbox answers empty without a Core
 * round-trip. A routes read is display, never worth a 500.
 */
async function readWorktreeSandboxRoutes(
  workspace: OwnedWorkspace,
): Promise<readonly CloudWorktreeSandboxRoutes[]> {
  const worktrees = await prisma.cloudWorktree.findMany({
    where: {
      cloudWorkspaceId: workspace.id,
      state: 'READY',
      archivedAt: null,
      purgedAt: null,
    },
    select: { externalId: true, label: true, state: true, coreSandboxId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return mapWithLimit(
    worktrees,
    WORKTREE_SANDBOX_CORE_CONCURRENCY,
    async (worktree): Promise<CloudWorktreeSandboxRoutes> => {
      const identity = {
        worktreeId: worktree.externalId,
        label: worktree.label,
        state: worktree.state,
      };
      const empty = {
        sandboxStatus: null,
        declaredPorts: workspace.hostPorts,
        routes: [],
        expiresAtMs: null,
      };
      if (worktree.coreSandboxId === null) return { ...identity, ...empty };
      try {
        const sandbox = await getCoreFacade().getSandbox(
          workspace.coreContextAccountId,
          worktree.coreSandboxId,
        );
        return { ...identity, ...projectSandboxRoutes(sandbox, workspace) };
      } catch (error) {
        logger.warn('worktree sandbox routes could not be read from core', {
          workspaceId: workspace.id,
          worktreeId: worktree.externalId,
          coreSandboxId: worktree.coreSandboxId,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          ...identity,
          ...empty,
          warnings: ["This worktree's sandbox could not be checked right now."],
        };
      }
    },
  );
}

/**
 * The workspace defaults a chat create resolves its capability bundle from
 * (REG-2847). Ownership-checked, so the route can read them before it builds
 * the deferred resolver and a foreign workspace still 404s.
 */
export async function getWorkspaceCapabilityDefaults(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
  options: {
    /** Also read the owner organization's defaults a new chat inherits. */
    readonly withOrganizationDefaults?: boolean;
  } = {},
): Promise<CloudWorkspaceCapabilityDefaults> {
  const workspace = await getOwnedWorkspaceRow(
    userId,
    workspaceExternalId,
    requestContext,
  );
  const ownerOrganizationId = workspace.ownerOrganizationId ?? null;
  const ownerOrganization =
    ownerOrganizationId === null
      ? null
      : await prisma.organization.findUnique({
          where: { id: ownerOrganizationId },
          select: { id: true, externalId: true },
        });
  return {
    defaultAgentInstructions: workspace.defaultAgentInstructions,
    defaultPluginSelections: storedPluginSelections(
      workspace.externalId,
      workspace.defaultPluginSelections,
    ),
    ownerOrganizationId: workspace.ownerOrganizationId ?? null,
    ownerUserId: workspace.account.userId,
    // Only an org-owned workspace pays the extra read; the owned-row read is
    // shared across the request and stays free of the join.
    ownerOrganization,
    defaultPluginSelectionsRevision:
      workspace.defaultPluginSelectionsRevision ?? 0,
    ...(options.withOrganizationDefaults === true
      ? {
          organizationDefaults:
            await readOrganizationCapabilityLayer(ownerOrganization),
        }
      : {}),
  };
}

/**
 * Moves the active workspace onto the over workspace's slot. With
 * `visibleExternalIds` (the web core's `core.workspace.reorder`), the move is
 * among those workspaces only, and every other one keeps its slot; without
 * it, every visible workspace takes part.
 */
export async function reorderWorkspaces(
  userId: number,
  activeExternalId: string,
  overExternalId: string,
  visibleExternalIds?: readonly string[],
): Promise<void> {
  if (!isUuid(activeExternalId) || !isUuid(overExternalId)) {
    throw new CloudNotFoundError('workspace not found');
  }
  await prisma.$transaction(
    (transaction) =>
      reorderWorkspacesInTransaction(
        transaction,
        userId,
        activeExternalId,
        overExternalId,
        visibleExternalIds,
      ),
    { maxWait: 5_000, timeout: 30_000 },
  );
}

/**
 * `reorderWorkspaces` inside the caller's transaction, so the web core can
 * commit the move with its keyed outcome: a relative move must not run twice.
 */
export async function reorderWorkspacesInTransaction(
  transaction: Prisma.TransactionClient,
  userId: number,
  activeExternalId: string,
  overExternalId: string,
  visibleExternalIds?: readonly string[],
): Promise<void> {
  if (!isUuid(activeExternalId) || !isUuid(overExternalId)) {
    throw new CloudNotFoundError('workspace not found');
  }
  const normalizedActiveExternalId = activeExternalId.toLowerCase();
  const normalizedOverExternalId = overExternalId.toLowerCase();
  const shown =
    visibleExternalIds === undefined
      ? undefined
      : new Set(visibleExternalIds.map((id) => id.toLowerCase()));
  // Concurrent reorders are last-write-wins by design.
  const workspaces = await transaction.cloudWorkspace.findMany({
    where: { archivedAt: null, purgedAt: null, account: { userId } },
    orderBy: [...VISIBLE_WORKSPACE_ORDER],
    select: { id: true, externalId: true },
  });
  const isShown = (workspace: { externalId: string }): boolean =>
    shown === undefined || shown.has(workspace.externalId);
  const movable = workspaces.filter(isShown);
  const fromIndex = movable.findIndex(
    (workspace) => workspace.externalId === normalizedActiveExternalId,
  );
  const toIndex = movable.findIndex(
    (workspace) => workspace.externalId === normalizedOverExternalId,
  );
  if (fromIndex < 0 || toIndex < 0) {
    throw new CloudNotFoundError('workspace not found');
  }
  if (fromIndex === toIndex) return;

  // Keep this remove-then-insert move in lockstep with the client's
  // `movedOrder`; a swap or adjusted target index would snap after refetch.
  const moving = [...movable];
  const [moved] = moving.splice(fromIndex, 1);
  if (!moved) {
    throw new CloudNotFoundError('workspace not found');
  }
  moving.splice(toIndex, 0, moved);
  // The shown workspaces fill their own slots in their new order.
  let next = 0;
  const reordered = workspaces.map((workspace) =>
    isShown(workspace) ? (moving[next++] ?? workspace) : workspace,
  );

  const assignments = reordered
    .map((workspace, sortOrder) => ({ id: workspace.id, sortOrder }))
    .sort((left, right) => left.id - right.id)
    .map(
      (assignment) =>
        Prisma.sql`(${assignment.id}::integer, ${assignment.sortOrder}::integer)`,
    );
  await transaction.$executeRaw(Prisma.sql`
    UPDATE cloud_workspaces AS workspace
    SET sort_order = input.sort_order
    FROM (VALUES ${Prisma.join(assignments)}) AS input(id, sort_order)
    WHERE workspace.id = input.id
  `);
}

// ---------------------------------------------------------------------------
// A chat's session chain (REG-3022 C3)
// ---------------------------------------------------------------------------
//
// A chat's transcript can span Core sessions. A Core continue forks the
// session, and the fork carries its history. A worktree rebuild cannot fork
// (the fork would inherit the retired sandbox), so the chat continues on a
// fresh session, and the earlier history stays readable on the old one, which
// a sandbox delete does not remove. Each superseded session records how the
// chat moved on from it (`cloud_chat_core_sessions.successor_kind`).
//
// The chain is built on the server from those rows only, never from an id
// the client sends: from the chat's current session back through each link.
// A `RECOVERY_REBIND` link adds its session's messages before its
// successor's; a `CORE_FORK` link adds nothing (the fork already carries
// them) but the walk goes on through it, so a rebuild before a continue still
// shows the history the rebuild left behind. An abandoned session, or a
// legacy row with no kind, is never a link.

/**
 * Earlier sessions a chained transcript reads at most: only RECOVERY_REBIND
 * hops count, because a Core continue's fork adds no session to read, so
 * however often a rebuilt chat is continued its history before the rebuild
 * stays in reach.
 */
const MAX_CHAT_SESSION_REBINDS = 16;

/**
 * Link rows one chain read loads at most, newest first (any chat's link
 * count grows with every continue). A walk that runs past them, or past the
 * rebind bound, is reported as truncated, never cut short silently.
 */
const MAX_CHAT_SESSION_LINK_ROWS = 512;

/** One Core session whose messages a chat's transcript shows. */
interface ChatSessionSegment {
  readonly sessionId: string;
  /** When the chat left this session for a rebuilt sandbox; absent for the current one. */
  readonly reboundAtMs?: number;
}

/** A chat's transcript sessions, oldest first; the last is the current one. */
interface ChatSessionChain {
  readonly segments: readonly ChatSessionSegment[];
  /**
   * Every session the walk reached, oldest first: the segments plus the
   * sessions a Core continue left, which the transcript never reads again.
   */
  readonly lineage: readonly string[];
  /** How the chat reached its current session; null for its first session. */
  readonly currentLink: 'CORE_FORK' | 'RECOVERY_REBIND' | null;
  /**
   * The walk stopped at a bound with older links possibly left: the
   * transcript shows the history-incomplete warning.
   */
  readonly truncated: boolean;
}

/**
 * The chain of a chat that never moved on, known without a read: every link
 * moves `continuedFromCoreSessionId` with the session. Undefined otherwise.
 */
function unlinkedChatSessionChain(
  chat: OwnedChat,
): ChatSessionChain | undefined {
  return chat.continuedFromCoreSessionId == null
    ? {
        segments: [{ sessionId: chat.coreAgentSessionId }],
        lineage: [chat.coreAgentSessionId],
        currentLink: null,
        truncated: false,
      }
    : undefined;
}

async function chatSessionChain(chat: OwnedChat): Promise<ChatSessionChain> {
  const unlinked = unlinkedChatSessionChain(chat);
  if (unlinked !== undefined) return unlinked;
  const current: ChatSessionSegment = { sessionId: chat.coreAgentSessionId };
  const links = await prisma.cloudChatCoreSession.findMany({
    where: {
      chat: { externalId: chat.chatId },
      successorKind: { in: ['CORE_FORK', 'RECOVERY_REBIND'] },
      successorCoreAgentSessionId: { not: null },
    },
    select: {
      coreAgentSessionId: true,
      successorKind: true,
      successorCoreAgentSessionId: true,
      supersededAt: true,
    },
    orderBy: { id: 'desc' },
    take: MAX_CHAT_SESSION_LINK_ROWS,
  });
  const bySuccessor = new Map(
    links.map((link) => [link.successorCoreAgentSessionId, link]),
  );
  const segments: ChatSessionSegment[] = [current];
  const lineage = [current.sessionId];
  // Every session is visited once, so a corrupt cycle ends the walk.
  const visited = new Set([current.sessionId]);
  let currentLink: ChatSessionChain['currentLink'] = null;
  let truncated = false;
  let rebinds = 0;
  let cursor = current.sessionId;
  for (;;) {
    const link = bySuccessor.get(cursor);
    if (link === undefined) {
      // Older links may be among the rows the read left out.
      truncated = links.length >= MAX_CHAT_SESSION_LINK_ROWS;
      break;
    }
    if (visited.has(link.coreAgentSessionId)) break;
    const kind = link.successorKind;
    if (kind !== 'CORE_FORK' && kind !== 'RECOVERY_REBIND') break;
    if (kind === 'RECOVERY_REBIND' && rebinds === MAX_CHAT_SESSION_REBINDS) {
      truncated = true;
      break;
    }
    if (cursor === current.sessionId) currentLink = kind;
    visited.add(link.coreAgentSessionId);
    lineage.unshift(link.coreAgentSessionId);
    if (kind === 'RECOVERY_REBIND') {
      rebinds += 1;
      segments.unshift({
        sessionId: link.coreAgentSessionId,
        reboundAtMs: link.supersededAt.getTime(),
      });
    }
    cursor = link.coreAgentSessionId;
  }
  if (truncated) {
    logger.warn('cloud chat session chain truncated', {
      chatId: chat.chatId,
      sessions: segments.length,
      linkRows: links.length,
    });
  }
  return { segments, lineage, currentLink, truncated };
}

/** One session's messages, oldest first. */
interface ChatTranscriptSegment {
  readonly segment: ChatSessionSegment;
  readonly messages: readonly CoreMessage[];
}

/**
 * The newest `limit` messages across the chain, newest session first, each
 * session's page oldest first. An earlier session that cannot be read (its
 * retention purge ran) ends the walk: the transcript shows what is readable.
 */
async function readChatTranscript(
  chat: OwnedChat,
  chain: ChatSessionChain,
  options: { readonly limit: number } | undefined,
): Promise<{
  readonly segments: readonly ChatTranscriptSegment[];
  readonly incomplete: boolean;
}> {
  const read: ChatTranscriptSegment[] = [];
  let incomplete = false;
  let remaining = options?.limit ?? Number.POSITIVE_INFINITY;
  for (let index = chain.segments.length - 1; index >= 0; index -= 1) {
    if (remaining <= 0) break;
    const segment = chain.segments[index];
    const isCurrent = index === chain.segments.length - 1;
    let messages: readonly CoreMessage[];
    try {
      messages =
        options === undefined
          ? await getCoreFacade().listMessages(
              chat.accountId,
              segment.sessionId,
            )
          : chronological(
              await getCoreFacade().listMessages(
                chat.accountId,
                segment.sessionId,
                { limit: remaining, direction: 'backward' },
              ),
            );
    } catch (error) {
      if (isCurrent) throw error;
      incomplete = true;
      logger.warn('cloud chat history session unreadable', {
        chatId: chat.chatId,
        sessionId: segment.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
    read.unshift({ segment, messages });
    remaining -= messages.length;
  }
  return { segments: read, incomplete };
}

/**
 * The sessions a chat's transcript reads, oldest first; the last is the
 * chat's current session. Built on the server from the chat's own rows only.
 */
export async function chatTranscriptSessionIds(
  chat: OwnedChat,
): Promise<readonly string[]> {
  return (await chatTranscriptChain(chat)).sessionIds;
}

/**
 * Every session the chat has run on, oldest first, including the sessions a
 * Core continue left behind. Built on the server from the chat's own rows
 * only, so a session it names is one of this chat's.
 */
export async function chatLineageSessionIds(
  chat: OwnedChat,
): Promise<readonly string[]> {
  return (unlinkedChatSessionChain(chat) ?? (await chatSessionChain(chat)))
    .lineage;
}

/**
 * When the chat left `sessionId`, from the link the move wrote with it (both
 * a rebuild and a Core continue do); null when there is no link.
 */
export async function chatSessionLeftAt(
  chat: OwnedChat,
  sessionId: string,
): Promise<Date | null> {
  const link = await prisma.cloudChatCoreSession.findFirst({
    where: { chat: { externalId: chat.chatId }, coreAgentSessionId: sessionId },
    select: { supersededAt: true },
  });
  return link?.supersededAt ?? null;
}

/** A chat's transcript sessions and whether the walk was cut at a bound. */
export interface ChatTranscriptChain {
  /** Oldest first; the last is the chat's current session. */
  readonly sessionIds: readonly string[];
  /** Older sessions may exist past a bound: say the history is incomplete. */
  readonly truncated: boolean;
}

function transcriptChainOf(chain: ChatSessionChain): ChatTranscriptChain {
  return {
    sessionIds: chain.segments.map((segment) => segment.sessionId),
    truncated: chain.truncated,
  };
}

/** The chain of a chat that never moved on, without a read; else undefined. */
export function knownChatTranscriptChain(
  chat: OwnedChat,
): ChatTranscriptChain | undefined {
  const unlinked = unlinkedChatSessionChain(chat);
  return unlinked === undefined ? undefined : transcriptChainOf(unlinked);
}

/** The chain the server builds for the chat (a read for a linked chat). */
export async function chatTranscriptChain(
  chat: OwnedChat,
): Promise<ChatTranscriptChain> {
  return transcriptChainOf(
    unlinkedChatSessionChain(chat) ?? (await chatSessionChain(chat)),
  );
}

/**
 * The chat's messages, oldest first, across its session chain: with a
 * `limit`, the newest `limit` of them, filled newest-first across sessions
 * (a future cursor must name both the session and the message). Read by the
 * chat's owner identity only.
 */
export async function listChatMessages(
  chat: OwnedChat,
  options?: { limit: number; direction: 'backward' },
): Promise<readonly CoreMessage[]> {
  return (await listChatMessageSegments(chat, options)).flat();
}

/**
 * `listChatMessages`, and whether it holds the chat's whole history: false
 * when the session chain was cut at its bound or an older session could not
 * be read, so older messages may exist that are not listed. A `limit` read
 * never counts the messages past its limit as missing.
 */
export async function readChatMessageHistory(
  chat: OwnedChat,
  options?: { limit: number; direction: 'backward' },
): Promise<{
  readonly messages: readonly CoreMessage[];
  readonly complete: boolean;
}> {
  const chain = await chatSessionChain(chat);
  const read = await readChatTranscript(chat, chain, options);
  return {
    messages: read.segments.flatMap((segment) => segment.messages),
    complete: !chain.truncated && !read.incomplete,
  };
}

/**
 * `listChatMessages`, one list per session of the chain, oldest session
 * first. Message sequences restart in every session, so a reader that orders
 * by sequence orders within a session only, never across them.
 */
export async function listChatMessageSegments(
  chat: OwnedChat,
  options?: { limit: number; direction: 'backward' },
): Promise<readonly (readonly CoreMessage[])[]> {
  const chain = await chatSessionChain(chat);
  return (await readChatTranscript(chat, chain, options)).segments.map(
    (segment) => segment.messages,
  );
}

/** Model Core most recently bound to this session, when the transcript knows. */
function latestAnsweredModelDefinitionId(
  messages: readonly CoreMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'ASSISTANT' && message.model?.id) {
      return message.model.id;
    }
  }
  return undefined;
}

const EFFECTIVE_MODEL_TRANSCRIPT_PAGE = 20;

/**
 * The model id a GUEST's chat CREATE must provision with (CAN-3026).
 *
 * The create-time sibling of `pinGuestChatModelDefinitionId`. Same rule — keep
 * an already-allowed model, otherwise resolve the guest default — with two
 * deliberate differences, both because a create has no chat yet:
 *
 *  - No transcript fallback. There are no messages to read a last-answered
 *    model out of; the candidate is the claim's stored id or the request's.
 *  - No repair write. The saga is about to persist this value as part of the
 *    chat-row claim, so a second write here would race its own transaction.
 *
 * An unreadable Core snapshot falls through to the resolver rather than
 * admitting the candidate, so the gate fails closed: the resolver re-reads the
 * same snapshot and raises `GuestModelUnavailableError` (503) if Core really is
 * unreadable, instead of provisioning a model nothing could verify.
 *
 * A `undefined` candidate NEVER survives: for a create, `undefined` means "let
 * Core pick the persona default", which is unbounded and is exactly the hole
 * the allowlist closes.
 */
async function resolveGuestProvisioningModelDefinitionId(
  userId: number,
  candidateModelDefinitionId: string | undefined,
  owner: VerifiedWorkOwner,
  accountId: string,
): Promise<string> {
  if (candidateModelDefinitionId !== undefined) {
    let definitions: readonly CoreModelDefinition[] = [];
    try {
      definitions = await loadCoreModelDefinitionSnapshot();
    } catch {
      definitions = [];
    }
    const candidate = definitions.find(
      (definition) => definition.id === candidateModelDefinitionId,
    );
    if (candidate !== undefined && isGuestAllowedCoreDefinition(candidate)) {
      return candidateModelDefinitionId;
    }
    if (
      await keepsGatewayChoice(
        userId,
        owner,
        accountId,
        candidateModelDefinitionId,
      )
    )
      return candidateModelDefinitionId;
  }
  return resolveGuestCloudModelDefinitionId(userId, { owner });
}

/**
 * Whether the narrowing below keeps the model instead of moving the chat to an
 * AI Credits model: a gateway model never falls back to credits. A refused one
 * (key missing, model no longer offered, gateway off, only-gateway) stays, so
 * reads don't fail and the send-time gates refuse it with the gateway's error.
 */
async function keepsGatewayChoice(
  userId: number,
  owner: VerifiedWorkOwner,
  accountId: string,
  modelDefinitionId: string,
): Promise<boolean> {
  try {
    if (await assertCloudGatewayModelAllowed(userId, owner, modelDefinitionId))
      return true;
  } catch (error) {
    if (error instanceof CloudGatewayModelError) return true;
    throw error;
  }
  // With the gateway or its flag off, the check above can't see the definition.
  return (await getCoreFacade().listAccountModelDefinitions(accountId)).some(
    (definition) =>
      definition.id === modelDefinitionId &&
      definition.gatewayId?.startsWith('byog/') === true,
  );
}

/**
 * The subset of a chat the guest pin actually needs.
 *
 * Narrower than `OwnedChat` on purpose: `continueCloudChat` works from
 * `getOwnedChatRow`, whose shape is the raw Prisma row (numeric `workspaceId`,
 * `externalId` rather than `chatId`) and can never be an `OwnedChat`. Widening
 * the accessor just to reuse the pin would make a hot path read the workspace
 * it does not use; narrowing the pin costs nothing, and `OwnedChat` still
 * satisfies it structurally, so the existing caller is unchanged.
 */
interface GuestPinnableChat {
  /** Wire id of the chat — the compare-and-set key for the repair write. */
  readonly chatId: string;
  /** Canopy user the chat is billed to; whose catalog projection is read. */
  readonly userId: number;
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly ownerOrganization?: { id: number; externalId: string } | null;
  readonly workspaceOwnerOrganization?: {
    id: number;
    externalId: string;
  } | null;
  /** Persisted next-turn choice. Null/absent means "read the transcript". */
  readonly modelDefinitionId?: string | null;
}

/**
 * Pin a GUEST chat onto a guest-allowed model (CAN-3026).
 *
 * Returns the id the next turn must run. Ordering inside is load-bearing: the
 * ALREADY-ALLOWED check comes first, so a guest chat legitimately on
 * `deepseek-v4-pro` (the shipped desktop AI-Credits lane default) is returned
 * untouched with zero writes and zero extra resolution. Resetting on "differs
 * from the GPT 6 Luna pin" instead of "not in the allowlist" would silently
 * migrate every desktop guest off their own default.
 *
 * Only a NON-allowed model triggers a reset. The repair is a compare-and-set on
 * the exact value this read observed — the same pattern as the stale-override
 * repair below — and is deliberately NON-FATAL: enforcement is the value
 * RETURNED, which is what reaches Core. The write only keeps the next turn
 * cheap and the rendered summary honest.
 */
async function pinGuestChatModelDefinitionId(
  chat: GuestPinnableChat,
  options?: { readonly persist?: boolean },
): Promise<string> {
  // Same precedence the member path uses: the persisted next-turn choice, else
  // the model Core last answered with. The transcript is read ONLY when the row
  // has no choice, which is exactly when the member path reads it too.
  const owner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization ?? chat.ownerOrganization,
  );
  const persistedModelDefinitionId = chat.modelDefinitionId ?? undefined;
  const effectiveModelDefinitionId =
    persistedModelDefinitionId ??
    latestAnsweredModelDefinitionId(
      await getCoreFacade().listMessages(
        chat.accountId,
        chat.coreAgentSessionId,
      ),
    );

  if (effectiveModelDefinitionId !== undefined) {
    let definitions: readonly CoreModelDefinition[] = [];
    try {
      definitions = await loadCoreModelDefinitionSnapshot();
    } catch {
      // Fall through to the reset: an unreadable snapshot cannot PROVE the
      // current model is allowed, and this gate fails closed.
      //
      // The reset below re-reads the same snapshot through
      // `resolveGuestCloudModelDefinitionId`, so a genuinely unreadable Core
      // does not silently pin an unverified model — that resolver raises
      // `GuestModelUnavailableError`, which every route maps to 503.
      definitions = [];
    }
    const current = definitions.find(
      (definition) => definition.id === effectiveModelDefinitionId,
    );
    if (current !== undefined && isGuestAllowedCoreDefinition(current)) {
      return effectiveModelDefinitionId;
    }
    if (
      await keepsGatewayChoice(
        chat.userId,
        owner,
        chat.accountId,
        effectiveModelDefinitionId,
      )
    )
      return effectiveModelDefinitionId;
  }

  const guestModelDefinitionId = await resolveGuestCloudModelDefinitionId(
    chat.userId,
    { owner },
  );
  if (guestModelDefinitionId === effectiveModelDefinitionId) {
    return guestModelDefinitionId;
  }
  // `persist: false` is for a caller that is about to write this id itself, in
  // a transaction of its own — `continueCloudChat` rebinds the Core session and
  // the model together, which is strictly better than this compare-and-set
  // racing alongside it. Enforcement is the RETURNED value either way.
  if (options?.persist === false) {
    return guestModelDefinitionId;
  }
  try {
    await prisma.cloudChat.updateMany({
      where: {
        externalId: chat.chatId,
        modelDefinitionId: chat.modelDefinitionId ?? null,
      },
      data: { modelDefinitionId: guestModelDefinitionId },
    });
  } catch (error) {
    // Non-fatal by design: the returned id is the enforcement.
    logger.warn('failed to persist guest chat model reset', {
      error,
      chatId: chat.chatId,
    });
  }
  return guestModelDefinitionId;
}

/**
 * Resolve the model Core will use for the next turn.
 *
 * A reconciliation may clear a stale DB override without clearing Core's
 * sticky native model. The latest answered transcript model is therefore both
 * the fallback for a cleared row and the authoritative runtime binding used to
 * reject a stale persisted choice from another harness. A same-harness row is
 * a valid next-turn choice and remains ahead of the answer. Only the newest
 * transcript page is read: the binding is always within the last few messages.
 */
export async function resolveEffectiveChatModelDefinitionId(
  chat: OwnedChat,
  requested: string | undefined,
): Promise<string | undefined> {
  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  // A newly picked gateway model becomes its Core definition (CAN-5811).
  const requestedModelDefinitionId = await resolveCloudGatewaySelection(
    { userId: chat.userId, owner: workOwner, accountId: chat.accountId },
    requested,
  );
  // The guest chokepoint (CAN-3026). First statement, ahead of every other
  // branch, so it covers the messages read, the turns read, continue/resume,
  // and the transcript-derived fallback in one edit — including a fork's next
  // turn. A guest's requested override is ignored rather than honored: the
  // picker is convenience, this is the authority.
  //
  // A guest's REQUESTED override is deliberately ignored rather than honored:
  // the picker is convenience, this is the authority.
  const access = chat.resolveModelLibraryAccess
    ? await chat.resolveModelLibraryAccess()
    : await cloudAccess(
        chat.userId,
        chat.ownerIsGuest,
        chat.workspaceOwnerOrganization,
      );
  if (access !== 'unlocked') {
    if (
      requestedModelDefinitionId !== undefined &&
      requestedModelDefinitionId !== chat.modelDefinitionId
    ) {
      await assertModelLibrarySelection(
        chat.userId,
        chat.ownerIsGuest,
        requestedModelDefinitionId,
        access,
        workOwner,
      );
      return requestedModelDefinitionId;
    }
    return pinGuestChatModelDefinitionId(chat);
  }
  if (requestedModelDefinitionId !== undefined) {
    return requestedModelDefinitionId;
  }
  const answeredModelDefinitionId = latestAnsweredModelDefinitionId(
    chronological(
      await getCoreFacade().listMessages(
        chat.accountId,
        chat.coreAgentSessionId,
        { limit: EFFECTIVE_MODEL_TRANSCRIPT_PAGE, direction: 'backward' },
      ),
    ),
  );
  const persistedModelDefinitionId = chat.modelDefinitionId ?? undefined;
  if (
    persistedModelDefinitionId === undefined &&
    answeredModelDefinitionId === undefined
  ) {
    return resolvePersonaDefaultModelDefinitionId();
  }
  if (
    persistedModelDefinitionId === undefined ||
    answeredModelDefinitionId === undefined ||
    persistedModelDefinitionId === answeredModelDefinitionId
  ) {
    return persistedModelDefinitionId ?? answeredModelDefinitionId;
  }

  // The row can hold a next-turn choice on the SAME runtime, but an older tab
  // may also have persisted a cross-harness choice before the terminal answer
  // revealed the session binding. Compare only explicit Core bindings: absent
  // metadata means there is no authoritative lock and the persisted choice is
  // preserved, matching snapshot projection.
  let definitions: readonly CoreModelDefinition[];
  try {
    definitions = await loadCoreModelDefinitionSnapshot();
    // Gateway models are the chat account's own definitions (CAN-5811).
    if (
      [persistedModelDefinitionId, answeredModelDefinitionId].some(
        (id) => !definitions.some((definition) => definition.id === id),
      )
    )
      definitions = [
        ...definitions,
        ...(await getCoreFacade().listAccountModelDefinitions(chat.accountId)),
      ];
  } catch {
    return persistedModelDefinitionId;
  }
  const harnessOf = (
    modelDefinitionId: string,
  ): AiGatewayHarness | undefined => {
    const definition = definitions.find(
      (candidate) => candidate.id === modelDefinitionId,
    );
    return definition === undefined
      ? undefined
      : resolveExplicitCoreHarness(definition);
  };
  const persistedHarness = harnessOf(persistedModelDefinitionId);
  const answeredHarness = harnessOf(answeredModelDefinitionId);
  if (
    persistedHarness === undefined ||
    answeredHarness === undefined ||
    persistedHarness === answeredHarness
  ) {
    return persistedModelDefinitionId;
  }

  // Repair only the stale value this read observed. A concurrent picker write
  // wins the compare-and-set and is never overwritten; this turn still resumes
  // the answered runtime instead of resurrecting the rejected override.
  await prisma.cloudChat.updateMany({
    where: {
      externalId: chat.chatId,
      modelDefinitionId: persistedModelDefinitionId,
    },
    data: { modelDefinitionId: answeredModelDefinitionId },
  });
  return answeredModelDefinitionId;
}

function chronological(
  newestFirst: readonly CoreMessage[],
): readonly CoreMessage[] {
  if (!newestFirst.every((message) => message.sequence !== undefined)) {
    return [...newestFirst].reverse();
  }
  return [...newestFirst].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

async function resolvePersonaDefaultModelDefinitionId(): Promise<
  string | undefined
> {
  try {
    const agent = await getCoreFacade().getAgentDefinition(
      getAgenticCoreConfig().cloudAgentId,
    );
    return agent.defaultAgentModelDefinition?.id;
  } catch {
    return undefined;
  }
}

export interface CloudChatBootstrap {
  readonly messages: readonly CoreMessage[];
  /** Core's opaque source key for the currently active turn, when live. */
  readonly activeTurnId?: string;
  /** Canonical USER message that opened the active turn, when available. */
  readonly activeUserMessageId?: string;
  /** Explicit Core runtime binding for this owned chat's latest answer. */
  readonly executionHarness?: AiGatewayHarness;
  /**
   * The turn's tool activity, oldest first, joined to a message by `sourceKey`
   * (CAN-2344). Separate from `messages` because core keeps it separate: tool
   * events are durable event rows, not message rows, and only that feed
   * carries their `occurredAt`.
   *
   * Empty when core had none OR when the read failed — a transcript that
   * renders without its tools beats a transcript that does not render.
   */
  readonly toolActivity: readonly CloudChatToolActivity[];
  /**
   * Agent task messages (REG-3095), oldest first. Kept apart from `messages`
   * because they belong to the agent cards, never to the root transcript.
   */
  readonly taskMessages?: readonly CoreMessage[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
  /** Durable non-fatal harness warnings, oldest first. */
  readonly harnessWarnings?: readonly CloudChatHarnessWarning[];
  /** Durable context compactions, oldest first (REG-2943). */
  readonly compactions?: readonly CloudChatCompaction[];
  readonly activeStream?: { readonly after?: string };
  /** Core could not confirm whether an already-attached stream is still live. */
  readonly livenessUnknown?: true;
  /** Present only when Core authoritatively reports this session terminal. */
  readonly terminalSession?: {
    readonly status: string;
    readonly sourceAgentSessionId: string;
  };
}

export interface CloudChatHarnessWarning extends CloudHarnessWarning {
  readonly eventId: string;
  readonly occurredAtMs?: number;
}

/** One durable context compaction, keyed by its event row for replay dedupe. */
export interface CloudChatCompaction {
  readonly eventId: string;
  readonly occurredAtMs?: number;
  readonly trigger?: string;
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

/** One durable tool event, resolved for the reload projection. */
export type CloudChatToolActivity =
  | {
      readonly kind: 'call';
      readonly sourceKey?: string;
      readonly call: CloudCoreToolCall;
    }
  | {
      readonly kind: 'result';
      readonly sourceKey?: string;
      readonly result: CloudCoreToolResult;
    };

interface CloudChatActivity {
  readonly toolActivity: readonly CloudChatToolActivity[];
  /** Agent task messages Core stored as durable events (REG-3095), oldest first. */
  readonly taskMessages?: readonly CoreMessage[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly harnessWarnings: readonly CloudChatHarnessWarning[];
  readonly compactions: readonly CloudChatCompaction[];
  readonly eventLogComplete: boolean;
}

/**
 * Rows per durable-event request. Core clamps its own `limit` to 500, so
 * asking for more reads 500 and reports nothing — the number has to match
 * Core's ceiling or the paging below silently stops early.
 */
const CHAT_TOOL_ACTIVITY_PAGE_SIZE = 500;

/**
 * How many pages one bootstrap will walk.
 *
 * A session's CLIENT event log is unbounded and this read sits in front of the
 * first paint, so the walk needs an end. It is set high — roughly 20,000
 * events, or thousands of tool calls in ONE chat — because the budget only
 * binds on a session that large: every ordinary chat costs a SINGLE request,
 * since the loop stops on the first short page.
 *
 * The ceiling is generous on purpose. Core's event cursor is forward-only
 * (`after` + `limit`, no direction), so a walk that runs out of budget keeps
 * the OLDEST events and loses the newest — the turns a user is most likely
 * looking at after a reload. Exhausting it is therefore a real gap, which is
 * why it is logged rather than passed off silently.
 */
const CHAT_TOOL_ACTIVITY_MAX_PAGES = 40;
const CHAT_ACTIVITY_PAGE_ATTEMPTS = 2;

const WARNING_HISTORY_UNAVAILABLE: CloudChatHarnessWarning = {
  eventId: 'canopy:harness-warning-history-unavailable',
  warningCode: 'HARNESS_WARNING_HISTORY_UNAVAILABLE',
  warningMessage: CLOUD_HISTORY_UNAVAILABLE_NOTICE,
};

/** A session chain cut at its bound: older messages are not shown (REG-3022 C3). */
const WARNING_HISTORY_TRUNCATED: CloudChatHarnessWarning = {
  eventId: 'canopy:history-truncated',
  warningCode: 'CANOPY_HISTORY_TRUNCATED',
  warningMessage: CLOUD_HISTORY_TRUNCATED_NOTICE,
};

function messageStartSourceKey(
  event: CloudCoreSessionEvent,
): string | undefined {
  if (event.type !== 'message.start' || event.taskId !== undefined)
    return undefined;
  const frame = parseWireFrame(event.type, event.payload);
  return frame.type === 'message.start' &&
    frame.role === 'assistant' &&
    frame.taskId === undefined
    ? frame.sourceKey
    : undefined;
}

function attachAgentTasks(
  activity: readonly CloudChatToolActivity[],
  tasksById: ReadonlyMap<string, CloudAgentTask>,
  taskSourceKeys: ReadonlyMap<string, string>,
  sourceKeysByTurnId: ReadonlyMap<string, string>,
): readonly CloudChatToolActivity[] {
  if (tasksById.size === 0) return activity;
  const bySpawn = new Map<string, CloudAgentTask>();
  // One Codex spawn can create several receivers; keep every sibling.
  const codexBySpawn = new Map<string, CloudAgentTask[]>();
  for (const task of tasksById.values())
    for (const key of agentTaskTurnSpawnKeys(
      task,
      taskSourceKeys.get(task.taskId),
      sourceKeysByTurnId,
    )) {
      bySpawn.set(key, task);
      if (task.harness === 'CODEX' && task.kind === 'subagent')
        codexBySpawn.set(key, [...(codexBySpawn.get(key) ?? []), task]);
    }
  const used = new Set<string>();
  return [...activity]
    .reverse()
    .map((entry): CloudChatToolActivity => {
      if (entry.kind !== 'call' || entry.call.toolCallId === undefined)
        return entry;
      const key = agentTaskSpawnKey(
        entry.call.taskId ?? null,
        entry.call.toolCallId,
        agentTaskTurnIdentity(
          undefined,
          entry.call.sourceKey,
          sourceKeysByTurnId,
        ),
      );
      const fallbackKey = agentTaskSpawnKey(
        entry.call.taskId ?? null,
        entry.call.toolCallId,
      );
      const siblings = (
        codexBySpawn.get(key) ??
        codexBySpawn.get(fallbackKey) ??
        []
      ).filter((task) => !used.has(task.taskId));
      if (siblings.length > 1) {
        for (const task of siblings) used.add(task.taskId);
        return { ...entry, call: { ...entry.call, agentTasks: siblings } };
      }
      const task = siblings[0] ?? bySpawn.get(key) ?? bySpawn.get(fallbackKey);
      if (task === undefined || used.has(task.taskId)) return entry;
      used.add(task.taskId);
      return { ...entry, call: { ...entry.call, agentTask: task } };
    })
    .reverse();
}

/**
 * Read the chat's durable tool activity, oldest first.
 *
 * Tool history remains best-effort so a Core hiccup cannot blank the transcript.
 * Event-log completeness is reported separately because missing harness warnings
 * require a visible fallback. A partial walk keeps every page already read.
 */
async function listChatActivity(
  chat: OwnedChat,
  sessionId: string = chat.coreAgentSessionId,
): Promise<CloudChatActivity> {
  if (sessionId === '') {
    return {
      toolActivity: [],
      harnessWarnings: [],
      compactions: [],
      eventLogComplete: true,
    };
  }
  const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
  const tasksById = new Map<string, CloudAgentTask>();
  const taskSourceKeys = new Map<string, string>();
  const sourceKeysByTurnId = new Map<string, string>();
  const toolActivity: CloudChatToolActivity[] = [];
  const taskMessages: CoreMessage[] = [];
  const taskErrors: CloudAgentTaskError[] = [];
  const harnessWarnings: CloudChatHarnessWarning[] = [];
  const compactions: CloudChatCompaction[] = [];
  let after: string | undefined;
  // Only harness turns stamp tool rows with their turn; tool-loop rows carry
  // none. Core writes a turn's message.start before its tools, so an unstamped
  // row belongs to the latest turn started — the same rule Core's transcript
  // read applies.
  let turnSourceKey: string | undefined;
  for (let page = 0; page < CHAT_TOOL_ACTIVITY_MAX_PAGES; page += 1) {
    let result: CloudCoreSessionEventPage | undefined;
    for (let attempt = 0; attempt < CHAT_ACTIVITY_PAGE_ATTEMPTS; attempt += 1) {
      try {
        result = await getCoreFacade().listSessionEvents(
          chat.accountId,
          sessionId,
          {
            ...(after === undefined ? {} : { after }),
            limit: CHAT_TOOL_ACTIVITY_PAGE_SIZE,
            agentTasks,
          },
        );
        break;
      } catch {
        // A second failure is reported through `eventLogComplete` below.
      }
    }
    if (result === undefined) {
      return {
        toolActivity: attachAgentTasks(
          toolActivity,
          tasksById,
          taskSourceKeys,
          sourceKeysByTurnId,
        ),
        taskMessages,
        taskErrors,
        harnessWarnings,
        compactions,
        eventLogComplete: false,
      };
    }
    for (const event of result.events) {
      const payload = event.payload;
      if (
        event.type === 'message.start' &&
        event.taskId === undefined &&
        typeof payload === 'object' &&
        payload !== null &&
        !('taskId' in payload && payload.taskId != null) &&
        'turnId' in payload &&
        typeof payload.turnId === 'string' &&
        'sourceKey' in payload &&
        typeof payload.sourceKey === 'string'
      )
        sourceKeysByTurnId.set(payload.turnId, payload.sourceKey);
      turnSourceKey = messageStartSourceKey(event) ?? turnSourceKey;
      const resolved = coreSessionEventToolActivity(event);
      const resolvedTaskId =
        resolved === undefined
          ? undefined
          : resolved.kind === 'call'
            ? resolved.call.taskId
            : resolved.result.taskId;
      if (resolved && resolvedTaskId === undefined) {
        const sourceKey =
          (resolved.kind === 'call'
            ? resolved.call.sourceKey
            : resolved.result.sourceKey) ?? turnSourceKey;
        toolActivity.push(
          sourceKey === undefined
            ? resolved
            : resolved.kind === 'call'
              ? {
                  kind: 'call',
                  sourceKey,
                  call: { ...resolved.call, sourceKey },
                }
              : {
                  kind: 'result',
                  sourceKey,
                  result: { ...resolved.result, sourceKey },
                },
        );
      }
      if (resolved && resolvedTaskId !== undefined) toolActivity.push(resolved);
      const taskMessage = agentTasks
        ? coreSessionEventTaskMessage(event)
        : undefined;
      if (taskMessage !== undefined) taskMessages.push(taskMessage);
      const taskError = agentTasks
        ? coreSessionEventTaskError(event)
        : undefined;
      if (taskError !== undefined) taskErrors.push(taskError);
      if (event.type === 'task.upsert') {
        const frame = parseWireFrame(event.type, event.payload);
        if (frame.type === 'task.upsert') {
          const stored = tasksById.get(frame.task.taskId);
          if (
            stored === undefined ||
            BigInt(stored.stateVersion) < BigInt(frame.task.stateVersion)
          ) {
            tasksById.set(frame.task.taskId, frame.task);
            if (frame.sourceKey !== undefined)
              taskSourceKeys.set(frame.task.taskId, frame.sourceKey);
          }
        }
      }
      const warning = coreSessionEventHarnessWarning(event);
      if (warning) {
        harnessWarnings.push({
          ...warning,
          eventId: event.seq,
          ...(event.occurredAtMs === undefined
            ? {}
            : { occurredAtMs: event.occurredAtMs }),
        });
      }
      const harnessEvent = coreSessionEventHarnessEvent(event);
      if (harnessEvent?.kind === 'compaction') {
        compactions.push({
          eventId: event.seq,
          ...(event.occurredAtMs === undefined
            ? {}
            : { occurredAtMs: event.occurredAtMs }),
          ...(harnessEvent.trigger === undefined
            ? {}
            : { trigger: harnessEvent.trigger }),
          ...(harnessEvent.summary === undefined
            ? {}
            : { summary: harnessEvent.summary }),
          ...(harnessEvent.tokensBefore === undefined
            ? {}
            : { tokensBefore: harnessEvent.tokensBefore }),
          ...(harnessEvent.tokensAfter === undefined
            ? {}
            : { tokensAfter: harnessEvent.tokensAfter }),
        });
      }
    }
    // Both decisions below read what core SENT, never what parsed. Judging the
    // end of the log by readable rows would let ONE unreadable row in a full
    // page end the walk and silently drop every tool after it; taking the
    // cursor from the last readable row would re-read the unreadable tail on
    // every later page.
    if (result.pageSize < CHAT_TOOL_ACTIVITY_PAGE_SIZE) {
      return {
        toolActivity: attachAgentTasks(
          toolActivity,
          tasksById,
          taskSourceKeys,
          sourceKeysByTurnId,
        ),
        taskMessages,
        taskErrors,
        harnessWarnings,
        compactions,
        eventLogComplete: true,
      };
    }
    const lastSeq = result.lastSeq;
    // Core's cursor is `\d{1,18}` and exclusive. A cursor it would reject, or
    // one that did not move, means the next request repeats this page — stop
    // rather than spend the whole page budget re-reading it.
    if (
      lastSeq === undefined ||
      lastSeq === after ||
      !/^\d{1,18}$/.test(lastSeq)
    ) {
      return {
        toolActivity: attachAgentTasks(
          toolActivity,
          tasksById,
          taskSourceKeys,
          sourceKeysByTurnId,
        ),
        taskMessages,
        taskErrors,
        harnessWarnings,
        compactions,
        eventLogComplete: false,
      };
    }
    after = lastSeq;
    if (page === CHAT_TOOL_ACTIVITY_MAX_PAGES - 1) {
      // Ran out of budget with the log still going. Because the cursor only
      // moves forward, what is missing is the NEWEST tool activity — say so,
      // rather than let a reloaded transcript quietly lose its latest turns.
      logger.warn('cloud chat tool history truncated before the log ended', {
        chatId: chat.chatId,
        sessionId,
        pagesRead: CHAT_TOOL_ACTIVITY_MAX_PAGES,
        eventsRead: CHAT_TOOL_ACTIVITY_MAX_PAGES * CHAT_TOOL_ACTIVITY_PAGE_SIZE,
        lastSeq,
      });
    }
  }
  return {
    toolActivity: attachAgentTasks(
      toolActivity,
      tasksById,
      taskSourceKeys,
      sourceKeysByTurnId,
    ),
    taskMessages,
    taskErrors,
    harnessWarnings,
    compactions,
    eventLogComplete: false,
  };
}

/**
 * The notice a transcript shows where a worktree rebuild moved the chat onto
 * a fresh session (REG-3022 C3): the agent's runtime context did not carry
 * over. Placed when the chat left the earlier session.
 */
function rebuiltSessionNotice(
  earlier: ChatSessionSegment,
  next: ChatSessionSegment,
): CloudChatHarnessWarning {
  return {
    eventId: `canopy:worktree-session-rebuilt:${next.sessionId}`,
    warningCode: 'CANOPY_WORKTREE_SESSION_REBUILT',
    warningMessage: CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
    ...(earlier.reboundAtMs === undefined
      ? {}
      : { occurredAtMs: earlier.reboundAtMs }),
  };
}

/**
 * The transcript's activity across its sessions: each earlier session whose
 * messages the transcript shows, then the current one's. Event sequence
 * numbers repeat across sessions, so an earlier session's event ids are
 * namespaced by its session (the current session's stay Core's, which the
 * live stream dedupes against). An earlier session whose log cannot be read
 * whole adds the history-unavailable warning; each rebuild boundary shown
 * adds its notice. Completeness stays the current session's.
 */
async function withEarlierSessionActivity(
  chat: OwnedChat,
  transcript: readonly ChatTranscriptSegment[],
  current: CloudChatActivity,
): Promise<CloudChatActivity> {
  const earlier = transcript.slice(0, -1);
  if (earlier.length === 0) return current;
  const reads = await Promise.all(
    earlier.map(async (entry, index) => ({
      entry,
      next: transcript[index + 1].segment,
      activity:
        entry.messages.length === 0
          ? null
          : await listChatActivity(chat, entry.segment.sessionId),
    })),
  );
  const toolActivity: CloudChatToolActivity[] = [];
  const taskMessages: CoreMessage[] = [];
  const taskErrors: CloudAgentTaskError[] = [];
  const harnessWarnings: CloudChatHarnessWarning[] = [];
  const compactions: CloudChatCompaction[] = [];
  let complete = true;
  for (const { entry, next, activity } of reads) {
    if (activity === null) continue;
    const scope = `${entry.segment.sessionId}:`;
    toolActivity.push(...activity.toolActivity);
    taskMessages.push(...(activity.taskMessages ?? []));
    taskErrors.push(...(activity.taskErrors ?? []));
    harnessWarnings.push(
      ...activity.harnessWarnings.map((warning) => ({
        ...warning,
        eventId: scope + warning.eventId,
      })),
    );
    compactions.push(
      ...activity.compactions.map((compaction) => ({
        ...compaction,
        eventId: scope + compaction.eventId,
      })),
    );
    complete &&= activity.eventLogComplete;
    if (entry.segment.reboundAtMs !== undefined) {
      harnessWarnings.push(rebuiltSessionNotice(entry.segment, next));
    }
  }
  if (!complete) harnessWarnings.push(WARNING_HISTORY_UNAVAILABLE);
  return {
    toolActivity: [...toolActivity, ...current.toolActivity],
    taskMessages: [...taskMessages, ...(current.taskMessages ?? [])],
    taskErrors: [...taskErrors, ...(current.taskErrors ?? [])],
    harnessWarnings: [...harnessWarnings, ...current.harnessWarnings],
    compactions: [...compactions, ...current.compactions],
    eventLogComplete: current.eventLogComplete,
  };
}

/**
 * The tool activity of `sessionIds` of the chat, in that order (oldest
 * session first), the current session's by default. A chained v2 read names
 * only the sessions whose rows it returns (REG-3022 C3), so no response
 * walks the event log of a session it does not show. Best effort per
 * session, as for one session.
 */
export async function listChatToolActivity(
  chat: OwnedChat,
  sessionIds: readonly string[] = [chat.coreAgentSessionId],
): Promise<readonly CloudChatToolActivity[]> {
  return (await readChatToolActivity(chat, sessionIds)).toolActivity;
}

/**
 * The tool activity of the sessions a Core continue copied this chat's
 * history from, which `chainSessionIds` (the sessions the transcript reads)
 * leave out (CAN-6276). Core copies the messages, their tool_call blocks
 * included, but not the event log that holds each call's input. Each copy
 * takes the key `copied:<source session>:<source sourceKey>`, wrapped again by
 * every later continue, so each call and result here takes its turn key
 * wrapped the same way, once per continue up to the first session the
 * transcript reads. It then joins its own copied row even where a harness
 * reuses tool call ids across turns; one without a turn key joins by its tool
 * call id alone. Best effort, as for the chat's own sessions.
 */
export async function readForkSourceToolActivity(
  chat: OwnedChat,
  chainSessionIds: readonly string[],
  activityReads?: ChatActivityReads,
): Promise<readonly CloudChatToolActivity[]> {
  if (chat.continuedFromCoreSessionId == null) return [];
  const read = new Set(chainSessionIds);
  const lineage = await chatLineageSessionIds(chat);
  const reads = await Promise.all(
    lineage.map(async (sessionId, index) => {
      if (read.has(sessionId)) return [];
      const hops: string[] = [];
      for (let next = index; next < lineage.length; next += 1) {
        const hop = lineage[next];
        if (hop === undefined || read.has(hop)) break;
        hops.push(hop);
      }
      const activity = await chatActivity(chat, sessionId, activityReads);
      return activity.toolActivity.flatMap((entry) => asCopied(entry, hops));
    }),
  );
  return reads.flat();
}

/** A fork source's tool event under its copied row's key, or none. */
function asCopied(
  entry: CloudChatToolActivity,
  hops: readonly string[],
): CloudChatToolActivity[] {
  const detail = entry.kind === 'call' ? entry.call : entry.result;
  if (detail.taskId !== undefined) return [];
  const turnKey = entry.sourceKey ?? detail.sourceKey;
  const sourceKey =
    turnKey === undefined
      ? undefined
      : hops.reduce((key, hop) => `copied:${hop}:${key}`, turnKey);
  if (entry.kind === 'call')
    return [
      sourceKey === undefined
        ? { kind: 'call', call: { ...entry.call, sourceKey: undefined } }
        : { kind: 'call', sourceKey, call: { ...entry.call, sourceKey } },
    ];
  return [
    sourceKey === undefined
      ? { kind: 'result', result: { ...entry.result, sourceKey: undefined } }
      : { kind: 'result', sourceKey, result: { ...entry.result, sourceKey } },
  ];
}

/** `listChatToolActivity` with the sessions whose event log was not read whole. */
export interface ChatToolActivityRead {
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly toolActivity: readonly CloudChatToolActivity[];
  readonly incompleteSessionIds: readonly string[];
  /** Held messages run on the background work's settings (CAN-5280). */
  readonly keptSettingsWarnings?: readonly CloudHarnessWarning[];
  /** The newest compaction that reports its size, from the same walk (CAN-6509). */
  readonly latestCompaction?: {
    readonly tokensBefore?: number;
    readonly tokensAfter: number;
  };
}

/**
 * Each session's activity, read once while a caller keeps the map: a page
 * read again at a smaller limit reuses it rather than walk the event log
 * again (CAN-6924).
 */
export type ChatActivityReads = Map<string, Promise<CloudChatActivity>>;

function chatActivity(
  chat: OwnedChat,
  sessionId: string,
  activityReads: ChatActivityReads | undefined,
): Promise<CloudChatActivity> {
  const kept = activityReads?.get(sessionId);
  if (kept !== undefined) return kept;
  const read = listChatActivity(chat, sessionId);
  activityReads?.set(sessionId, read);
  return read;
}

/**
 * The tool activity of `sessionIds`, oldest session first, and which of them
 * could not be read whole, so a caller can say so rather than show their
 * tool calls without details (REG-3022 C3).
 */
export async function readChatToolActivity(
  chat: OwnedChat,
  sessionIds: readonly string[],
  activityReads?: ChatActivityReads,
): Promise<ChatToolActivityRead> {
  const reads = await Promise.all(
    sessionIds.map(async (sessionId) => ({
      sessionId,
      read: await chatActivity(chat, sessionId, activityReads),
    })),
  );
  // Sessions come oldest first, and each one's compactions in event order.
  const latest = reads
    .flatMap(({ read }) => read.compactions)
    .findLast((compaction) => compaction.tokensAfter !== undefined);
  return {
    ...(latest?.tokensAfter === undefined
      ? {}
      : {
          latestCompaction: {
            ...(latest.tokensBefore === undefined
              ? {}
              : { tokensBefore: latest.tokensBefore }),
            tokensAfter: latest.tokensAfter,
          },
        }),
    toolActivity: reads.flatMap(({ read }) => read.toolActivity),
    taskErrors: reads.flatMap(({ read }) => read.taskErrors ?? []),
    incompleteSessionIds: reads.flatMap(({ sessionId, read }) =>
      read.eventLogComplete ? [] : [sessionId],
    ),
    keptSettingsWarnings: reads.flatMap(({ read }) =>
      read.harnessWarnings.filter(
        (warning) => warning.warningCode === BACKGROUND_WORK_SETTINGS_KEPT,
      ),
    ),
  };
}

const LIVE_CHAT_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'STARTING',
  'RUNNING',
  'CONTINUE_REQUESTED',
  'CANCELLING',
]);

/**
 * Core parks a session between turns in `WAITING_FOR_USER`: no turn is
 * running, nothing is terminal, and the next user message resumes it. Idle,
 * not unknown; a queued follow-up drains into it. The same status also covers
 * an interactive callback inside a running turn, which `activeTurnId`
 * separates from idle: with a turn id it is live.
 */
const IDLE_CHAT_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'WAITING_FOR_USER',
]);

/**
 * Statuses a quiet continuation fork (`startImmediately: false`) holds until
 * its first message starts it. Every accepted send persists a stream cursor,
 * so a continued chat with no cursor and no active turn has not been started.
 */
const UNSTARTED_CONTINUATION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'CONTINUE_REQUESTED',
]);

/**
 * A quiet Core fork that no message has started yet. Core forks only: a
 * worktree rebuild's replacement session (`RECOVERY_REBIND`) is a fresh
 * session, never held for a first message.
 */
export function isUnstartedContinuation(
  chat: Pick<OwnedChat, 'continuedFromCoreSessionId' | 'streamAfter'>,
  session: { readonly status: string; readonly activeTurnId?: string },
  currentLink: ChatSessionChain['currentLink'],
): boolean {
  return (
    currentLink !== 'RECOVERY_REBIND' &&
    chat.continuedFromCoreSessionId != null &&
    chat.streamAfter == null &&
    session.activeTurnId === undefined &&
    UNSTARTED_CONTINUATION_STATUSES.has(session.status.toUpperCase())
  );
}

/** How a chat reached its current session; null for its first session. */
export type ChatSessionLink = ChatSessionChain['currentLink'];

/**
 * The chain's `currentLink` without walking the chain: one read, and none for
 * a chat that never moved on. For status callers outside the transcript read,
 * such as the hosted MCP task tools.
 */
export async function currentChatSessionLink(
  chat: Pick<
    OwnedChat,
    'chatId' | 'coreAgentSessionId' | 'continuedFromCoreSessionId'
  >,
): Promise<ChatSessionLink> {
  if (chat.continuedFromCoreSessionId == null) return null;
  const link = await prisma.cloudChatCoreSession.findFirst({
    where: {
      chat: { externalId: chat.chatId },
      successorKind: { in: ['CORE_FORK', 'RECOVERY_REBIND'] },
      successorCoreAgentSessionId: chat.coreAgentSessionId,
    },
    select: { successorKind: true },
    orderBy: { id: 'desc' },
  });
  const kind = link?.successorKind;
  return kind === 'CORE_FORK' || kind === 'RECOVERY_REBIND' ? kind : null;
}

function isLiveChatSession(session: {
  readonly status: string;
  readonly activeTurnId?: string;
}): boolean {
  const status = session.status.toUpperCase();
  return (
    LIVE_CHAT_SESSION_STATUSES.has(status) ||
    (IDLE_CHAT_SESSION_STATUSES.has(status) &&
      session.activeTurnId !== undefined)
  );
}

function isIdleChatSession(session: {
  readonly status: string;
  readonly activeTurnId?: string;
}): boolean {
  return (
    IDLE_CHAT_SESSION_STATUSES.has(session.status.toUpperCase()) &&
    session.activeTurnId === undefined
  );
}

/** Authoritative queue admission state; deliberately does not hydrate history. */
export async function loadChatStatus(chat: OwnedChat): Promise<
  Pick<CloudChatBootstrap, 'terminalSession' | 'livenessUnknown'> & {
    sourceAgentSessionId: string;
  }
> {
  const identity = { sourceAgentSessionId: chat.coreAgentSessionId };
  try {
    const session = await getCoreFacade().getAgentSession(
      chat.accountId,
      chat.coreAgentSessionId,
    );
    const status = session.status.toUpperCase();
    if (isLiveChatSession(session) || isIdleChatSession(session))
      return identity;
    if (isTerminalChatSessionStatus(status)) {
      return {
        ...identity,
        terminalSession: {
          status,
          sourceAgentSessionId: chat.coreAgentSessionId,
        },
      };
    }
  } catch {
    // A failed read is not evidence that a queued turn may be sent.
  }
  return { ...identity, livenessUnknown: true };
}

/**
 * The harness Core binds a chat's answered model to: the chat's running
 * harness, which the web's model picker restricts a pick to and a send's
 * model repair (`resolveEffectiveChatModelDefinitionId`) holds the chat to.
 * Undefined when the model names no explicit binding. A failed read throws;
 * callers treat it as unknown, which restricts nothing.
 */
export async function answeredModelHarness(
  accountId: string,
  modelDefinitionId: string,
): Promise<AiGatewayHarness | undefined> {
  const definition =
    (await loadCoreModelDefinitionSnapshot()).find(
      (candidate) => candidate.id === modelDefinitionId,
    ) ??
    // Gateway models are the chat account's own definitions (CAN-5811).
    (await getCoreFacade().listAccountModelDefinitions(accountId)).find(
      (candidate) => candidate.id === modelDefinitionId,
    );
  return definition === undefined
    ? undefined
    : resolveExplicitCoreHarness(definition);
}

async function withOwnedChatExecutionHarness(
  accountId: string,
  messages: readonly CoreMessage[],
  activity: CloudChatActivity,
  state: Pick<
    CloudChatBootstrap,
    | 'activeStream'
    | 'activeTurnId'
    | 'activeUserMessageId'
    | 'livenessUnknown'
    | 'terminalSession'
  > = {},
): Promise<CloudChatBootstrap> {
  const activityFields = {
    toolActivity: activity.toolActivity,
    ...(activity.taskErrors?.length ? { taskErrors: activity.taskErrors } : {}),
    ...(activity.taskMessages === undefined ||
    activity.taskMessages.length === 0
      ? {}
      : { taskMessages: activity.taskMessages }),
    ...(activity.harnessWarnings.length === 0
      ? {}
      : { harnessWarnings: activity.harnessWarnings }),
    ...(activity.compactions.length === 0
      ? {}
      : { compactions: activity.compactions }),
  };
  const modelDefinitionId = latestAnsweredModelDefinitionId(messages);
  if (modelDefinitionId === undefined) {
    return { messages, ...activityFields, ...state };
  }
  try {
    const executionHarness = await answeredModelHarness(
      accountId,
      modelDefinitionId,
    );
    return {
      messages,
      ...activityFields,
      ...state,
      ...(executionHarness === undefined ? {} : { executionHarness }),
    };
  } catch {
    // Transcript hydration remains useful when runtime metadata is unavailable.
    return { messages, ...activityFields, ...state };
  }
}

/** A chain cut at its bound says its history is incomplete, never silently. */
function withChainTruncationWarning(
  chain: ChatSessionChain,
  activity: CloudChatActivity,
): CloudChatActivity {
  if (!chain.truncated) return activity;
  return {
    ...activity,
    harnessWarnings: [...activity.harnessWarnings, WARNING_HISTORY_TRUNCATED],
  };
}

function withContinuationWarningFallback(
  chat: OwnedChat,
  messages: readonly CoreMessage[],
  activity: CloudChatActivity,
): CloudChatActivity {
  if (
    chat.continuedFromCoreSessionId == null ||
    messages.length === 0 ||
    activity.eventLogComplete ||
    activity.harnessWarnings.some(
      (warning) =>
        warning.warningCode === 'HARNESS_SESSION_CONTINUITY_LOST' ||
        warning.eventId === WARNING_HISTORY_UNAVAILABLE.eventId,
    )
  ) {
    return activity;
  }
  return {
    ...activity,
    harnessWarnings: [...activity.harnessWarnings, WARNING_HISTORY_UNAVAILABLE],
  };
}

/**
 * Observe Core liveness before hydrating its transcript.
 * The cursor persisted from the accepted user message is the boundary before
 * that turn's client events, so replay reconstructs the in-flight turn while
 * the hydrated transcript supplies settled history. The caller resolves
 * `OwnedChat` before reaching this function, so neither lookup can probe
 * another user's Core session.
 */
export async function loadChatBootstrap(
  chat: OwnedChat,
  limit = 50,
): Promise<CloudChatBootstrap> {
  const bootstrap = await loadUnmarkedChatBootstrap(chat, limit);
  const requestIds = bootstrap.messages.flatMap((message) =>
    message.role === 'USER' && message.clientRequestId !== undefined
      ? [message.clientRequestId]
      : [],
  );
  const [marks, senders] = await Promise.all([
    cloudWatcherDeliveryMarks(chat, requestIds),
    cloudTurnProvenanceSenders(
      chat.chatId,
      bootstrap.messages.flatMap((message) =>
        message.role === 'USER' &&
        message.clientRequestId !== undefined &&
        message.agentSent === undefined
          ? [message.clientRequestId]
          : [],
      ),
    ),
  ]);
  if (marks.size === 0 && senders.size === 0) return bootstrap;
  return {
    ...bootstrap,
    messages: bootstrap.messages.map((message) => {
      if (message.role !== 'USER' || message.clientRequestId === undefined) {
        return message;
      }
      const id = canonicalizeUuid(message.clientRequestId);
      const watcherFired = marks.get(id);
      const agentSent = message.agentSent ?? senders.get(id);
      return {
        ...message,
        ...(watcherFired === undefined ? {} : { watcherFired }),
        ...(agentSent === undefined ? {} : { agentSent }),
      };
    }),
  };
}

async function loadUnmarkedChatBootstrap(
  chat: OwnedChat,
  limit: number,
): Promise<CloudChatBootstrap> {
  // Observe liveness before history: a terminal snapshot then needs only one read.
  const sessionRead = getCoreFacade()
    .getAgentSession(chat.accountId, chat.coreAgentSessionId)
    .catch(() => null);
  // The transcript spans the chat's session chain (REG-3022 C3), read from
  // the database while Core answers liveness; liveness, the active turn, the
  // cold-open guard and the warning fallback read the current session's own
  // messages only, and the stream stays on it.
  const unlinked = unlinkedChatSessionChain(chat);
  const [session, chain] =
    unlinked === undefined
      ? await Promise.all([sessionRead, chatSessionChain(chat)])
      : [await sessionRead, unlinked];
  const [transcriptRead, currentActivity] = await Promise.all([
    readChatTranscript(chat, chain, { limit }),
    listChatActivity(chat),
  ]);
  const transcript = transcriptRead.segments;
  const messages = transcript.flatMap((segment) => segment.messages);
  const currentMessages = transcript.at(-1)?.messages ?? [];
  const [earlierActivity, forkActivity] = await Promise.all([
    withEarlierSessionActivity(chat, transcript, currentActivity),
    readForkSourceToolActivity(
      chat,
      chain.segments.map((segment) => segment.sessionId),
    ),
  ]);
  const chainActivity =
    forkActivity.length === 0
      ? earlierActivity
      : {
          ...earlierActivity,
          toolActivity: [...forkActivity, ...earlierActivity.toolActivity],
        };
  const activity = withChainTruncationWarning(
    { ...chain, truncated: chain.truncated || transcriptRead.incomplete },
    withContinuationWarningFallback(chat, currentMessages, chainActivity),
  );
  let terminalStatus: string;
  try {
    if (!session) throw new Error('Session status unavailable');
    const status = session.status.toUpperCase();
    if (isUnstartedContinuation(chat, session, chain.currentLink)) {
      // No turn to attach to, and reporting liveness as unknown would park
      // the queued send that is supposed to start this fork.
      return await withOwnedChatExecutionHarness(
        chat.accountId,
        messages,
        activity,
        {},
      );
    }
    if (
      status === 'QUEUED' &&
      session.activeTurnId === undefined &&
      chat.streamAfter == null &&
      chat.continuedFromCoreSessionId == null &&
      currentMessages.length === 0
    ) {
      // Core defers an empty Cowork session until its first explicit Send.
      // Attaching a live stream here queues that Send behind a nonexistent turn.
      if (chat.worktree == null)
        return await withOwnedChatExecutionHarness(
          chat.accountId,
          messages,
          activity,
          {},
        );
      const worktree = await prisma.cloudWorktree.findUnique({
        where: { externalId: chat.worktree.externalId },
        select: { rootChatExternalId: true, firstMessage: true },
      });
      const firstMessage = readCloudWorktreeFirstMessage(
        worktree?.firstMessage,
      );
      if (
        worktree?.rootChatExternalId === chat.chatId &&
        // Never held a first message (an unreadable claim is not null here),
        // or withdrew it before any delivery.
        (worktree.firstMessage === null ||
          (firstMessage?.status === 'withdrawn' && firstMessage.attempts === 0))
      ) {
        // The deferred root has no turn until its first send.
        return await withOwnedChatExecutionHarness(
          chat.accountId,
          messages,
          activity,
          {},
        );
      }
    }
    if (isLiveChatSession(session)) {
      const activeUserMessageId =
        session.activeTurnId === undefined
          ? undefined
          : currentMessages.find(
              (message) =>
                message.role === 'USER' &&
                message.sourceKey === session.activeTurnId,
            )?.id;
      const activeTurn =
        session.activeTurnId === undefined
          ? {}
          : {
              activeTurnId: session.activeTurnId,
              ...(activeUserMessageId === undefined
                ? {}
                : { activeUserMessageId }),
            };
      if (chat.streamAfter == null && currentMessages.length > 0) {
        // Replaying from event zero cannot dedupe against hydrated Core
        // message ids. Preserve an existing attachment, but do not cold-open
        // without the authoritative cursor.
        return await withOwnedChatExecutionHarness(
          chat.accountId,
          messages,
          activity,
          {
            livenessUnknown: true,
            ...activeTurn,
          },
        );
      }
      return await withOwnedChatExecutionHarness(
        chat.accountId,
        messages,
        activity,
        {
          activeStream:
            chat.streamAfter == null ? {} : { after: chat.streamAfter },
          ...activeTurn,
        },
      );
    }
    if (isIdleChatSession(session)) {
      return await withOwnedChatExecutionHarness(
        chat.accountId,
        messages,
        activity,
        {},
      );
    }
    if (!isTerminalChatSessionStatus(status)) {
      return await withOwnedChatExecutionHarness(
        chat.accountId,
        messages,
        activity,
        {
          livenessUnknown: true,
        },
      );
    }
    terminalStatus = status;
  } catch {
    return withOwnedChatExecutionHarness(chat.accountId, messages, activity, {
      livenessUnknown: true,
    });
  }
  return withOwnedChatExecutionHarness(chat.accountId, messages, activity, {
    terminalSession: {
      status: terminalStatus,
      sourceAgentSessionId: chat.coreAgentSessionId,
    },
  });
}

/**
 * Stop the chat's in-flight turn (the composer's Stop control).
 *
 * A READY row is supposed to carry its session id, but the blank `''` sentinel
 * is what an unsettled row looks like, so it is rejected here rather than sent
 * to Core as an empty path segment — the caller answers the same 404 it gives an
 * unknown chat. Core's own refusal (409 AGENT_SESSION_BUSY when it cannot take
 * the session terminal) rides out as a `CoreApiError`: a Stop that did not stop
 * anything must read as a failure, never as a silent success.
 */
export async function cancelChatTurn(
  chat: OwnedChat,
): Promise<{ status: string }> {
  if (chat.coreAgentSessionId === '') {
    throw new CloudNotFoundError(`cloud chat ${chat.chatId} has no session`);
  }
  const cancelled = await getCoreFacade().cancelAgentSession(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  return { status: cancelled.status };
}

/**
 * Interrupt one turn of the chat. `reason` is the user's Stop unless a
 * trusted server caller says another chat's agent asked (CAN-6306).
 */
export async function interruptChatTurn(
  chat: OwnedChat,
  turnId: string,
  reason: CoreTurnInterruptReason = 'user',
): Promise<AgentTurnInterruptResult> {
  if (chat.coreAgentSessionId === '') {
    throw new CloudNotFoundError(`cloud chat ${chat.chatId} has no session`);
  }
  return getCoreFacade().interruptAgentSessionTurn(
    chat.accountId,
    chat.coreAgentSessionId,
    turnId,
    reason,
  );
}

/**
 * Interrupts the running turn a client names by its conversation turn id,
 * as the web core's snapshot and send receipt name it (CAN-6393). Core
 * interrupts by the session's own active turn id, which a conversation v2
 * session reports as its run source key (`conversationTurnIdOf`); a named
 * turn that is not the session's active one, or whose run Core no longer
 * finds when interrupted, has already ended.
 */
export async function interruptChatConversationTurn(
  chat: OwnedChat,
  turnId: string,
  reason: CoreTurnInterruptReason = 'user',
): Promise<AgentTurnInterruptResult> {
  if (chat.coreAgentSessionId === '') {
    throw new CloudNotFoundError(`cloud chat ${chat.chatId} has no session`);
  }
  const facade = getCoreFacade();
  const session = await facade.getAgentSession(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  const active = session.activeTurnId;
  if (
    active === undefined ||
    (active !== turnId && conversationTurnIdOf(active) !== turnId)
  )
    return { outcome: 'already_terminal', turnId };
  try {
    return await facade.interruptAgentSessionTurn(
      chat.accountId,
      chat.coreAgentSessionId,
      active,
      reason,
    );
  } catch (error) {
    // The run ended between the read and the interrupt: a turn already over
    // is not an error (core.chat.turn.cancel).
    if (error instanceof CoreApiError && error.status === 404)
      return { outcome: 'already_terminal', turnId };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Straggler reconciliation
// ---------------------------------------------------------------------------

/**
 * How long a row may sit unsettled before it is presumed abandoned. `createChat`
 * is synchronous and answers in seconds, so anything still PENDING after this
 * window belongs to a request that is long gone.
 */
const DEFAULT_STRAGGLER_AGE_MS = 15 * 60 * 1000;

/**
 * How long a row carrying NO session id must sit before it is retired anyway.
 *
 * A blank `coreAgentSessionId` is ambiguous, not empty: the saga starts the Core
 * session before `recordMintedSession` persists its id, so a crash in that
 * window leaves a live, billable session whose only local claim is this row.
 * Core exposes no way to ask "is there a session for idempotency key X" — the
 * session list DTO carries no `clientIdempotencyKey` and the endpoint takes no
 * filter (verified against agentic-core `agent-sessions.service.ts`) — and
 * re-issuing the idempotent create as a probe would MINT one for every row that
 * genuinely has none. So the row is held instead of resolved.
 *
 * The constraint on the number: long enough that the warn emitted at retirement
 * is not the first anyone hears of it inside a working day, and far above
 * `DEFAULT_STRAGGLER_AGE_MS`, which only has to outlast an in-flight create.
 * Holding costs a row that no read path can see; retiring early costs a paid
 * session nobody can reach again.
 */
const BLANK_SESSION_SAFETY_AGE_MS = 24 * 60 * 60 * 1000;

/** Bound on one pass, so a pathological backlog cannot stall the cron. */
const STRAGGLER_BATCH_SIZE = 200;

/**
 * Core session statuses that mean the session is over, not merely not started
 * yet. Anything else — QUEUED, RUNNING, COMPLETED — is a session whose transcript
 * the user can still open, so the row is worth adopting.
 */
const DEAD_CORE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'EXPIRED',
  'TERMINATED',
]);

type CoreSessionLiveness = 'alive' | 'gone' | 'unknown';

/** One unsettled row plus the Core account its session (if any) belongs to. */
interface ProvisioningStraggler {
  readonly id: number;
  readonly externalId: string;
  readonly coreAgentSessionId: string;
  readonly coreContextAccountId: string;
  /** Claim time — what the blank-id safety age below is measured against. */
  readonly createdAt: Date;
}

/**
 * What to do with a row that never recorded a session id.
 *
 * The invariant: a missing LOCAL id is not proof Core did not commit. Until the
 * safety age it is deferred like an unreachable Core, and only then retired —
 * with a warn that names the row, because its `externalId` is the very
 * idempotency key the session would have been created under, so the log line is
 * everything a human needs to find (or rule out) the orphan in Core.
 */
function blankSessionLiveness(
  row: ProvisioningStraggler,
  now: number,
): CoreSessionLiveness {
  if (now - row.createdAt.getTime() < BLANK_SESSION_SAFETY_AGE_MS) {
    return 'unknown';
  }
  logger.warn('retiring a cloud chat claim that may own a live core session', {
    chatExternalId: row.externalId,
    coreContextAccountId: row.coreContextAccountId,
    createdAt: row.createdAt.toISOString(),
    // Spelled out because the reconciliation depends on it: if a session was
    // minted for this row, Core holds it under this exact idempotency key.
    coreIdempotencyKey: row.externalId,
  });
  return 'gone';
}

/**
 * Is the Core session behind an unsettled row still worth adopting?
 *
 * The three-way answer is the point. Treating an unreachable Core as `gone`
 * would archive every straggler in the batch during a Core outage — including
 * rows whose sessions are perfectly healthy — so only a definitive 404 or a dead
 * status counts as gone; everything else defers to the next pass.
 *
 * Callers must have a session id to ask about: a row with none is not answered
 * here (see `blankSessionLiveness`), because "we never wrote an id" is a fact
 * about this side only.
 */
async function coreSessionLiveness(
  accountId: string,
  coreAgentSessionId: string,
): Promise<CoreSessionLiveness> {
  try {
    const session = await getCoreFacade().getAgentSession(
      accountId,
      coreAgentSessionId,
    );
    return DEAD_CORE_SESSION_STATUSES.has(session.status.toUpperCase())
      ? 'gone'
      : 'alive';
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 404) return 'gone';
    return 'unknown';
  }
}

/**
 * Adopt-or-retire the chat rows a provisioning run left unsettled.
 *
 * Delegated child rows are not stragglers: `sweepDelegatedChildRows` is
 * their only sweep (CAN-6298), because adopting one means asking Core about
 * its delegation, not its session.
 *
 * Runs after the billing sweep in the same cron pass. Both writes are guarded on
 * the row still being unsettled and unarchived, so two overlapping passes (or a
 * settle racing in from `createChat`) collapse instead of fighting, and the
 * returned counts are rows actually changed rather than rows visited.
 *
 * Rows carrying a session id are decided by asking Core. Rows carrying none are
 * ambiguous rather than empty and are held to a much longer age
 * (`BLANK_SESSION_SAFETY_AGE_MS`), so the default window never retires a claim
 * on a session Core may have committed.
 *
 * The candidate query is raw for one specific reason: Prisma renders an enum
 * comparison as `provisioning_state <> CAST($1::text AS "CloudProvisioningState")`
 * (and the `in` form as the same cast over an array), which Postgres will not
 * const-fold, so it can never prove the partial index's predicate and falls back
 * to a sequential scan of every chat ever created — measured at 50k rows: 3.0 ms
 * seq scan vs 0.035 ms index scan. Written with the two enum values as literals
 * the planner proves it and uses `cloud_chats_provisioning_state_idx`. They are
 * compile-time constants, never input. Do NOT "simplify" this back to
 * `findMany` — it silently un-indexes the sweep.
 */
export async function reconcileProvisioningStragglers(options: {
  olderThanMs?: number;
}): Promise<{
  retired: number;
  settled: number;
  /** More stragglers than this batch covered; the next cron pass continues. */
  stragglersHadMore: boolean;
}> {
  const requested = options.olderThanMs;
  const olderThanMs =
    typeof requested === 'number' &&
    Number.isFinite(requested) &&
    requested >= 0
      ? requested
      : DEFAULT_STRAGGLER_AGE_MS;

  const rows = await prisma.$queryRaw<ProvisioningStraggler[]>`
    SELECT c."id"                      AS "id",
           c."external_id"             AS "externalId",
           c."core_agent_session_id"   AS "coreAgentSessionId",
           c."created_at"              AS "createdAt",
           a."core_context_account_id" AS "coreContextAccountId"
    FROM "cloud_chats" c
    JOIN "cloud_workspaces" w ON w."id" = c."workspace_id"
    JOIN "cloud_accounts" a ON a."id" = w."account_id"
    WHERE c."provisioning_state" IN ('PENDING', 'FAILED')
      AND c."archived_at" IS NULL AND c."purged_at" IS NULL AND w."archived_at" IS NULL AND w."purged_at" IS NULL
      AND c."delegation_claimed_at" IS NULL
      AND c."created_at" < ${new Date(Date.now() - olderThanMs)}
    ORDER BY c."created_at" ASC
    LIMIT ${STRAGGLER_BATCH_SIZE + 1}
  `;
  // One extra row is the `stragglersHadMore` probe, never a candidate: without
  // it the batch cap is invisible and a backlog looks like a quiet system.
  const stragglersHadMore = rows.length > STRAGGLER_BATCH_SIZE;
  const batch = rows.slice(0, STRAGGLER_BATCH_SIZE);

  const now = Date.now();
  let retired = 0;
  let settled = 0;
  for (const row of batch) {
    try {
      const liveness = row.coreAgentSessionId
        ? await coreSessionLiveness(
            row.coreContextAccountId,
            row.coreAgentSessionId,
          )
        : blankSessionLiveness(row, now);
      if (liveness === 'unknown') continue;

      const guard = {
        id: row.id,
        provisioningState: { not: 'READY' },
        archivedAt: null,
        purgedAt: null,
      } as const;
      if (liveness === 'alive') {
        const result = await finalizeProvisionedChat(row.id);
        if (result.count > 0) settled += 1;
      } else {
        // Never deleted: archiving keeps the externalId claimed, so a client
        // still holding the optimistic id cannot collide with a fresh chat.
        const result = await prisma.$transaction(async (tx) => {
          const candidate = await tx.cloudChat.findUnique({
            where: { id: row.id },
            select: { workspaceId: true },
          });
          if (!candidate) return { count: 0 };
          await assertLiveWorkspaceForWrite(tx, candidate.workspaceId);
          return tx.cloudChat.updateMany({
            where: guard,
            data: { archivedAt: new Date() },
          });
        });
        if (result.count > 0) retired += 1;
      }
    } catch (error) {
      // One bad row must not abort the pass; the next one revisits it.
      logger.warn('cloud provisioning straggler could not be reconciled', {
        chatExternalId: row.externalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (retired > 0 || settled > 0 || stragglersHadMore) {
    logger.info('cloud provisioning stragglers reconciled', {
      retired,
      settled,
      stragglersHadMore,
    });
  }
  return { retired, settled, stragglersHadMore };
}
