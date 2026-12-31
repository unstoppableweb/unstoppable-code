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

export class CloudAccountProvisioningError extends Error {
  readonly code = 'CLOUD_ACCOUNT_PROVISIONING' as const;
  readonly retryAfterSeconds = 2;

  constructor() {
    super('Cloud account is still being set up. Try again in a moment.');
    this.name = 'CloudAccountProvisioningError';
  }
}

export class CloudWorkspaceProvisioningError extends Error {
  readonly code = 'CLOUD_WORKSPACE_PROVISIONING' as const;
  readonly retryAfterSeconds = 2;

  constructor() {
    super('Cloud workspace is still being set up. Try again in a moment.');
    this.name = 'CloudWorkspaceProvisioningError';
  }
}

export class CloudProvisioningLimitError extends Error {
  readonly code = 'CLOUD_PROVISIONING_LIMIT' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Too many cloud workspaces started recently. Try again shortly.');
    this.name = 'CloudProvisioningLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class CloudCapabilityStateConflictError extends Error {
  constructor() {
    super('capability state changed concurrently; retry the request');
    this.name = 'CloudCapabilityStateConflictError';
  }
}

export class CloudTerminalSourceConflictError extends Error {
  constructor() {
    super('terminal source changed');
    this.name = 'CloudTerminalSourceConflictError';
  }
}

export class CloudContinuationReceiptConflictError extends Error {
  constructor() {
    super('pre-fix continuation receipt');
    this.name = 'CloudContinuationReceiptConflictError';
  }
}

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

export class CloudInvalidModelError extends Error {
  constructor() {
    super('model is not available');
    this.name = 'CloudInvalidModelError';
  }
}

export class CloudModelRoutingUnavailableError extends Error {
  constructor() {
    super('Model routing is unavailable');
    this.name = 'CloudModelRoutingUnavailableError';
  }
}

export class CloudConversationV2UnavailableError extends Error {
  readonly code = 'cloud-conversation-v2-unavailable';
  constructor() {
    super("Can't start a new chat right now. Try again in a moment.");
    this.name = 'CloudConversationV2UnavailableError';
  }
}

export class CloudChatExternalIdTakenError extends Error {
  constructor() {
    super('The chat id is already taken');
    this.name = 'CloudChatExternalIdTakenError';
  }
}

export class CloudOwnerOrganizationNotFoundError extends Error {
  readonly code = 'organization_not_found';
  constructor() {
    super('Organization not found');
    this.name = 'CloudOwnerOrganizationNotFoundError';
  }
}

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
  const member = { userId, organizationId, workspaceExternalId };
  if (providerRepoId !== null) {
    await requireNoMemberRepositoryCopy(prisma, { ...member, providerRepoId });
  }
  await requireMemberRepositoryProjectCapacity(prisma, member);
}

async function requireMemberRepositoryProjectCapacity(
  client: Prisma.TransactionClient,
  member: {
    readonly userId: number;
    readonly organizationId: number;
    readonly workspaceExternalId: string;
  },
): Promise<void> {
  const projects = await client.cloudWorkspace.count({
    where: {
      ownerOrganizationId: member.organizationId,
      account: { userId: member.userId },
      executionKind: 'REPOSITORY',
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

async function requireNoMemberRepositoryCopy(
  client: Prisma.TransactionClient,
  member: {
    readonly userId: number;
    readonly organizationId: number;
    readonly workspaceExternalId: string;
    readonly providerRepoId: string;
  },
): Promise<void> {
  const copy = await client.cloudWorkspace.findFirst({
    where: {
      ownerOrganizationId: member.organizationId,
      account: { userId: member.userId },
      executionKind: 'REPOSITORY',
      repositorySourceKind: { not: 'COMPOSITION' },
      archivedAt: null,
      expiresAt: null,
      purgedAt: null,
      externalId: { not: member.workspaceExternalId },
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

export {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from './model-library-error';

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

export interface CloudChatAgentLineage {
  readonly spawnedByChatExternalId: string;
  readonly depth: number;
}

export interface CloudChatSummary {
  readonly externalId: string;
  readonly title: string | null;
  readonly taskChatExternalId: string | null;
  readonly worktreeId?: string | null;
  readonly modelDefinitionId: string | null;
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel: string | null;
  readonly fastMode?: boolean;
  readonly coreAgentSessionId: string;
  readonly protocolVersion?: 1 | 2;
  readonly createdAtMs: number;
  readonly openingClientRequestId?: string;
  readonly capabilityBundles?: CapabilityBundleSessionState;
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly capabilityDefaultsRevision?: string;
  readonly capabilityWarnings?: string[];
  readonly capabilityUnavailable?: CapabilityUnavailable[];
  readonly sharedFrom?: {
    readonly containerId: string;
    readonly owner: { readonly name: string; readonly image?: string };
    readonly workspace?: { readonly id: string; readonly name: string };
    readonly task?: string;
    readonly capabilities?: readonly SharedContainerCapability[];
  };
}

export interface CreateChatResult {
  readonly chat: CloudChatSummary;
  readonly capabilityWarnings?: string[];
}

export interface CloudWorkspaceSummary {
  readonly defaultModelDefinitionId?: string | null;
  readonly modelLibrary?: ModelLibraryAccess;
  readonly chatsHome?: true;
  readonly itemGroups?: SidebarItemGroup[];
  readonly itemGroupsRevision?: number;
  readonly itemGroupingAvailable?: boolean;
  readonly retainedChatCount: number;
  readonly deletionRetentionDays: number;
  readonly revision?: number;
  readonly externalId: string;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly coreSandboxId: string | null;
  readonly createdAtMs: number;
  readonly ownerOrganizationId?: string | null;
  readonly executionKind?: CloudWorkspaceExecutionKind;
  readonly repository?: CloudWorkspaceRepositorySummaryDto | null;
  readonly worktrees?: readonly CloudWorktreeSummaryDto[];
  readonly chats: readonly CloudChatSummary[];
  readonly sharedFrom?: {
    readonly ownerUserId: string;
    readonly cloudWorkspaceId?: string;
  };
}

export interface CloudWorkspaceSettings {
  readonly defaultModelDefinitionId: string | null;
  readonly chatsHome?: true;
  readonly deletionRetentionDays: number;
  readonly externalId: string;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly defaultAgentInstructions: string | null;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly defaultPluginSelectionsUnreadable?: true;
  readonly defaultPluginSelectionsRevision: number;
  readonly starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null;
  readonly startPage?: ProjectStartPage | null;
  readonly seededFromBlueprintExternalId?: string | null;
  readonly sharedTemplateExternalId?: string | null;
  readonly sharedTemplateContentHash?: string | null;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts: readonly string[];
  readonly createdAtMs: number;
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repository: CloudWorkspaceRepositoryDto | null;
}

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

export interface UpdateWorkspaceSettingsResult {
  readonly settings: CloudWorkspaceSettings;
  readonly warnings?: string[];
}

export interface UpdateWorkspaceSettingsOptions {
  readonly expectedDefaultPluginSelectionsRevision?: number;
  readonly expectedRevision?: number;
}

export interface CloudWorkspaceSandboxRoute {
  readonly port: number;
  readonly url: string;
}

export interface CloudWorkspaceSandboxRoutes {
  readonly hostModeEnabled: boolean;
  readonly sandboxStatus: string | null;
  readonly declaredPorts: readonly number[];
  readonly routes: readonly CloudWorkspaceSandboxRoute[];
  readonly expiresAtMs: number | null;
  readonly warnings?: string[];
  readonly worktrees?: readonly CloudWorktreeSandboxRoutes[];
}

export interface CloudWorktreeSandboxRoutes {
  readonly worktreeId: string;
  readonly label: string | null;
  readonly state: CloudWorktreeState;
  readonly sandboxStatus: string | null;
  readonly declaredPorts: readonly number[];
  readonly routes: readonly CloudWorkspaceSandboxRoute[];
  readonly expiresAtMs: number | null;
  readonly warnings?: string[];
}

export interface CloudWorkspaceCapabilityDefaults {
  readonly defaultAgentInstructions: string | null;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly ownerOrganizationId: number | null;
  readonly ownerUserId?: number | null;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  readonly defaultPluginSelectionsRevision: number;
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
}

export interface OwnedChat {
  readonly workspaceId: string;
  readonly taskId?: string;
  readonly workspaceCoreSandboxId: string | null;
  readonly workspaceExecutionKind?: CloudWorkspaceExecutionKind;
  readonly worktree?: OwnedChatWorktree | null;
  readonly boundCoreSandboxId?: string | null;
  readonly sandboxBinding?: OwnedChatSandboxBinding | null;
  readonly chatId: string;
  readonly title?: string | null;
  readonly titleGeneration?: number;
  readonly coreAgentSessionId: string;
  readonly protocolVersion?: number;
  readonly continuedFromCoreSessionId?: string | null;
  readonly streamAfter?: string | null;
  readonly modelDefinitionId?: string | null;
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel?: string | null;
  readonly fastMode?: boolean;
  readonly accountId: string;
  readonly userId: number;
  readonly ownerRoutingUser?: BrowserFeatureFlagUser & { readonly id: number };
  readonly ownerIsGuest: boolean;
  readonly resolveModelLibraryAccess?: () => Promise<ModelLibraryAccess>;
  readonly workspaceDefaultAgentInstructions?: string | null;
  readonly workspaceOwnerOrganizationId?: number | null;
  readonly workspaceOwnerOrganization?: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  readonly workspaceDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceDefaultPluginSelectionsRevision?: number;
  readonly workspaceOwnDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceMcpScopeFills?: unknown;
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
  readonly appliedOrganizationDefaultsRevision?: number | null;
  readonly pluginSelectionOverrides?: PluginSelectionOverrides | null;
  readonly appliedDefaultsRevision?: number;
  readonly syncedCapabilityBundleDigest?: string | null;
  readonly activeCapabilityBundleDigest: string | null;
  readonly pendingCapabilityBundleDigest: string | null;
  readonly retryCapabilityBundleDigest?: string | null;
  readonly pendingCapabilityBundleRetry?: boolean;
  readonly capabilityDeliveryAcceptanceUnknown?: boolean;
  readonly capabilityDeliveryEvidence?: {
    readonly leaseId: string;
    readonly clientRequestId: string;
    readonly deliveredDigest: string;
  };
  readonly capabilityBundleStateVersion: number;
  readonly catalogBrand?: string | null;
}

interface ProvisionedAccount {
  readonly id: number;
  readonly externalId: string;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly coreSandboxTemplateId: string;
}

export const DEFAULT_CHAT_TITLE = 'New chat';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BRANCH_FORK_ID_NAMESPACE = '8e636206-75db-5a2c-bd8c-783e499ec8e4';
const FIRST_WORKSPACE_ID_NAMESPACE = 'c1a2f6de-3b1e-5f7a-9c44-2b7d0e8a51f3';

export const VISIBLE_WORKSPACE_ORDER = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
  { id: 'asc' },
] as const;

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
    ...(capabilityBundles !== undefined ? { capabilityBundles } : {}),
  };
}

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
    const stamped: CloudChatSummary =
      source.defaultsRevision === undefined
        ? withWarnings
        : {
            ...withWarnings,
            capabilityDefaultsRevision: source.defaultsRevision,
          };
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

interface ChatSelectionSource {
  readonly defaults: RemoteControlChatTabPluginSelections | null;
  readonly overrides: PluginSelectionOverrides | null;
  readonly ownDefaults?: RemoteControlChatTabPluginSelections | null;
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
  readonly defaultsRevision?: string;
}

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
    repositories?: readonly CloudWorkspaceRepositorySummaryRow[];
    repositoryManifestSnapshot?: unknown;
    repositorySourceKind?: CloudWorkspaceRepositorySourceKind;
    temporary?: boolean;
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

const WORKSPACE_OWNER_ORGANIZATION_SELECT = {
  select: { id: true, externalId: true },
} as const;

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

interface SandboxTemplateOwner {
  readonly id: number;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly coreSandboxTemplateId: string;
}

const CLOUD_BILLING_PROFILE_NAME = 'canopy-cloud';

const CLOUD_SANDBOX_TEMPLATE_NAME = 'canopy-cloud';

const ACCOUNT_CLAIM_STALE_MS = 60_000;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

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

export async function ensureAccount(
  userId: number,
): Promise<ProvisionedAccount> {
  const existing = await prisma.cloudAccount.findUnique({ where: { userId } });
  if (existing) return resumeAccountClaim(existing);

  const claimed = await prisma.cloudAccount
    .create({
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

  const winner = await prisma.cloudAccount.findUnique({ where: { userId } });
  if (winner && isSettledAccount(winner)) return toProvisionedAccount(winner);
  throw new CloudAccountProvisioningError();
}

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

async function provisionAccountClaim(
  claim: CloudAccountClaim,
): Promise<ProvisionedAccount> {
  const coreContextAccountId =
    claim.coreContextAccountId || (await provisionContextAccount(claim));
  const coreBillingProfileId =
    claim.coreBillingProfileId ||
    (await provisionBillingProfile(claim, coreContextAccountId));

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

interface CreateWorkspaceInput {
  name: string;
  externalId?: string;
  ownerOrganizationId?: number | null;
  installedFromTemplateShareId?: number;
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  settings?: CloudWorkspaceSettingsPatch;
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
          ownerOrganizationId,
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
      (existing.ownerOrganizationId ?? null) === ownerOrganizationId &&
      existing.executionKind === 'COWORK'
    ) {
      return {
        workspace: toWorkspaceSummary(existing, [], account.id),
        inserted: false,
      };
    }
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
      repositories: CLOUD_WORKSPACE_REPOSITORY_SUMMARY_INCLUDE,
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
          cloudWorktree: { select: { externalId: true } },
        },
      },
    },
  });
  const workspaces = listed.filter(
    (workspace) =>
      !workspace.temporary ||
      workspace.worktrees.length > 0 ||
      workspace.chats.length > 0,
  );
  const chatLists = workspaces.map((workspace) =>
    workspace.chats.map((chat) =>
      toChatSummary({ ...chat, worktree: chat.cloudWorktree }),
    ),
  );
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
    return workspace.chats.map((chat): ChatSelectionSource => ({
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
    }));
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
    return toWorkspaceSummary(workspace, chats, workspace.accountId);
  });
}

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

  const adopt = async (
    externalId: string,
  ): Promise<{
    readonly workspace: CloudWorkspaceSummary | null;
    readonly created: boolean;
  }> => {
    const owned = (await listWorkspaces(userId)).filter(
      (workspace) => workspace.executionKind !== 'REPOSITORY',
    );
    const match = owned.find(
      (workspace) => workspace.externalId === externalId,
    );
    return { workspace: match ?? owned[0] ?? null, created: false };
  };

  const prior = await prisma.cloudWorkspace.findUnique({
    where: { externalId: claimedExternalId },
    select: { archivedAt: true, accountId: true },
  });
  const ownedPrior = prior?.accountId === account.id ? prior : null;
  const foreignMarker = prior !== null && ownedPrior === null;
  if (ownedPrior?.archivedAt === null) return adopt(claimedExternalId);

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
        ...(foreignMarker ? {} : { externalId: claimedExternalId }),
      }),
      created: true,
    };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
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
  readonly externalId: string;
  readonly coreSandboxId: string | null;
  readonly sandboxMintedAt: Date | null;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts: readonly string[];
  readonly accountId: number;
  readonly accountExternalId: string;
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly accountSandboxTemplateId: string;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly repositorySandboxTemplateId: string | null;
  readonly repositorySandboxTemplateRevision: number;
}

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
const ownedWorkspaceReads = new WeakMap<
  Request,
  Map<string, Promise<OwnedWorkspaceRow>>
>();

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

export interface RepositoryWorkspaceInsertInput {
  readonly request: CloudRepositoryCreateRequest;
  readonly snapshot: CloudManifestSnapshot;
  readonly repository: CloudWorkspaceRepositoryMetadata;
  readonly children?: readonly CloudWorkspaceRepositoryMetadata[];
}

export interface PersistedRepositoryWorkspace {
  readonly workspace: CloudWorkspaceSummary;
  readonly repository: CloudWorkspaceRepositoryDto;
  readonly inserted: boolean;
}

export interface OwnedRepositoryWorkspace {
  readonly workspace: CloudWorkspaceSummary;
  readonly repository: CloudWorkspaceRepositoryDto | null;
}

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

function projectRepositoryWorkspace(
  row: RepositoryWorkspaceRow,
  repositories: readonly CloudWorkspaceRepositoryDetailRow[],
): Omit<PersistedRepositoryWorkspace, 'inserted'> {
  const repository = toCloudWorkspaceRepositoryDto(row, repositories);
  if (repository === null) {
    throw new Error('Stored repository workspace fails its contract');
  }
  return {
    workspace: toWorkspaceSummary({ ...row, repositories }, [], null),
    repository,
  };
}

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
  await requireNoMemberRepositoryCopy(tx, { ...member, providerRepoId });
  await requireMemberRepositoryProjectCapacity(tx, member);
  return organizationId;
}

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
  if (account === null || !isSettledAccount(account)) {
    throw new CloudAccountProvisioningError();
  }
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

export async function persistRepositoryWorkspace(
  lease: CloudRepositoryCreationLease,
  input: RepositoryWorkspaceInsertInput,
  options: { readonly store?: CloudRepositoryStore } = {},
): Promise<CloudRepositoryFencedResult<PersistedRepositoryWorkspace>> {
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
    if (isUniqueConstraintError(error)) throw repositoryIdempotencyConflict();
    throw error;
  }
}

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

export async function ensureWorkspaceSandbox(
  workspace: OwnedWorkspace,
  userId: number,
  options?: {
    signal?: AbortSignal;
    launchMode?: CoreSandboxLaunchMode;
  },
): Promise<string> {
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
    const claimedRow = await prisma.cloudWorkspace.findUnique({
      where: { id: workspace.id },
    });
    const declaredPorts = effectiveHostPorts(claimedRow ?? workspace);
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
        if (
          attemptedPorts === null &&
          error instanceof CoreApiError &&
          error.status === 404
        ) {
          return;
        }
      }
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

    await reconcileSandboxPorts(declaredPorts);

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

    const winner = await prisma.cloudWorkspace.findUnique({
      where: { id: workspace.id },
    });
    await reconcileBoundSandboxPorts();
    return winner?.coreSandboxId ?? sandbox.externalId;
  } catch (error) {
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

async function tryMintWorkspaceSandboxAtCreation(
  userId: number,
  workspace: OwnedWorkspace,
): Promise<string | null> {
  if (workspace.executionKind === 'REPOSITORY') return null;
  const launchMode: CoreSandboxLaunchMode = 'IMMEDIATE';
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new CoreApiError(504, 'agentic-core request timed out'));
  }, CORE_SANDBOX_PROVISION_TIMEOUT_MS);
  try {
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

const NOT_SETTLED = { not: 'READY' } as const;

async function markProvisioningFailed(chat: {
  id: number;
  externalId: string;
}): Promise<void> {
  try {
    const failed = await prisma.cloudChat.updateMany({
      where: { id: chat.id, provisioningState: NOT_SETTLED },
      data: { provisioningState: 'FAILED' },
    });
    if (failed.count === 0) {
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

async function reclaimUnderWorktreeLock(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspaceId: number;
    readonly userId: number;
    readonly worktreeId: number | null;
    readonly kind: 'chat' | 'fork';
    readonly boundCoreSandboxId: string | null;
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

export type ChatSessionAttach =
  | { readonly kind: 'workspace' }
  | {
      readonly kind: 'worktree';
      readonly coreSandboxId: string;
      readonly sandboxStateChecked?: true;
    };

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
  const customInstructions = sessionCustomInstructions(input.capabilityBundle);
  try {
    onDispatch();
    return await getCoreFacade().startAgentSession(
      workspace.coreContextAccountId,
      {
        agentDefinitionId: input.agentDefinitionId,
        ...coreSessionBillingFields(workspace, {
          billingOwnerEmail: input.billingOwnerEmail,
          billingOwnerExternalId: input.billingOwnerExternalId,
        }),
        title: input.title,
        modelDefinitionId: input.modelDefinitionId,
        thinkingEffort: input.thinkingLevel,
        ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
        ...(input.protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
        attachSandboxId,
        capabilityBundle: input.capabilityBundle,
        egressAllowedHosts: workspace.egressAllowedHosts,
        ...(customInstructions === undefined ? {} : { customInstructions }),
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

interface ProvisionChatTimings {
  ensureWorkspaceSandboxMs?: number;
  startAgentSessionMs?: number;
  recordAndSettleMs?: number;
  openingTurnMs?: number;
}

interface ChatClaim {
  readonly id: number;
  readonly externalId: string;
  readonly modelDefinitionId: string | undefined;
  readonly modelSelectionMode: 'manual' | 'auto';
  readonly thinkingLevel: CoreThinkingUpdate | undefined;
  readonly fastMode: boolean | undefined;
  readonly protocolVersion: 1 | 2;
  readonly catalogBrand: string | null;
  readonly boundCoreSandboxId: string | null;
}

interface ChatExecutionHolder {
  scope: WorktreeExecutionScope | null;
}

interface ProvisionedChat {
  readonly summary: CloudChatSummary;
  readonly catalogBrand: string | null;
}

export async function selectNewChatProtocolVersion(
  coreContextAccountId: string,
): Promise<2> {
  const readiness =
    await getCoreFacade().getAgentConversationReadiness(coreContextAccountId);
  if (!readiness.available) throw new CloudConversationV2UnavailableError();
  return 2;
}

async function provisionChat(
  workspace: OwnedWorkspace,
  input: {
    claim?: ChatClaim;
    externalId?: string;
    title: string | null;
    prompt?: string;
    openingClientRequestId?: string;
    onEffect?: () => void;
    onOpeningTurnAccepted?: (input: {
      readonly chatExternalId: string;
      readonly coreAgentSessionId: string;
      readonly acceptedMessageId: string;
    }) => void | Promise<void>;
    billingOwnerEmail?: string;
    billingOwnerExternalId?: string;
    modelDefinitionId?: string;
    modelSelectionMode?: 'manual' | 'auto';
    sessionModelDefinitionId?: string;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    protocolVersion: 1 | 2;
    taskChatExternalId: string | null;
    sidebarItemGroupId?: string;
    capabilityBundle?: SessionCapabilityBundle;
    pendingCapabilityBundle?: SessionCapabilityBundle;
    pluginSelectionOverrides?: PluginSelectionOverrides;
    appliedDefaultsRevision?: number;
    appliedOrganizationDefaultsRevision?: number | null;
    catalogBrand?: string;
    agentLineage?: CloudChatAgentLineage;
    userId: number;
    worktree: ChatWorktreeRow | null;
    execution: ChatExecutionHolder;
  },
): Promise<ProvisionedChat> {
  const worktreeTarget =
    input.worktree === null ? null : toOwnedChatWorktree(input.worktree);
  if (input.claim === undefined) {
    assertCloudExecutionTarget({ workspace, worktree: worktreeTarget });
  } else {
    assertCloudExecutionBinding({ workspace, worktree: worktreeTarget });
  }
  const config = getAgenticCoreConfig();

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
            where: {
              id: chat.id,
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
      return {
        winner: await tx.cloudChat.findUnique({
          where: { id: chat.id },
          include: { catalogBrand: { select: { key: true } } },
        }),
      };
    });
    if (lost !== undefined) {
      const { winner } = lost;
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
      throw new CloudNotFoundError('chat not found');
    }
  } else {
    const capabilityBundle = input.capabilityBundle;
    const catalogBrandId =
      input.catalogBrand === undefined
        ? null
        : await catalogBrandIdOf(input.catalogBrand);
    const claimExternalId =
      input.externalId ?? (input.worktree === null ? undefined : randomUUID());
    const data = {
      workspaceId: workspace.id,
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
        readCloudItemGroups(live.itemGroups);
      }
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
    if (outcome === 'failed') {
      logger.warn('cloud.chat_provisioned', event);
    } else {
      logger.info('cloud.chat_provisioned', event);
    }
  };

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
      title: input.title ?? DEFAULT_CHAT_TITLE,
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

  await recordMintedSession(chat, coreAgentSessionId, provisioningToken).catch(
    (error: unknown): never => {
      recordRecordAndSettle();
      logProvisioned('failed', coreAgentSessionId, error);
      throw error;
    },
  );

  const settled = await finalizeProvisionedChat(chat.id).catch(
    (error: unknown): never => {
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

  const prompt = input.prompt?.trim();
  if (prompt) {
    const openingTurnStartedAt = Date.now();
    try {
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
  return {
    rootExternalId: parent.taskChatExternalId ?? parent.externalId,
    cloudWorktreeId: parent.cloudWorktreeId ?? null,
  };
}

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
    if (input.worktreeId !== undefined || parentWorktreeId !== null) {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    }
    return null;
  }
  let row: ChatWorktreeRow | null = null;
  if (input.parent !== null) {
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
    if (input.worktreeId !== undefined && row.purgedAt === null) {
      await assertCloudWorktreeNotMoved(
        userId,
        input.worktreeId,
        workspace.externalId,
      );
    }
    throw new CloudNotFoundError('worktree not found');
  }
  assertCloudExecutionBinding({
    workspace,
    worktree: row === null ? null : toOwnedChatWorktree(row),
  });
  if (
    row !== null &&
    input.worktreeId !== undefined &&
    input.worktreeId.toLowerCase() !== row.externalId
  ) {
    throw new CloudWorktreeError('cloud-worktree-binding-invalid');
  }
  return row;
}

export const MAX_FRESH_SANDBOXES_PER_WINDOW = 5;

interface HeldSandboxMint {
  readonly mintedAt: Date;
}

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

async function assertFreshSandboxBudget(
  userId: number,
  workspace: OwnedWorkspace,
): Promise<void> {
  if (workspace.coreSandboxId) return;

  const held = await readWorkspaceSandboxMints(
    workspace.accountId,
    workspace.id,
  );
  if (held.length + 1 <= MAX_FRESH_SANDBOXES_PER_WINDOW) {
    return;
  }

  const retryAfterSeconds = retryAfterSecondsFor(held);
  logger.warn('cloud chat create hit the fresh-sandbox bound', {
    userId,
    workspaceId: workspace.id,
    mintedWorkspaces: held.length,
    retryAfterSeconds,
  });
  throw new CloudProvisioningLimitError(retryAfterSeconds);
}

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
    requestContext?: Request;
    externalId?: string;
    ownerIsGuest?: boolean;
    modelLibraryRequiresPurchase?: boolean;
    billingOwnerEmail?: string;
    billingOwnerExternalId?: string;
    policyOwner?: VerifiedWorkOwner;
    title?: string;
    prompt?: string;
    openingClientRequestId?: string;
    onEffect?: () => void;
    onOpeningTurnAccepted?: (input: {
      readonly chatExternalId: string;
      readonly coreAgentSessionId: string;
      readonly acceptedMessageId: string;
    }) => void | Promise<void>;
    modelDefinitionId?: string;
    modelSelectionMode?: 'auto';
    assertAutoModelRoutingAvailable?: () => Promise<void>;
    resolveAutoModelDefinitionId?: () => Promise<string>;
    thinkingLevel?: CoreThinkingUpdate;
    fastMode?: boolean;
    requireConversationV2?: boolean;
    requireExternalId?: boolean;
    taskChatExternalId?: string;
    worktreeId?: string;
    sidebarItemGroupId?: string;
    catalogBrand?: string;
    agentLineage?: CloudChatAgentLineage;
    prepareCapabilityBundle?: () => Promise<SessionCapabilityBundle>;
    pluginSelectionOverrides?: PluginSelectionOverrides;
    appliedDefaultsRevision?: number;
    appliedOrganizationDefaultsRevision?: number | null;
    policyAssertedModelDefinitionId?: {
      readonly id: string | undefined;
      readonly resolvedId: string | undefined;
    };
  },
): Promise<CreateChatResult> {
  const workspace = await getOwnedWorkspace(userId, workspaceExternalId);
  await assertCloudWorkOwner(userId, workspace.ownerOrganization);
  const workspaceOwner = verifiedWorkOwnerForWorkspace(
    workspace.ownerOrganization,
  );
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
  const parent = await resolveTaskChatParent(
    userId,
    workspace,
    input.taskChatExternalId,
  );
  const taskChatExternalId = parent?.rootExternalId ?? null;
  const worktree = await resolveChatCreateWorktree(userId, workspace, {
    worktreeId: input.worktreeId,
    parent,
  });
  const worktreeTarget =
    worktree === null ? null : toOwnedChatWorktree(worktree);
  let adoptedExternalId: string | undefined;
  let claim: ChatClaim | undefined;
  let claimBundleDigest: string | null = null;
  if (input.externalId && isUuid(input.externalId)) {
    const candidate = input.externalId.toLowerCase();
    const existing = await prisma.cloudChat.findUnique({
      where: { externalId: candidate },
      include: { catalogBrand: { select: { key: true } } },
    });
    const sameWorktree =
      (existing?.cloudWorktreeId ?? null) === (worktree?.id ?? null);
    if (!existing) {
      adoptedExternalId = candidate;
    } else if (
      input.requireExternalId === true &&
      (existing.taskChatExternalId ?? null) !== taskChatExternalId
    ) {
      throw new CloudChatExternalIdTakenError();
    } else if (existing.workspaceId === workspace.id && !sameWorktree) {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    } else if (
      existing.workspaceId === workspace.id &&
      existing.provisioningState === 'READY'
    ) {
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
      claim = {
        id: existing.id,
        externalId: existing.externalId,
        modelDefinitionId: existing.modelDefinitionId ?? undefined,
        modelSelectionMode:
          existing.modelSelectionMode === 'AUTO' ? 'auto' : 'manual',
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
    if (
      input.requireExternalId === true &&
      adoptedExternalId === undefined &&
      claim === undefined
    )
      throw new CloudChatExternalIdTakenError();
  }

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

  if (worktree === null) {
    await measureCloudLatency(
      'create_capacity',
      { workspaceId: workspace.externalId },
      () => assertFreshSandboxBudget(userId, workspace),
    );
  }
  await measureCloudLatency('create_spend_gate', {}, () =>
    assertCloudFunding({
      userId,
      ownerOrganization: workspace.ownerOrganization,
      need: modelFundingNeed(userId, async () => provisioningModelDefinitionId),
    }),
  );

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
  const protocolVersion = claim
    ? claim.protocolVersion
    : await selectNewChatProtocolVersion(workspace.coreContextAccountId);
  if (input.requireConversationV2 === true && protocolVersion !== 2) {
    throw new CloudConversationV2UnavailableError();
  }

  const resolvedCapabilityBundle = claim
    ? await reloadClaimedCapabilityBundle(claim, claimBundleDigest, userId)
    : await measureCloudLatency(
        'create_bundle',
        { workspaceId: workspace.externalId },
        async () => input.prepareCapabilityBundle?.(),
      );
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
  const execution: ChatExecutionHolder = { scope: null };
  const provisionInput: Parameters<typeof provisionChat>[1] = {
    worktree,
    execution,
    claim,
    externalId: adoptedExternalId,
    title:
      input.title?.trim() ||
      (input.prompt === undefined ? null : deriveChatTitle(input.prompt)),
    prompt: input.prompt,
    openingClientRequestId,
    onEffect: input.onEffect,
    onOpeningTurnAccepted: input.onOpeningTurnAccepted,
    billingOwnerEmail: input.billingOwnerEmail,
    billingOwnerExternalId: input.billingOwnerExternalId,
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
  return {
    chat: await withCapabilityDetail(userId, summary, catalogBrand),
    ...(capabilityBundle === undefined
      ? {}
      : { capabilityWarnings: capabilityBundle.payload.warnings }),
  };
}

export type CreateCloudChatInput = Parameters<typeof createChat>[2];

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
      cloudWorktree: { select: CHAT_WORKTREE_SELECT },
    },
  });
  if (!chat) return null;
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

async function catalogBrandIdOf(key: string): Promise<number | null> {
  const brand = await prisma.brand.findUnique({
    where: { key },
    select: { id: true },
  });
  return brand?.id ?? null;
}

const CATALOG_BRAND_ADOPT_MAX_ATTEMPTS = 3;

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
  if (streamAfter === undefined) return true;
  try {
    await prisma.cloudChat.update({
      where: { externalId: chatExternalId },
      data: { streamAfter },
    });
    return true;
  } catch (error) {
    logger.warn('cloud stream cursor not persisted', {
      chatExternalId,
      streamAfter,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function corePostNotAccepted(error: unknown, postAttempted: boolean): boolean {
  return (
    !postAttempted ||
    isChatSendFenceRefusal(error) ||
    (error instanceof CoreApiError &&
      error.status === 409 &&
      (error.code === 'AGENT_SESSION_ALREADY_TERMINAL' ||
        error.code === 'IDEMPOTENCY_KEY_CONFLICT' ||
        error.code === 'IDEMPOTENCY_CONFLICT' ||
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
  readonly resolveModelDefinitionId?: (
    acceptedModelDefinitionId?: string,
  ) => Promise<string | undefined>;
  readonly after?: (callback: () => Promise<void>) => void;
  readonly keepChatSettings?: boolean;
  readonly postMessage?: PostTurnCore<TResult>;
  readonly acceptedRetry?: { readonly isLatest: boolean };
  readonly onEffect?: () => void;
  readonly signal?: AbortSignal;
  readonly holdCapabilityState?: boolean;
}

function coreRequestOptions(
  signal: AbortSignal | undefined,
): { readonly signal: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal };
}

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
  let replayModel: { readonly accepted: string | undefined } | undefined;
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
  let capabilityBundle: SessionCapabilityBundle | undefined;
  const unresolvedDelivery = chat.capabilityDeliveryEvidence;
  const evidence =
    unresolvedDelivery?.clientRequestId === input.clientRequestId
      ? unresolvedDelivery
      : undefined;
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
  const replayResult = isLatestTurn
    ? result
    : {
        ...result,
        streamAfter: chat.streamAfter || undefined,
      };
  if (capabilityBundle === undefined) return replayResult;
  if (evidence === undefined) {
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
  await persistStreamAfter(chat.chatId, result.streamAfter);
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

interface PostTurnInput {
  text: string;
  clientRequestId?: string;
  replayHint?: boolean;
  modelDefinitionId?: string;
  thinkingLevel?: CoreThinkingUpdate;
  fastMode?: boolean;
  additionalContext?: PostMessageInput['additionalContext'];
  sender?: PostMessageInput['sender'];
}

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
          need: modelFundingNeed(chat.userId, async () => {
            await modelResolved;
            return input.modelDefinitionId ?? chat.modelDefinitionId;
          }),
        }),
    ),
  ]);
  options?.signal?.throwIfAborted();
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
  if (committed === undefined || capabilityBundle === undefined) return result;
  return {
    ...result,
    ...(await committedCapabilityResponse(chat, committed, capabilityBundle)),
  };
}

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
    readonly secretRequests?: boolean;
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

interface ChatCapabilityState {
  syncedDigest?: string | null;
  readonly activeDigest: string | null;
  readonly pendingDigest: string | null;
  readonly retryDigest: string | null;
  readonly retryPending: boolean;
  readonly deliveryAcceptanceUnknown: boolean;
  readonly version: number;
  readonly selection?: {
    readonly overrides: PluginSelectionOverrides | null;
    readonly appliedDefaultsRevision: number;
    readonly appliedOrganizationDefaultsRevision: number | null;
  };
}

export interface ChatPluginSelectionState {
  readonly overrides: PluginSelectionOverrides;
  readonly appliedDefaultsRevision: number;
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

export interface CommittedCapabilityState {
  readonly capabilityBundles: CapabilityBundleSessionState;
  readonly capabilityBundleStateVersion: number;
}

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

function committedStateOf(
  state: ChatCapabilityState,
): CommittedCapabilityState {
  return {
    capabilityBundles: sessionStateOf(state),
    capabilityBundleStateVersion: state.version,
  };
}

export type StageCapabilityBundleOutcome = 'staged' | 'reverted' | 'unchanged';

export interface StagedCapabilityBundle extends CommittedCapabilityState {
  readonly outcome: StageCapabilityBundleOutcome;
}

export interface ManagedChatCapabilityTarget {
  readonly chatId: number;
  readonly chatExternalId: string;
  readonly userId: number;
  readonly workspaceId: number;
  readonly workspaceExternalId: string;
  readonly workspaceDefaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly workspaceDefaultPluginSelectionsRevision: number;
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

export interface StageCapabilityBundleOptions {
  readonly selection?: ChatPluginSelectionState;
  readonly expectedVersion?: number;
  readonly holdDefaultsRevision?: true;
}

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

const DERIVED_TITLE_MAX_LENGTH = 48;

export const MAX_CHAT_TITLE_LENGTH = 256;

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
  ownerIsGuest: boolean;
  resolveModelLibraryAccess: () => Promise<ModelLibraryAccess>;
  ownerOrganization: {
    id: number;
    externalId: string;
  } | null;
  workspaceExecutionKind: CloudWorkspaceExecutionKind;
  worktree: OwnedChatWorktree | null;
  cloudWorktreeId: number | null;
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
  return session.protocolVersion === 2 ? 2 : 1;
}

function isIdempotencyKeyConflict(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'IDEMPOTENCY_KEY_CONFLICT'
  );
}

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

export async function continueCloudChat(
  userId: number,
  chatExternalId: string,
  expectedSourceSessionId: string,
  fastMode?: boolean,
): Promise<CloudChatSummary> {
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
  const target = {
    workspace: { executionKind: source.workspaceExecutionKind },
    worktree: source.worktree,
  };
  assertCloudExecutionBinding(target);
  if (source.coreAgentSessionId !== expectedSourceSessionId) {
    return toChatSummary(source);
  }
  const continueKey = `cloud-chat-continue:${source.externalId}:${expectedSourceSessionId}`;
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
          { persist: false },
        )
      : undefined;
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
          dispatched: protocolVersion !== 2 || !isIdempotencyKeyConflict(error),
        },
        error,
      );
      throw error;
    }
  };
  const { forked, provisioningToken } = await dispatchUnderClaim(
    execution,
    async (): Promise<Awaited<ReturnType<typeof forkUnder>>> => {
      const protocolVersion = await continuationSourceProtocolVersion(
        source.accountId,
        expectedSourceSessionId,
      );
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
        if (holder === 'pre-fix')
          throw new CloudContinuationReceiptConflictError();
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
  readonly boundCoreSandboxId?: string | null;
}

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

export async function forkCloudChat(
  userId: number,
  chatExternalId: string,
  expectedSourceSessionId: string,
  forkClaimId: string,
  options: {
    readonly agentLineage?: CloudChatAgentLineage;
    readonly onEffect?: () => void;
  } = {},
): Promise<CloudChatSummary> {
  if (!isUuid(forkClaimId)) {
    throw new CloudNotFoundError('chat not found');
  }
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
  const execution: ChatExecutionHolder = { scope: null };
  const title = source.title
    ? `Fork: ${source.title}`.slice(0, MAX_CHAT_TITLE_LENGTH)
    : 'Forked chat';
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
      return {
        winner: await tx.cloudChat.findUnique({ where: { id: row.id } }),
      };
    });
    if (lost === undefined) return { claim: row };
    const { winner } = lost;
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
    assertCloudExecutionTarget(target);
    try {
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

export function deriveChatTitle(prompt: string): string | null {
  const firstLine = prompt.trim().split('\n', 1)[0]?.trim() ?? '';
  if (firstLine.length === 0) return null;
  if (firstLine.length <= DERIVED_TITLE_MAX_LENGTH) return firstLine;
  const clipped = firstLine.slice(0, DERIVED_TITLE_MAX_LENGTH);
  const lastSpace = clipped.lastIndexOf(' ');
  const stem =
    lastSpace > DERIVED_TITLE_MAX_LENGTH / 2
      ? clipped.slice(0, lastSpace)
      : clipped;
  return `${stem.trimEnd()}…`;
}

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

export async function nameChatFromFirstMessage(
  chat: OwnedChat,
  acceptedPrompt?: string,
): Promise<void> {
  if (chat.title != null) return;
  try {
    const generation = chat.titleGeneration ?? 0;
    let prompt = acceptedPrompt;
    if (generation === 0) {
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

type ChatRow = Awaited<ReturnType<typeof prisma.cloudChat.update>>;

type ChatRowWrite = (
  rowId: number,
  data: Prisma.CloudChatUpdateInput,
) => Promise<{ updated: ChatRow; feedRevision: number }>;

const writeChatRow: ChatRowWrite = async (rowId, data) => ({
  updated: await prisma.cloudChat.update({ where: { id: rowId }, data }),
  feedRevision: 0,
});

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
  const row = await getOwnedChatRow(userId, chatExternalId);
  const verifiedOwner = verifiedWorkOwnerForWorkspace(row.ownerOrganization);
  if (modelDefinitionId !== null)
    modelDefinitionId = await resolveCloudGatewaySelection(
      { userId, owner: verifiedOwner, accountId: row.accountId },
      modelDefinitionId,
    );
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
    await assertCoreModelAllowedForUser(
      userId,
      modelDefinitionId,
      owner,
      verifiedOwner,
    );
    throw new CloudInvalidModelError();
  }
  await assertCoreModelAllowedForUser(
    userId,
    modelDefinitionId,
    owner,
    verifiedOwner,
  );

  const { updated, feedRevision } = await write(row.id, {
    modelDefinitionId,
    modelSelectionMode: 'MANUAL',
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

export async function archiveChat(
  userId: number,
  chatExternalId: string,
): Promise<void> {
  await setChatLifecycle(userId, chatExternalId, 'archived');
}

export async function closeChatTab(
  userId: number,
  chatExternalId: string,
): Promise<void> {
  const owned = await getOwnedChatRow(userId, chatExternalId);
  await prisma.$transaction((tx) => closeChatTabLocked(tx, userId, owned));
  await (
    await import('./cloud-managed-delegation')
  ).stopDelegatesOfRetiredChat(userId, chatExternalId, 'chat');
}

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

async function closeChatTabLocked(
  tx: Prisma.TransactionClient,
  userId: number,
  owned: { readonly id: number; readonly workspaceId: number },
  workspaceExternalId?: string,
): Promise<void> {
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

export async function archiveWorkspace(
  userId: number,
  workspaceExternalId: string,
  options: { readonly system?: true } = {},
): Promise<void> {
  await setWorkspaceLifecycle(userId, workspaceExternalId, 'archived', options);
}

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

function storableRefOwner(owner: SelectionRefOwner | undefined): {
  owner?: Prisma.InputJsonObject;
} {
  return owner
    ? { owner: { type: owner.type, organizationId: owner.organizationId } }
    : {};
}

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

const HOST_PORTS_SYNC_MAX_ATTEMPTS = 3;

interface HostPortsSyncResult {
  readonly converged: boolean;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly hostPortsSyncGeneration: number;
}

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

const WORKTREE_SANDBOX_CORE_CONCURRENCY = 4;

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

interface HostPortsObservation {
  readonly hostPortsSyncGeneration: number;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
}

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

export interface WorktreeHostPortsIntent {
  readonly frozenPorts: readonly number[] | null;
  readonly markerGeneration: number | null;
}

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

type WorktreePortsOutcome =
  | { readonly kind: 'converged'; readonly observed: HostPortsObservation }
  | { readonly kind: 'moving' }
  | { readonly kind: 'failed' };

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

async function convergeWorktreeHostPorts(input: {
  readonly userId: number;
  readonly workspaceId: number;
  readonly coreContextAccountId: string;
  readonly declaredPorts: readonly number[] | null;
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
    await markHostPortsDrift(workspaceId);
    return [
      'Host settings were saved, but another change landed at the same time and a worktree sandbox may not match yet. Save again to reconcile it.',
    ];
  }
  if (saved.hostPortsSyncPending) {
    const observations = outcomes.flatMap((outcome) =>
      outcome.kind === 'converged' ? [outcome.observed] : [],
    );
    if (observations.length === 0) {
      await clearHostPortsDrift(workspaceId, saved);
    } else if (sameHostPortsObservation(observations)) {
      await clearHostPortsDrift(workspaceId, observations[0]);
    }
  }
  return undefined;
}

export const CLOUD_SELECTIONS_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 30_000,
} as const;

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
  readonly next: (
    current: RemoteControlChatTabPluginSelections | null,
  ) => RemoteControlChatTabPluginSelections | null;
  readonly data?: Prisma.CloudWorkspaceUncheckedUpdateInput;
  readonly expectedRevision?: number;
  readonly combineBarrier?: true;
}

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

async function updateWorkspaceWithPluginDefaults(
  workspaceId: number,
  next: RemoteControlChatTabPluginSelections | null,
  data: Prisma.CloudWorkspaceUncheckedUpdateInput,
  expectedRevision: number | undefined,
): Promise<Prisma.CloudWorkspaceGetPayload<{ include: { account: true } }>> {
  return prisma.$transaction(async (tx) => {
    return writeWorkspacePluginDefaults(tx, workspaceId, {
      next: () => next,
      data,
      expectedRevision,
      combineBarrier: true,
    });
  }, CLOUD_SELECTIONS_TRANSACTION_OPTIONS);
}

export async function pruneWorkspaceDefaultPluginSelections(
  userId: number,
  workspaceExternalId: string,
  expectedRevision: number | null,
  drop: RemoteControlChatTabPluginSelections,
): Promise<{
  readonly defaults: RemoteControlChatTabPluginSelections | null;
  readonly revision: number;
} | null> {
  const workspace = await getOwnedWorkspaceRow(userId, workspaceExternalId);
  try {
    const updated = await prisma.$transaction(async (tx) => {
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

export async function addWorkspaceMcpAccount(
  tx: Prisma.TransactionClient,
  userId: number,
  workspaceExternalId: string,
  input: {
    readonly ref: { readonly serverId: string; readonly configId: string };
    readonly replaceConfigIds: readonly string[];
    readonly onlyIfNoneSelected: boolean;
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
  if (connection === null || connection.ownerType !== 'USER')
    throw new CloudMcpAccountRefError();
  if (!connection.enabled || connection.status !== 'CONNECTED')
    throw new CloudMcpAccountUnusableError();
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
  if (!parsePluginSelectionsInput(toStorablePluginSelections(next)).ok)
    throw new CloudWorkspaceDefaultsLimitError();
  await writeWorkspacePluginDefaults(tx, workspace.id, {
    combineBarrier: true,
    next: () => next,
  });
  return { written: true };
}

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

const KEPT_CHATS_MAX = 1000;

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
    if (!(await writeGuardedChatOverrides(tx, chat, { equals: read }, kept)))
      throw new CloudWorkspaceDefaultsConflictError(
        WORKSPACE_DEFAULTS_CONFLICT_CODES.chatsBusy,
      );
  }
}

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
  const frozen = COMBINE_COMPATIBILITY_SETTINGS.some(
    (key) => patch[key] !== undefined,
  );
  const requestedDefaultModel = patch.defaultModelDefinitionId;
  if (requestedDefaultModel != null) {
    const verifiedOwner = verifiedWorkOwnerForWorkspace(
      workspace.ownerOrganization,
    );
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
  const settings = toWorkspaceSettings(
    updated,
    workspace.repositories,
    workspace.account.id,
  );
  const hostTouched =
    patch.hostModeEnabled !== undefined || patch.hostPorts !== undefined;
  const hostSyncRequested =
    hostTouched ||
    updated.hostPortsSyncPending ||
    !hostPortsEqual(effectiveHostPorts(workspace), declaredPorts);
  if (updated.executionKind === 'REPOSITORY') {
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
    if (
      declaredPorts === null &&
      error instanceof CoreApiError &&
      error.status === 404
    ) {
      return { settings };
    }
    await markHostPortsDrift(workspace.id);
    return {
      settings,
      warnings: [
        'Host settings were saved, but the workspace sandbox could not be updated. Save again to retry.',
      ],
    };
  }
}

export async function getWorkspaceSandboxRoutes(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceSandboxRoutes> {
  const workspace = await getOwnedWorkspace(userId, workspaceExternalId);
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

export async function getWorkspaceCapabilityDefaults(
  userId: number,
  workspaceExternalId: string,
  requestContext?: Request,
  options: {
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

  const moving = [...movable];
  const [moved] = moving.splice(fromIndex, 1);
  if (!moved) {
    throw new CloudNotFoundError('workspace not found');
  }
  moving.splice(toIndex, 0, moved);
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

const MAX_CHAT_SESSION_REBINDS = 16;

const MAX_CHAT_SESSION_LINK_ROWS = 512;

interface ChatSessionSegment {
  readonly sessionId: string;
  readonly reboundAtMs?: number;
}

interface ChatSessionChain {
  readonly segments: readonly ChatSessionSegment[];
  readonly lineage: readonly string[];
  readonly currentLink: 'CORE_FORK' | 'RECOVERY_REBIND' | null;
  readonly truncated: boolean;
}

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
  const visited = new Set([current.sessionId]);
  let currentLink: ChatSessionChain['currentLink'] = null;
  let truncated = false;
  let rebinds = 0;
  let cursor = current.sessionId;
  for (;;) {
    const link = bySuccessor.get(cursor);
    if (link === undefined) {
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

interface ChatTranscriptSegment {
  readonly segment: ChatSessionSegment;
  readonly messages: readonly CoreMessage[];
}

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

export async function chatTranscriptSessionIds(
  chat: OwnedChat,
): Promise<readonly string[]> {
  return (await chatTranscriptChain(chat)).sessionIds;
}

export async function chatLineageSessionIds(
  chat: OwnedChat,
): Promise<readonly string[]> {
  return (unlinkedChatSessionChain(chat) ?? (await chatSessionChain(chat)))
    .lineage;
}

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

export interface ChatTranscriptChain {
  readonly sessionIds: readonly string[];
  readonly truncated: boolean;
}

function transcriptChainOf(chain: ChatSessionChain): ChatTranscriptChain {
  return {
    sessionIds: chain.segments.map((segment) => segment.sessionId),
    truncated: chain.truncated,
  };
}

export function knownChatTranscriptChain(
  chat: OwnedChat,
): ChatTranscriptChain | undefined {
  const unlinked = unlinkedChatSessionChain(chat);
  return unlinked === undefined ? undefined : transcriptChainOf(unlinked);
}

export async function chatTranscriptChain(
  chat: OwnedChat,
): Promise<ChatTranscriptChain> {
  return transcriptChainOf(
    unlinkedChatSessionChain(chat) ?? (await chatSessionChain(chat)),
  );
}

export async function listChatMessages(
  chat: OwnedChat,
  options?: { limit: number; direction: 'backward' },
): Promise<readonly CoreMessage[]> {
  return (await listChatMessageSegments(chat, options)).flat();
}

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

export async function listChatMessageSegments(
  chat: OwnedChat,
  options?: { limit: number; direction: 'backward' },
): Promise<readonly (readonly CoreMessage[])[]> {
  const chain = await chatSessionChain(chat);
  return (await readChatTranscript(chat, chain, options)).segments.map(
    (segment) => segment.messages,
  );
}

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
  return (await getCoreFacade().listAccountModelDefinitions(accountId)).some(
    (definition) =>
      definition.id === modelDefinitionId &&
      definition.gatewayId?.startsWith('byog/') === true,
  );
}

interface GuestPinnableChat {
  readonly chatId: string;
  readonly userId: number;
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly ownerOrganization?: { id: number; externalId: string } | null;
  readonly workspaceOwnerOrganization?: {
    id: number;
    externalId: string;
  } | null;
  readonly modelDefinitionId?: string | null;
}

async function pinGuestChatModelDefinitionId(
  chat: GuestPinnableChat,
  options?: { readonly persist?: boolean },
): Promise<string> {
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
    logger.warn('failed to persist guest chat model reset', {
      error,
      chatId: chat.chatId,
    });
  }
  return guestModelDefinitionId;
}

export async function resolveEffectiveChatModelDefinitionId(
  chat: OwnedChat,
  requested: string | undefined,
): Promise<string | undefined> {
  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  const requestedModelDefinitionId = await resolveCloudGatewaySelection(
    { userId: chat.userId, owner: workOwner, accountId: chat.accountId },
    requested,
  );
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

  let definitions: readonly CoreModelDefinition[];
  try {
    definitions = await loadCoreModelDefinitionSnapshot();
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
  readonly activeTurnId?: string;
  readonly activeUserMessageId?: string;
  readonly executionHarness?: AiGatewayHarness;
  readonly toolActivity: readonly CloudChatToolActivity[];
  readonly taskMessages?: readonly CoreMessage[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly harnessWarnings?: readonly CloudChatHarnessWarning[];
  readonly compactions?: readonly CloudChatCompaction[];
  readonly activeStream?: { readonly after?: string };
  readonly livenessUnknown?: true;
  readonly terminalSession?: {
    readonly status: string;
    readonly sourceAgentSessionId: string;
  };
}

export interface CloudChatHarnessWarning extends CloudHarnessWarning {
  readonly eventId: string;
  readonly occurredAtMs?: number;
}

export interface CloudChatCompaction {
  readonly eventId: string;
  readonly occurredAtMs?: number;
  readonly trigger?: string;
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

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
  readonly taskMessages?: readonly CoreMessage[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly harnessWarnings: readonly CloudChatHarnessWarning[];
  readonly compactions: readonly CloudChatCompaction[];
  readonly eventLogComplete: boolean;
}

const CHAT_TOOL_ACTIVITY_PAGE_SIZE = 500;

const CHAT_TOOL_ACTIVITY_MAX_PAGES = 40;
const CHAT_ACTIVITY_PAGE_ATTEMPTS = 2;

const WARNING_HISTORY_UNAVAILABLE: CloudChatHarnessWarning = {
  eventId: 'canopy:harness-warning-history-unavailable',
  warningCode: 'HARNESS_WARNING_HISTORY_UNAVAILABLE',
  warningMessage: CLOUD_HISTORY_UNAVAILABLE_NOTICE,
};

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
      } catch {}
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

export async function listChatToolActivity(
  chat: OwnedChat,
  sessionIds: readonly string[] = [chat.coreAgentSessionId],
): Promise<readonly CloudChatToolActivity[]> {
  return (await readChatToolActivity(chat, sessionIds)).toolActivity;
}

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

export interface ChatToolActivityRead {
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly toolActivity: readonly CloudChatToolActivity[];
  readonly incompleteSessionIds: readonly string[];
  readonly keptSettingsWarnings?: readonly CloudHarnessWarning[];
  readonly latestCompaction?: {
    readonly tokensBefore?: number;
    readonly tokensAfter: number;
  };
}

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

const IDLE_CHAT_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'WAITING_FOR_USER',
]);

const UNSTARTED_CONTINUATION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'CONTINUE_REQUESTED',
]);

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

export type ChatSessionLink = ChatSessionChain['currentLink'];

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
  } catch {}
  return { ...identity, livenessUnknown: true };
}

export async function answeredModelHarness(
  accountId: string,
  modelDefinitionId: string,
): Promise<AiGatewayHarness | undefined> {
  const definition =
    (await loadCoreModelDefinitionSnapshot()).find(
      (candidate) => candidate.id === modelDefinitionId,
    ) ??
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
    return { messages, ...activityFields, ...state };
  }
}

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
  const sessionRead = getCoreFacade()
    .getAgentSession(chat.accountId, chat.coreAgentSessionId)
    .catch(() => null);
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
        (worktree.firstMessage === null ||
          (firstMessage?.status === 'withdrawn' && firstMessage.attempts === 0))
      ) {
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
    if (error instanceof CoreApiError && error.status === 404)
      return { outcome: 'already_terminal', turnId };
    throw error;
  }
}

const DEFAULT_STRAGGLER_AGE_MS = 15 * 60 * 1000;

const BLANK_SESSION_SAFETY_AGE_MS = 24 * 60 * 60 * 1000;

const STRAGGLER_BATCH_SIZE = 200;

const DEAD_CORE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'EXPIRED',
  'TERMINATED',
]);

type CoreSessionLiveness = 'alive' | 'gone' | 'unknown';

interface ProvisioningStraggler {
  readonly id: number;
  readonly externalId: string;
  readonly coreAgentSessionId: string;
  readonly coreContextAccountId: string;
  readonly createdAt: Date;
}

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
    coreIdempotencyKey: row.externalId,
  });
  return 'gone';
}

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

export async function reconcileProvisioningStragglers(options: {
  olderThanMs?: number;
}): Promise<{
  retired: number;
  settled: number;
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
