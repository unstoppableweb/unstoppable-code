import { AsyncLocalStorage } from 'node:async_hooks';
import { agentSettingsNoticeText } from '@canopy/core-runtime/node/agent/agent-settings';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  type CoreChatVisualStageResult,
} from '@canopy/protocol/canopy-core';
import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import { markerRevisionOf } from '@canopy/core-runtime/node/chat/state/services/chat-markers';
import { projectChatFork } from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  CHAT_CHANGE_NOT_SAVED_REASON,
  CHAT_CONTINUATION_STALE_REASON,
  CHAT_COMMAND_KEY_REUSED_REASON,
  CHAT_REPOSITORY_REJECTION_REASONS,
  CHAT_SET_MODEL_REJECTION_REASONS,
  ChatSetModelRejectedError,
  assertChatSetModelGuards,
  hasChatPersistentEffort,
  isTerminalBackedChatInterfaceMode,
  projectChatContinuation,
  pickChatProviderWithoutModel,
  reduceChatSetModelTab,
  type ChatSetModelNoticeInput,
  type ModelHarness,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { sessionRestartInfoMessage } from '@canopy/core-runtime/node/chat/state/services/session-restart-info-message';
import { ChatStateRevisionConflictError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import {
  withChatArchiveEffects,
  type ChatArchiveCommandAdapter,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { REMOTE_PLAN_APPROVAL_REFUSAL } from '@canopy/core-runtime/node/chat/host/remote/settings-rules';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isValidId, validateId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  normalizeAgentModelConfig,
  type AgentModelConfig,
} from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import { isApprovalMode } from '@canopy/protocol/approval-policy';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatArchiveParamsSchema,
  CoreChatDeleteParamsSchema,
  daemonChatCreateCredits,
  daemonChatReplacement,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  canonicalizeAgentModelConfig,
  codexSpeedFastMode,
  isCodexSpeed,
  withCodexSpeed,
} from '@canopy/protocol/codex-speed';
import { stableStringify } from '@canopy/protocol/plans';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import {
  isChatThinkingLevel,
  isThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  archiveActionIds,
  archiveRevokesSecrets,
  closedChatTargets,
  closeOwnerUpdateRequired,
  commitRestoreArchive,
  createDaemonChatArchiveEffects,
  DAEMON_CHAT_ARCHIVE_REASONS,
  prepareChatClose,
  REASON_CLOSE_BACKGROUND_WORK,
  type ArchiveCommitContext,
  type DaemonChatArchivePorts,
} from './chat-host-archive';
import { endDaemonChatCodexBackgroundWork } from './chat-codex-background-work';
import {
  continuationPluginsUnnamed,
  CoworkAddressUnavailableError,
  readHarnessSwitch,
  unservedForkFields,
  type HarnessSwitch,
} from './chat-host-fork';
import {
  botCreateRefusal,
  botEntryRefusal,
  botFileTabRefusal,
  continuationBusyReason,
  newChatInheritsPluginDefaults,
  primaryHandoffRefusal,
  primaryTabCheck,
  readOnlyArchiveReason,
  retiredScopeReason,
  scopeChatAddress,
  scopeDiscardsUsedChats,
  surfaceServesLifecycle,
  withTerminalSyncWarning,
} from './chat-host-lifecycle-scopes';
import {
  assertBotModeRowCaller,
  isLocalChatRowCaller,
  botModeRowMutations,
} from './chat-host-bot-mode-row';
import {
  assertLostBotTriggerCaller,
  lostBotTriggerMutations,
} from './chat-host-lost-bot-trigger';
import {
  decideRemoteSettings,
  remotePlanLinkOf,
  remotePlanStartOf,
  PersistentEffortWaitsError,
  withoutRemoteCaller,
  type DaemonChatPlanInstructionPort,
  type RemotePlanLink,
} from './chat-host-lifecycle-remote';
import {
  approvesPlanRequest,
  autoArchiveOwnerMutations,
  changesPersistentBasis,
  daemonChatTrackedPlans,
  settingsAnswerStale,
  withSavedPlanRevision,
  type ApprovedPlan,
} from './chat-host-lifecycle-settings';
import {
  appendInstructionMutations,
  DAEMON_CHAT_PATCH_GUARD_REASONS,
  initialTitleMutations,
  pluginSessionChanged,
  REASON_INITIAL_TITLE_CLOSED,
  REASON_PLUGIN_SESSION_CHANGED,
  invalidPatchReason,
  mainOwnedPatchReason,
  patchMutation,
  rejectPlanDeliveryMutations,
  unservedPatchFields,
  type PatchTabSettingsAction,
} from './chat-host-lifecycle-updates';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  daemonToArchivedChatSummary,
  guardDaemonChatBotStorage,
} from './chat-host-ports';
import {
  type DaemonChatCommandFingerprints,
  wrapChatModuleWithSharedCommandFingerprints,
} from './chat-host-queue';
import type { DaemonChatPlanApprovals } from './chat-plan-approvals';
import {
  closedPlanReviewOf,
  implementationBlocked,
  REASON_PLAN_TARGET_BUSY,
  REASON_SAVED_PLAN_CHANGED,
  reopenedPlanReview,
  type ClosedPlanReview,
} from './chat-plan-review';
import {
  DaemonRepositoryPortRefusalError,
  getProviderForModel,
} from './chat-repository-port';
import { daemonModelPin } from './preference-model-facts';
import {
  resolveConfinedChatFile,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  daemonChatExecutionUncomposed,
  type DaemonChatLiveSessions,
} from './chat-host-sessions';
import type { DaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import {
  commitPairedCreate,
  pairedContinuationCheck,
  pairedFileTabCheck,
  pairedRestoreCheck,
  summarizedTextIsCurrent,
  type DaemonPairedCreateHooks,
} from './chat-host-paired-create';
import {
  assertPairedSettingsCaller,
  pairedMarkChatId,
  DAEMON_CHAT_PAIRED_SETTINGS_REASONS,
  PairedSettingsRefusal,
  pairedPublishCheck,
  pairedSettingsGuardIdOf,
  pairedSettingsPublishCheck,
  type DaemonPairedSettingsCheck,
} from './chat-host-paired-settings';
import {
  assertWorkflowScopeOpen,
  runWorkflowScopeHostWork,
  sealedStorageRefusal,
  workflowScopeKind,
} from './chat-host-workflow-scopes';
import {
  CORE_CHAT_DAEMON_SEED_FIELDS,
  CoreChatSourceBannerSeedSchema,
  isCoreChatDaemonSeedTranscript,
} from '@canopy/protocol/canopy-core';

export const DAEMON_CHAT_LIFECYCLE_OPERATIONS = [
  'core.chat.create',
  'core.chat.fork',
  'core.chat.update',
  'core.chat.visual.stage',
] as const;

export const DAEMON_CHAT_LIFECYCLE_MODULE = 'core.daemon.chat-lifecycle';

export const DAEMON_CHAT_LIFECYCLE_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.chat.write'];

export const DAEMON_CHAT_BACKGROUND_CREATE_CLIENT =
  'electron-main:agent-chat-creation';

export const DAEMON_CHAT_UPDATE_SERVED_ACTIONS = [
  'chat.activate_tab',
  'chat.commit_initial_title',
  'chat.dismiss_attention',
  'chat.mark_all_archives_read',
  'chat.mark_archive_read',
  'chat.mark_read',
  'chat.mark_unread',
  'chat.patch_tab_settings',
  'chat.record_withheld_settings',
  'chat.record_bot_mode_change',
  'chat.record_lost_bot_trigger',
  'chat.reject_plan_implementation_delivery',
  'chat.reopen_plan_review',
  'chat.reorder_tabs',
  'chat.set_approval_mode',
  'chat.set_model',
] as const;

export const DAEMON_CHAT_UNSERVED_ACTION_REQUIRES: Readonly<
  Record<string, string>
> = {};

const LIVE_SETTINGS_FIELDS: ReadonlySet<string> = new Set([
  'codexFastModeEnabled',
  'deferredToolsAllowed',
  'disabledGlobalPluginSelections',
  'interfaceMode',
  'modelConfig',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'thinkingLevel',
]);

function approvalRank(mode: string): number {
  return ['ask', 'auto', 'full-access'].indexOf(mode);
}

export const DAEMON_CHAT_CREATE_SERVED_ACTIONS = [
  'chat.create_file_tab',
  'chat.create_tab',
] as const;

export const DAEMON_CHAT_INHERITED_PLUGIN_DEFAULTS_VERSION = 1;

const CHAT_WRITE_NAMESPACES = [
  'chat_storage_v2',
  'chat_storage_manifests',
] as const;

const REASON_CHAT_CHANGED = 'The chat changed since this command read it.';
const REASON_NOT_SAVED = CHAT_CHANGE_NOT_SAVED_REASON;
const REASON_KEY_REUSED = CHAT_COMMAND_KEY_REUSED_REASON;
const REASON_SCOPE_HAS_CHAT = 'The scope already has a chat';
const REASON_TOMBSTONED = 'The tab id is tombstoned';
const REASON_FORK_TOMBSTONED = 'The fork target id is tombstoned';
export const REASON_FORK_HISTORY =
  "This chat's earlier messages can't be carried into the new chat right now, so it wasn't created. Try again.";
const REASON_CONTINUATION_TARGET_TAKEN =
  'The continued chat id belongs to another chat';
const REASON_FORK_SESSION =
  'The session to fork is not the source chat’s session.';
const REASON_REPOSITORY_UNKNOWN = CHAT_REPOSITORY_REJECTION_REASONS.unknown;
const REASON_REPOSITORY_LOCKED = CHAT_REPOSITORY_REJECTION_REASONS.locked;
const repositoryOf = (id: string | null | undefined): string | undefined =>
  !id || id === WORKSPACE_ROOT_REPO_ID ? undefined : id;
const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  ...DAEMON_CHAT_ARCHIVE_REASONS,
  ...DAEMON_CHAT_PATCH_GUARD_REASONS,
  REASON_PLUGIN_SESSION_CHANGED,
  ...Object.values(CHAT_SET_MODEL_REJECTION_REASONS),
  ...DAEMON_CHAT_PAIRED_SETTINGS_REASONS,
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_KEY_REUSED,
  REASON_SCOPE_HAS_CHAT,
  REASON_TOMBSTONED,
  REASON_FORK_TOMBSTONED,
  REASON_FORK_SESSION,
  REASON_REPOSITORY_UNKNOWN,
  REASON_REPOSITORY_LOCKED,
]);

function portableReason(
  outcome: string,
  reason: string | undefined,
): string | undefined {
  if (reason !== undefined && PORTABLE_REASONS.has(reason)) return reason;
  if (outcome === 'conflict') return REASON_CHAT_CHANGED;
  if (outcome === 'rejected') return REASON_NOT_SAVED;
  return undefined;
}

const MAX_BOUND_COMMAND_KEYS = 4_096;
const MAX_CLOSED_REVIEWS = 512;

const MAX_TEXT_LENGTH = 512 * 1024;

type CreateParams = CanopyInstructionParams<'core.chat.create'>;
type UpdateParams = CanopyInstructionParams<'core.chat.update'>;
type LifecycleResult = CanopyInstructionResult<'core.chat.update'>;
type CreateResult = CanopyInstructionResult<'core.chat.create'>;
type CreateTabAction = Extract<
  CreateParams['action'],
  { type: 'chat.create_tab' }
>;
type CreateFileTabAction = Extract<
  CreateParams['action'],
  { type: 'chat.create_file_tab' }
>;
type SetModelAction = Extract<
  UpdateParams['action'],
  { type: 'chat.set_model' }
>;
type UpdateAction = UpdateParams['action'];
type ForkParams = CanopyInstructionParams<'core.chat.fork'>;
type ForkResult = CanopyInstructionResult<'core.chat.fork'>;
type ArchiveParams = CanopyInstructionParams<'core.chat.archive'>;
type DeleteParams = CanopyInstructionParams<'core.chat.delete'>;
type ArchiveOrDeleteResult = CanopyInstructionResult<'core.chat.archive'>;
type ArchiveStateSnapshot = Awaited<
  ReturnType<
    NonNullable<
      ReturnType<Parameters<typeof withChatArchiveEffects>[1]>
    >['getState']
  >
>;
type LifecycleParams =
  | CreateParams
  | UpdateParams
  | ArchiveParams
  | DeleteParams
  | ForkParams;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type TabMetadataPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];
type TransactOptions = Parameters<ChatStateV2Repository['transactWith']>[2];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonChatLifecycleModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly archive?: DaemonChatArchivePorts;
  readonly onError?: (error: unknown, context: string) => void;
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  readonly liveSessions?: DaemonChatLiveSessions;
  readonly modelChangeHooks?: DaemonChatModelChangeHooks;
  readonly pairedCreateHooks?: DaemonPairedCreateHooks;
  readonly pairedSettingsCheck?: DaemonPairedSettingsCheck;
  readonly pairedSettingsDeadlineMs?: number;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly planInstruction?: DaemonChatPlanInstructionPort;
  readonly planApprovals?: Pick<DaemonChatPlanApprovals, 'startable'>;
  readonly chatScopeKind?: (
    projectId: string,
    worktreeId: string,
  ) => 'cowork' | 'code_review' | null;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

function unavailable(
  reason: string,
  message: string,
  details: Record<string, string | string[]> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function unservedCreateFields(params: CreateParams): string[] {
  const { action } = params;
  return [
    ...(params.revision === undefined ? [] : ['revision']),
    ...(action.type === 'chat.create_tab'
      ? [
          ...(['sidebarItemGroupId', 'cloudWorktreeId'] as const)
            .filter((field) => action[field] !== undefined)
            .map((field) => `action.${field}`),
          ...(daemonChatCreateCredits(action) === false ||
          (action.pairedCreateGuardId !== undefined &&
            action.aiCreditsRouting !== undefined)
            ? ['action.aiCreditsRouting']
            : []),
          ...(action.modelConfig?.thinkingLevel === null
            ? ['action.modelConfig.thinkingLevel']
            : []),
          ...unservedSeedFields(action),
        ]
      : []),
  ];
}

const SECRET_FIELD = /secret/i;

function unservedSeedFields(action: CreateTabAction): string[] {
  const seed = action.seedTab;
  if (seed === undefined) return [];
  if (typeof seed !== 'object' || seed === null || Array.isArray(seed))
    return ['action.seedTab'];
  const secrets = Object.keys(seed).filter((key) => SECRET_FIELD.test(key));
  if (secrets.length > 0)
    throw unavailable(
      'secret_seed',
      'The daemon does not create chats that carry secrets.',
      { unsupported: secrets.map((key) => `action.seedTab.${key}`) },
    );
  return Object.entries(seed)
    .filter(
      ([key, value]) =>
        !(CORE_CHAT_DAEMON_SEED_FIELDS as readonly string[]).includes(key) ||
        (key === 'messages' && !isCoreChatDaemonSeedTranscript(value)) ||
        (key === 'title' && typeof value !== 'string') ||
        (key === 'id' && value !== action.tabId),
    )
    .map(([key]) => `action.seedTab.${key}`);
}

function unservedActionDetails(action: string): Record<string, string> {
  const requires = DAEMON_CHAT_UNSERVED_ACTION_REQUIRES[action];
  return { action, ...(requires !== undefined && { requires }) };
}

function readId(value: string, label: string): string {
  try {
    validateId(value, label);
  } catch {
    throw invalid(`Invalid ${label}.`);
  }
  return value;
}

function readBounded(value: string | undefined, label: string): void {
  if (value !== undefined && value.length > MAX_TEXT_LENGTH)
    throw invalid(`${label} must be a bounded string.`);
}

export function assertScopeServed(scope: ScopeKey): void {
  const project = scope.projectId.toLowerCase();
  const worktree = scope.worktreeId.toLowerCase();
  if (
    project === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not managed here.',
      retry: { kind: 'never' },
    });
}

function surfaceStagesVisuals(projectId: string): boolean {
  const folded = projectId.toLowerCase();
  return (
    !isBotProjectId(projectId) &&
    !isBotProjectId(folded) &&
    folded !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    folded !== CODE_REVIEW_CHAT_PROJECT_ID &&
    folded !== PIPELINE_EDITOR_PROJECT_ID &&
    !isSharedContainerViewerScope(projectId)
  );
}

function isSharedContainerViewerScope(projectId: string): boolean {
  return projectId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID;
}

function withoutReplacement<Action extends { readonly type: string }>(
  action: Action,
): Action {
  return {
    ...action,
    replacementTab: undefined,
    replacementTabId: undefined,
  };
}

function isEditableTab(tab: PersistedTab | undefined): boolean {
  return tab !== undefined && tab.kind !== 'file' && tab.readOnly !== true;
}

function tabProvider(
  tab: PersistedTab | undefined,
): PersistedTab['providerType'] | undefined {
  if (!tab || tab.kind === 'file') return undefined;
  return (
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined)
  );
}

function withStoredModelSettings(
  sent: AgentModelConfig,
  tab: PersistedTab,
  providerType: AgentProviderType,
  harness: ModelHarness | undefined,
): AgentModelConfig {
  if ((harness ?? providerType) !== 'codex') return sent;
  if (tabProvider(tab) !== providerType)
    return isCodexSpeed(tab.retainedCodexSpeed)
      ? withCodexSpeed(sent, tab.retainedCodexSpeed)
      : sent;
  const contextWindow = tab.modelConfig?.contextWindow;
  return contextWindow === undefined ? sent : { ...sent, contextWindow };
}

function expectedRevisionOf(
  params: LifecycleParams,
): { expectedRevision: number } | Record<string, never> {
  const action = params.action;
  if (
    action.type !== 'chat.reorder_tabs' &&
    action.type !== 'chat.archive_tab' &&
    action.type !== 'chat.restore_archive' &&
    action.type !== 'chat.close_tab' &&
    action.type !== 'chat.close_tabs'
  )
    return {};
  const expected = params.expectedTabRevision ?? params.expectedRevision;
  return expected === undefined ? {} : { expectedRevision: expected };
}

function assertAcknowledgementSawMarker(
  tab: PersistedTab,
  seen: { readonly marker?: number; readonly transcript?: number },
): void {
  const marker = markerRevisionOf(tab);
  if (seen.marker !== undefined && seen.marker !== marker)
    throw new ChatStateRevisionConflictError(seen.marker, marker);
  const transcript = tab.transcript?.transcriptRevision ?? 0;
  if (seen.transcript !== undefined && seen.transcript !== transcript)
    throw new ChatStateRevisionConflictError(seen.transcript, transcript);
}

export const DAEMON_CHAT_NEW_ID_MAX_BYTES = 128;

function assertNewChatIdWithinCap(field: string, value: string): void {
  const length = Buffer.byteLength(value, 'utf8');
  if (length > DAEMON_CHAT_NEW_ID_MAX_BYTES)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `A new chat's ID can be at most ${String(DAEMON_CHAT_NEW_ID_MAX_BYTES)} bytes.`,
      details: {
        reason: 'id-too-long',
        field,
        max: DAEMON_CHAT_NEW_ID_MAX_BYTES,
        length,
      },
      retry: { kind: 'never' },
    });
}

function readSetModelThinkingLevel(
  value: string,
): NonNullable<PersistedTab['thinkingLevel']> {
  if (!isChatThinkingLevel(value))
    throw invalid('action.settings.thinkingLevel is unsupported.');
  return value;
}

function validateCreate(action: CreateTabAction, replacement = false): void {
  assertNewChatIdWithinCap('tabId', action.tabId);
  readId(action.tabId, 'action.tabId');
  if (action.selectedRepoId !== undefined)
    readId(action.selectedRepoId, 'action.selectedRepoId');
  readBounded(action.title, 'action.title');
  readBounded(action.model, 'action.model');
  readBounded(action.defaultStampModel, 'action.defaultStampModel');
  const config = action.modelConfig;
  if (config) {
    const validThinking = replacement ? isChatThinkingLevel : isThinkingLevel;
    if (
      config.thinkingLevel !== undefined &&
      config.thinkingLevel !== null &&
      !validThinking(config.thinkingLevel)
    )
      throw invalid('action.modelConfig.thinkingLevel is unsupported.');
    if (
      config.speed !== undefined &&
      typeof config.fastMode === 'boolean' &&
      config.fastMode !== codexSpeedFastMode(config.speed)
    )
      throw invalid(
        'action.modelConfig.fastMode contradicts action.modelConfig.speed.',
      );
  }
  if (action.approvalMode !== undefined && !isApprovalMode(action.approvalMode))
    throw invalid('action.approvalMode is unsupported.');
}

function createdTab(
  projectId: string,
  action: CreateTabAction,
  createdAt: string,
  replacement = false,
): PersistedTab {
  const normalized = replacement
    ? normalizeAgentModelConfig(action.modelConfig, 'chat')
    : normalizeAgentModelConfig(action.modelConfig);
  const modelConfig = normalized
    ? canonicalizeAgentModelConfig(normalized)
    : undefined;
  const seedTitle = (action.seedTab as { title?: unknown } | undefined)?.title;
  const seed: unknown = action.seedTab;
  const banner = CoreChatSourceBannerSeedSchema.safeParse(
    typeof seed === 'object' && seed !== null && 'messages' in seed
      ? seed.messages
      : undefined,
  );
  const tab: PersistedTab = {
    id: action.tabId,
    title:
      action.title?.trim() ||
      (typeof seedTitle === 'string' && seedTitle.trim()) ||
      'New chat',
    createdAt,
    messages: banner.success ? [...banner.data] : [],
    ...(action.providerType && { providerType: action.providerType }),
    ...(action.model && { model: action.model }),
    ...(action.defaultStampModel && {
      defaultStampModel: action.defaultStampModel,
    }),
    ...(modelConfig && { modelConfig }),
    ...(action.planMode && { planMode: true }),
    ...(action.proposalMode &&
      action.proposalMode !== 'optional' && {
        proposalMode: action.proposalMode,
      }),
    ...(typeof action.deferredToolsAllowed === 'boolean' && {
      deferredToolsAllowed: action.deferredToolsAllowed,
    }),
    ...(action.executionHarness && {
      executionHarness: action.executionHarness,
    }),
    ...(action.interfaceMode && { interfaceMode: action.interfaceMode }),
    ...(action.selectedRepoId && { selectedRepoId: action.selectedRepoId }),
    ...(action.approvalMode &&
      isApprovalMode(action.approvalMode) && {
        approvalMode: action.approvalMode,
      }),
    ...(action.pluginSelections !== undefined && {
      pluginSelections: desktopSharedPluginSelectionsNormalizer(
        action.pluginSelections,
      ),
    }),
    ...(newChatInheritsPluginDefaults(projectId) && {
      inheritedPluginDefaultsVersion:
        DAEMON_CHAT_INHERITED_PLUGIN_DEFAULTS_VERSION,
    }),
    ...(typeof action.subscriptionBillingOverride === 'boolean' && {
      subscriptionBillingOverride: action.subscriptionBillingOverride,
    }),
  };
  return tab;
}

function settingsNoticeMutations(
  current: ChatState,
  action: Extract<UpdateAction, { type: 'chat.record_withheld_settings' }>,
  timestamp: number,
): ChatMutation[] | 'not_found' {
  const tab = current.tabsFile.tabs.find(({ id }) => id === action.tabId);
  if (!tab || tab.kind === 'file' || tab.readOnly) return 'not_found';
  const text = agentSettingsNoticeText(action);
  const id = `agent-settings:${createHash('sha256')
    .update(JSON.stringify([tab.id, text]))
    .digest('hex')}`;
  if (tab.messages.some((message) => message.id === id)) return [];
  return [
    {
      type: 'message.upserted',
      chatId: tab.id,
      message: {
        id,
        role: 'system',
        timestamp,
        blocks: [{ type: 'text', text, verbatim: true }],
      },
    },
  ];
}

function validateUpdate(action: UpdateAction): void {
  switch (action.type) {
    case 'chat.activate_tab':
      readId(action.tabId, 'action.tabId');
      return;
    case 'chat.commit_initial_title':
      readId(action.tabId, 'action.tabId');
      readBounded(action.description, 'action.description');
      return;
    case 'chat.record_withheld_settings':
    case 'chat.record_bot_mode_change':
      readId(action.tabId, 'action.tabId');
      return;
    case 'chat.record_lost_bot_trigger':
      readId(action.tabId, 'action.tabId');
      return;
    case 'chat.reorder_tabs':
      action.tabIds.forEach((tabId, index) =>
        readId(tabId, `action.tabIds[${String(index)}]`),
      );
      return;
    case 'chat.mark_read':
    case 'chat.mark_unread':
    case 'chat.dismiss_attention':
      readId(action.chatId, 'action.chatId');
      return;
    case 'chat.mark_archive_read':
      readId(action.archiveEntryId, 'action.archiveEntryId');
      return;
    case 'chat.patch_tab_settings': {
      readId(action.tabId, 'action.tabId');
      if (action.patch.selectedRepoId)
        readId(action.patch.selectedRepoId, 'action.patch.selectedRepoId');
      const guardId = pairedSettingsGuardIdOf(action);
      if (guardId !== undefined)
        readId(guardId, 'action.pairedSettingsGuardId');
      const reason = invalidPatchReason(action);
      if (reason !== undefined) throw invalid(reason);
      return;
    }
    case 'chat.set_approval_mode':
      readId(action.tabId, 'action.tabId');
      if (!isApprovalMode(action.approvalMode))
        throw invalid('action.approvalMode is unsupported.');
      return;
    case 'chat.set_model':
      readId(action.tabId, 'action.tabId');
      readBounded(action.model ?? undefined, 'action.model');
      if (action.publishGuardId !== undefined)
        readId(action.publishGuardId, 'action.publishGuardId');
      if (action.settings)
        readSetModelThinkingLevel(action.settings.thinkingLevel);
      return;
    case 'chat.reopen_plan_review':
      readId(action.tabId, 'action.tabId');
      readId(action.requestId, 'action.requestId');
      readId(action.planId, 'action.planId');
      return;
    case 'chat.reject_plan_implementation_delivery':
      readId(action.chatId, 'action.chatId');
      readId(action.userMessageId, 'action.userMessageId');
      return;
    default:
      return;
  }
}

export function createDaemonChatLifecycleModule(
  options: DaemonChatLifecycleModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const isPrimaryTab = primaryTabCheck(options.dataRoot);
  const readTrackedPlan = daemonChatTrackedPlans(options.dataRoot);
  const closedReviews = new Map<string, ClosedPlanReview>();
  const closedReviewKey = (scope: ScopeKey, chatId: string): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
  const bindings = new Map<
    string,
    {
      fingerprint: string;
      holders: number;
      inFlight?: Promise<LifecycleResult>;
      settled?: LifecycleResult;
    }
  >();

  const requireDaemonWriter = (): void => {
    for (const namespace of CHAT_WRITE_NAMESPACES) {
      if (!evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed)
        throw unavailable(
          'ownership',
          'The daemon does not write chat storage under the current ownership rows.',
          { namespace },
        );
    }
  };

  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    return repository;
  };

  const confine = async (scope: ScopeKey): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertWorkflowScopeOpen(scope, 'managed');
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const result = (
    params: LifecycleParams,
    revision: number,
    outcome: LifecycleResult['outcome'],
    details: Partial<
      Pick<LifecycleResult, 'reason' | 'entityId' | 'refusal' | 'archivedAt'>
    > = {},
  ): LifecycleResult => ({
    commandId: params.commandId,
    revision,
    outcome,
    ...details,
  });

  const failure = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    error: unknown,
  ): Promise<LifecycleResult> => {
    const revision = await repository.getRevision(scope).catch(() => 0);
    const sealed = sealedStorageRefusal(error);
    if (sealed) throw sealed;
    if (error instanceof ChatStateRevisionConflictError)
      return result(params, revision, 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (error instanceof PrimaryChatProtectedError)
      return result(params, revision, 'rejected', {
        reason: error.message,
        refusal: error.refusal,
      });
    if (error instanceof PersistentEffortWaitsError)
      return result(params, revision, 'rejected', { reason: error.message });
    try {
      translateChatReadError(error, 'list');
    } catch (typed) {
      if (
        typed instanceof CanopyOperationError &&
        typed.payload.kind !== 'internal'
      )
        throw typed;
    }
    return result(params, revision, 'rejected', {
      reason: REASON_NOT_SAVED,
    });
  };

  const run = async (
    params: LifecycleParams,
    fingerprint: string,
    commit: (
      repository: ChatStateV2Repository,
      scope: ScopeKey,
      options: TransactOptions,
    ) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> => {
    const scope = {
      projectId: params.projectId,
      worktreeId: params.worktreeId,
    };
    await confine(scope);
    const repository = requireRepository();
    try {
      const receipt = await repository.getReceipt(scope, params.commandId);
      if (
        receipt?.createRequestFingerprint !== undefined ||
        receipt?.queueRequestFingerprint !== undefined ||
        receipt?.messageId !== undefined ||
        receipt?.portalSend !== undefined ||
        (receipt?.lifecycleRequestFingerprint !== undefined &&
          receipt.lifecycleRequestFingerprint !== fingerprint)
      )
        return result(params, await repository.getRevision(scope), 'conflict', {
          reason: REASON_KEY_REUSED,
        });
      if (receipt && receipt.retryAttempt === undefined) {
        const reason = portableReason(receipt.outcome, receipt.reason);
        return result(
          params,
          receipt.revision,
          receipt.outcome === 'applied' ? 'already_applied' : receipt.outcome,
          {
            ...(reason !== undefined && { reason }),
            ...(receipt.entityId !== undefined && {
              entityId: receipt.entityId,
            }),
            ...(receipt.archivedAt !== undefined && {
              archivedAt: receipt.archivedAt,
            }),
          },
        );
      }
      const revision = await repository.getRevision(scope);
      const expected = expectedRevisionOf(params);
      if (
        expected.expectedRevision !== undefined &&
        expected.expectedRevision !== revision
      )
        return result(params, revision, 'conflict', {
          reason: REASON_CHAT_CHANGED,
        });
      return await commit(repository, scope, {
        source: 'renderer-command',
        mutationId: params.commandId,
        commandResult: {
          commandId: params.commandId,
          outcome: 'applied',
          lifecycleRequestFingerprint: fingerprint,
        },
        ...expected,
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      return failure(repository, scope, params, error);
    }
  };

  const forEntity = (
    params: LifecycleParams,
    transact: TransactOptions,
    entityId: string,
  ): TransactOptions => ({
    ...transact,
    commandResult: {
      ...transact.commandResult,
      commandId: params.commandId,
      outcome: 'applied',
      entityId,
    },
  });

  const commitMutations = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    transact: TransactOptions,
    mutations: ChatMutation[],
  ): Promise<LifecycleResult> => {
    const committed = await repository.transact(scope, mutations, transact);
    return result(
      params,
      committed.revision,
      committed.applied ? 'applied' : 'already_applied',
    );
  };

  const patchTab = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    transact: TransactOptions,
    tabId: string,
    patch: (tab: PersistedTab) => TabMetadataPatch,
  ): Promise<LifecycleResult> => {
    const committed = await repository.transactWith(
      scope,
      (current) => {
        const tab = current.tabsFile.tabs.find(({ id }) => id === tabId);
        return tab && tab.kind !== 'file'
          ? [{ type: 'tab.metadata_patched', tabId, patch: patch(tab) }]
          : [];
      },
      { ...forEntity(params, transact, tabId), chatIds: [tabId] },
    );
    const patched = committed.state.tabsFile.tabs.find(
      ({ id }) => id === tabId,
    );
    if (!patched || patched.kind === 'file')
      return result(params, committed.revision, 'already_applied');
    return result(params, committed.revision, 'applied', { entityId: tabId });
  };

  const live = options.liveSessions;

  const liveSync = async (call: () => Promise<void>): Promise<void> => {
    try {
      await call();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The live chat session did not take the change.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    }
  };

  const toModelHarness = (
    value: string | undefined,
  ): ModelHarness | undefined => {
    switch (value) {
      case 'claude':
      case 'codex':
      case 'cursor':
      case 'copilot':
      case 'opencode':
      case 'antigravity':
        return value;
      default:
        return undefined;
    }
  };

  const parseModelChangeNotice = (
    raw: unknown,
  ): ChatSetModelNoticeInput | null => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      return null;
    if (!('id' in raw) || !('timestamp' in raw) || !('text' in raw))
      return null;
    const { id, timestamp, text } = raw;
    if (
      typeof id !== 'string' ||
      !isValidId(id) ||
      typeof timestamp !== 'number' ||
      !Number.isFinite(timestamp) ||
      typeof text !== 'string' ||
      !text.trim()
    )
      return null;
    return { id, timestamp, text };
  };

  const hasContinuationSession = (tab: PersistedTab): boolean =>
    Boolean(tab.sdkSessionId) &&
    !(
      isTerminalBackedChatInterfaceMode(tab.interfaceMode) &&
      (tab.executionHarness ?? tabProvider(tab)) === 'claude'
    );

  const chatStarted = (
    tab: PersistedTab,
    runtime: ChatState['runtimeByChatId'][string] | undefined,
  ): boolean =>
    hasContinuationSession(tab) ||
    (tab.transcript?.messageCount ??
      tab.transcript?.committedMessageCount ??
      tab.messages.length) > 0 ||
    runtime?.activeTurn !== undefined ||
    (runtime?.queuedMessageIds.length ?? 0) > 0;

  const preparePlanLink = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    action: PatchTabSettingsAction,
    approved: ApprovedPlan | undefined,
  ): Promise<RemotePlanLink | undefined> => {
    const planId = remotePlanLinkOf(action);
    if (planId === undefined) return undefined;
    const link: RemotePlanLink = {
      planId,
      proposed: await readTrackedPlan(scope, planId).then(
        (plan) =>
          plan?.revisions[0]?.proposalRequestId ===
          action.expectedPendingPlanExitRequestId,
        () => false,
      ),
    };
    const before = await repository.getState(scope, {
      chatIds: [action.tabId],
    });
    const tab = before.tabsFile.tabs.find(({ id }) => id === action.tabId);
    if (
      !tab ||
      decideRemoteSettings(tab, action, link, approved).outcome !== 'allowed' ||
      settingsAnswerStale(tab, before.runtimeByChatId[tab.id], action, approved)
    )
      return link;
    if (!options.planInstruction)
      throw unavailable(
        'plan_instruction_uncomposed',
        'Linking a plan from another computer is not available on this daemon.',
      );
    try {
      return {
        ...link,
        instruction: await options.planInstruction(scope, planId),
      };
    } catch (error) {
      options.onError?.(error, 'chat-lifecycle:plan-instruction');
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "The plan's file could not be prepared, so it was not linked.",
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      });
    }
  };

  const setModel = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: UpdateParams,
    transact: TransactOptions,
    action: SetModelAction,
  ): Promise<LifecycleResult> => {
    let parsedNotice: ChatSetModelNoticeInput | undefined;
    if (action.notice !== undefined) {
      const checked = parseModelChangeNotice(action.notice);
      if (!checked) {
        return result(params, await repository.getRevision(scope), 'rejected', {
          reason: CHAT_SET_MODEL_REJECTION_REASONS.invalidNotice,
        });
      }
      parsedNotice = checked;
    }
    const settingsThinkingLevel = action.settings
      ? readSetModelThinkingLevel(action.settings.thinkingLevel)
      : undefined;
    const state = await repository.getState(scope, {
      chatIds: [action.tabId],
    });
    const tab = state.tabsFile.tabs.find(({ id }) => id === action.tabId);
    if (!tab || tab.kind === 'file')
      return result(params, await repository.getRevision(scope), 'not_found');

    const modelChangeHooks = options.modelChangeHooks;
    const needsHooks =
      action.settings !== undefined ||
      action.executionHarness !== undefined ||
      action.notice !== undefined ||
      action.expectedProviderType !== undefined ||
      action.requireProviderSwitchConfirmation !== undefined ||
      action.legacyCodexEffort !== undefined ||
      action.publishGuardId !== undefined;
    if (
      modelChangeHooks &&
      (needsHooks || modelChangeHooks.available() || !live?.syncModel)
    ) {
      const currentProvider = tabProvider(tab);
      const prepareRequest: Parameters<
        DaemonChatModelChangeHooks['prepare']
      >[0] = {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: tab.id,
        model: action.model,
        providerType: action.providerType,
        ...(action.executionHarness !== undefined
          ? { executionHarness: action.executionHarness }
          : {}),
        ...(tab.model !== undefined ? { currentModel: tab.model } : {}),
        ...(currentProvider !== undefined ? { currentProvider } : {}),
        ...(tab.executionHarness !== undefined
          ? { currentHarness: tab.executionHarness }
          : {}),
        ...(tab.executionHarnessExplicitlyChosen === true
          ? { currentHarnessExplicitlyChosen: true }
          : {}),
        ...(action.legacyCodexEffort !== undefined
          ? { legacyCodexEffort: action.legacyCodexEffort }
          : {}),
        ...(action.publishGuardId !== undefined
          ? { publishGuardId: action.publishGuardId }
          : {}),
      };
      const prepared = await modelChangeHooks.prepare(prepareRequest);
      if (!prepared.allowed) {
        return result(params, await repository.getRevision(scope), 'rejected', {
          reason:
            prepared.reason && PORTABLE_REASONS.has(prepared.reason)
              ? prepared.reason
              : REASON_NOT_SAVED,
        });
      }
      const pairedRecheck =
        action.publishGuardId === undefined || prepared.paired === false
          ? undefined
          : pairedPublishCheck(async () => {
              const again = await modelChangeHooks.prepare(prepareRequest);
              if (!again.allowed)
                throw new CanopyOperationError({
                  kind: 'permission_denied',
                  message: 'The paired session no longer allows this change.',
                  retry: { kind: 'never' },
                });
            }, options.pairedSettingsDeadlineMs);
      let outcome: LifecycleResult['outcome'] = 'applied';
      let committed: Awaited<ReturnType<ChatStateV2Repository['transactWith']>>;
      try {
        committed = await repository.transactWith(
          scope,
          (current) => {
            outcome = 'applied';
            const currentTab = current.tabsFile.tabs.find(
              ({ id }) => id === tab.id,
            );
            if (!currentTab || currentTab.kind === 'file') {
              outcome = 'not_found';
              return [];
            }
            const currentRuntime = current.runtimeByChatId[currentTab.id];
            const guards = {
              ...(action.expectedProviderType !== undefined
                ? { expectedProviderType: action.expectedProviderType }
                : {}),
              ...(action.requireProviderSwitchConfirmation !== undefined
                ? {
                    requireProviderSwitchConfirmation:
                      action.requireProviderSwitchConfirmation,
                  }
                : {}),
              ...(action.legacyCodexEffort !== undefined
                ? { legacyCodexEffort: action.legacyCodexEffort }
                : {}),
            };
            const runtime = {
              hasActiveTurn:
                prepared.hasActiveTurn ||
                currentRuntime?.activeTurn !== undefined,
              hasQueuedMessages:
                (currentRuntime?.queuedMessageIds.length ?? 0) > 0,
              ...(currentRuntime?.status !== undefined
                ? { status: currentRuntime.status }
                : {}),
            };
            if (action.model === null) {
              const from = assertChatSetModelGuards({
                tab: currentTab,
                command: { providerType: action.providerType },
                guards,
                runtime,
                policy: { getProviderForModel, hasContinuationSession },
              });
              const next = pickChatProviderWithoutModel(
                currentTab,
                from,
                action.providerType,
              );
              return [{ type: 'tab.created', tab: next }];
            }
            const actionHarness = toModelHarness(action.executionHarness);
            const normalizedSettings = action.settings
              ? {
                  thinkingLevel: settingsThinkingLevel,
                  modelConfig: withStoredModelSettings(
                    normalizeAgentModelConfig(
                      action.settings.modelConfig,
                      'chat',
                    ) ?? {},
                    currentTab,
                    action.providerType,
                    toModelHarness(prepared.targetHarness),
                  ),
                  codexFastModeEnabled: action.settings.codexFastModeEnabled,
                  interfaceMode: action.settings.interfaceMode,
                }
              : undefined;
            const next = reduceChatSetModelTab({
              tab: currentTab,
              command: {
                model: action.model,
                providerType: action.providerType,
                ...(actionHarness !== undefined
                  ? { executionHarness: actionHarness }
                  : {}),
                ...(normalizedSettings !== undefined
                  ? { settings: normalizedSettings }
                  : {}),
                ...(parsedNotice !== undefined ? { notice: parsedNotice } : {}),
              },
              guards,
              runtime,
              policy: {
                getProviderForModel,
                hasContinuationSession,
                currentHarness: toModelHarness(prepared.currentHarness),
                targetHarness: toModelHarness(prepared.targetHarness),
                resolveSavedTargetHarness: () =>
                  toModelHarness(prepared.savedTargetHarness),
                supportsHarnessChoice: prepared.supportsHarnessChoice,
                isNativeOpenCodeCurrent: prepared.isNativeOpenCodeCurrent,
                isNativeOpenCodeNext: prepared.isNativeOpenCodeNext,
                verifyPersistent: () => {
                  if (hasChatPersistentEffort(action.settings))
                    throw new ChatSetModelRejectedError(
                      CHAT_SET_MODEL_REJECTION_REASONS.persistentUnconfirmed,
                    );
                },
              },
            });
            return [{ type: 'tab.created', tab: next }];
          },
          {
            ...forEntity(params, transact, tab.id),
            chatIds: [tab.id],
            ...(pairedRecheck && { preparePublish: pairedRecheck }),
          },
        );
      } catch (error) {
        if (error instanceof PairedSettingsRefusal)
          return result(
            params,
            await repository.getRevision(scope),
            'rejected',
            { reason: error.reason },
          );
        if (error instanceof ChatSetModelRejectedError) {
          return result(
            params,
            await repository.getRevision(scope),
            'rejected',
            { reason: error.message },
          );
        }
        throw error;
      }
      if (!committed.applied && outcome === 'applied')
        outcome = 'already_applied';
      if (outcome === 'applied') {
        await modelChangeHooks.apply({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: tab.id,
          model: action.model,
          providerType: action.providerType,
          ...(action.publishGuardId !== undefined
            ? { publishGuardId: action.publishGuardId }
            : {}),
        });
      }
      return result(params, committed.revision, outcome, {
        entityId: tab.id,
      });
    }

    const sync = live?.syncModel;
    if (!sync)
      throw daemonChatExecutionUncomposed(
        'Changing a chat model requires live chat sessions, which are not composed on this daemon.',
      );
    const keepsCodexHarness =
      !needsHooks &&
      tab.executionHarness === 'codex' &&
      action.providerType === 'codex' &&
      (action.model === null ||
        (daemonModelPin(action.model)?.harness ??
          getProviderForModel(action.model)) === 'codex');
    if (
      tabProvider(tab) !== action.providerType ||
      (tab.executionHarness !== undefined && !keepsCodexHarness)
    )
      throw unavailable(
        'provider_sessions',
        'The daemon does not move a chat to another provider or harness yet.',
        { action: action.type },
      );
    const target = { ...scope, chatId: action.tabId };
    await liveSync(() =>
      sync({ target, model: action.model, providerType: action.providerType }),
    );
    let outcome: LifecycleResult['outcome'] = 'applied';
    const committed = await repository.transactWith(
      scope,
      (current) => {
        outcome = 'applied';
        const now = current.tabsFile.tabs.find(({ id }) => id === tab.id);
        if (!now) {
          outcome = 'not_found';
          return [];
        }
        const next: PersistedTab = {
          ...now,
          providerType: action.providerType,
          modelExplicitlyChosen: true,
        };
        if (action.model === null) delete next.model;
        else next.model = action.model;
        return [{ type: 'tab.created', tab: next }];
      },
      { ...forEntity(params, transact, tab.id), chatIds: [tab.id] },
    );
    if (!committed.applied && outcome === 'applied')
      outcome = 'already_applied';
    return result(params, committed.revision, outcome, { entityId: tab.id });
  };

  const runHeld = (
    params: UpdateParams,
    fingerprint: string,
    commit: Parameters<typeof run>[2],
  ): Promise<LifecycleResult> => {
    const chatId = pairedMarkChatId(params.action, params.worktreeId);
    const guardId = pairedSettingsGuardIdOf(params.action);
    if (chatId === undefined || guardId === undefined)
      return run(params, fingerprint, commit);
    return run(params, fingerprint, async (repository, scope, transact) => {
      try {
        return await commit(repository, scope, {
          ...transact,
          preparePublish: pairedSettingsPublishCheck(
            options.pairedSettingsCheck,
            { ...scope, chatId, guardId },
            options.pairedSettingsDeadlineMs,
          ),
        });
      } catch (error) {
        if (!(error instanceof PairedSettingsRefusal)) throw error;
        return result(params, await repository.getRevision(scope), 'rejected', {
          reason: error.reason,
        });
      }
    });
  };

  const update = (
    params: UpdateParams,
    fingerprint: string,
  ): Promise<LifecycleResult> => {
    const action = params.action;
    return runHeld(params, fingerprint, async (repository, scope, transact) => {
      switch (action.type) {
        case 'chat.activate_tab': {
          let outcome: LifecycleResult['outcome'] = 'applied';
          const committed = await repository.transactWith(
            scope,
            (current) => {
              const target = current.tabsFile.tabs.find(
                ({ id }) => id === action.tabId,
              );
              if (!target) {
                outcome = 'not_found';
                return [];
              }
              const active = current.tabsFile.tabs.find(
                ({ id }) => id === current.tabsFile.activeTabId,
              );
              const lastActiveEditableChatId = isEditableTab(target)
                ? target.id
                : isEditableTab(active)
                  ? active?.id
                  : current.tabsFile.lastActiveEditableChatId;
              const lastActiveChatProvider =
                tabProvider(target) ??
                tabProvider(active) ??
                current.tabsFile.lastActiveChatProvider;
              return [
                {
                  type: 'tab.active_changed',
                  activeTabId: action.tabId,
                  ...(lastActiveEditableChatId && {
                    lastActiveEditableChatId,
                  }),
                  ...(lastActiveChatProvider && { lastActiveChatProvider }),
                },
              ];
            },
            forEntity(params, transact, action.tabId),
          );
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
          });
        }
        case 'chat.commit_initial_title': {
          let outcome = 'applied' as LifecycleResult['outcome'];
          const committed = await repository.transactWith(
            scope,
            (current) => {
              const mutations = initialTitleMutations(current, action);
              outcome =
                mutations === 'not_found'
                  ? 'not_found'
                  : mutations === 'closed'
                    ? 'rejected'
                    : 'applied';
              return typeof mutations === 'string' ? [] : mutations;
            },
            forEntity(params, transact, action.tabId),
          );
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
            ...(outcome === 'rejected' && {
              reason: REASON_INITIAL_TITLE_CLOSED,
            }),
          });
        }
        case 'chat.record_withheld_settings':
        case 'chat.record_bot_mode_change':
        case 'chat.record_lost_bot_trigger': {
          let outcome = 'applied' as LifecycleResult['outcome'];
          const committed = await repository.transactWith(
            scope,
            (current) => {
              const mutations =
                action.type === 'chat.record_withheld_settings'
                  ? settingsNoticeMutations(current, action, now())
                  : action.type === 'chat.record_bot_mode_change'
                    ? botModeRowMutations(
                        current,
                        scope,
                        action,
                        isPrimaryTab,
                        now(),
                      )
                    : lostBotTriggerMutations(
                        current,
                        scope,
                        action,
                        isPrimaryTab,
                        now(),
                      );
              outcome = mutations === 'not_found' ? 'not_found' : 'applied';
              return mutations === 'not_found' ? [] : mutations;
            },
            {
              ...forEntity(params, transact, action.tabId),
              chatIds: [action.tabId],
              fullTranscript: true,
            },
          );
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
          });
        }
        case 'chat.reorder_tabs':
          return commitMutations(repository, scope, params, transact, [
            { type: 'tab.order_changed', tabIds: action.tabIds },
          ]);
        case 'chat.mark_read':
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            (tab) => {
              assertAcknowledgementSawMarker(tab, {
                marker: action.attentionVersion,
                transcript: action.transcriptRevision,
              });
              return { unread: false };
            },
          );
        case 'chat.mark_unread': {
          const manual = action.manual === true;
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            () => ({
              unread: true,
              ...(manual && { unreadMarkedManually: true }),
              attentionDismissedAt: null,
            }),
          );
        }
        case 'chat.dismiss_attention':
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            (tab) => {
              assertAcknowledgementSawMarker(tab, {
                marker: action.attentionVersion,
                transcript: action.transcriptRevision,
              });
              return { attentionDismissedAt: now() };
            },
          );
        case 'chat.mark_archive_read':
          return commitMutations(repository, scope, params, transact, [
            {
              type: 'archive.read_state_changed',
              archiveEntryId: action.archiveEntryId,
              chatId: action.archiveEntryId,
              unread: action.unread,
            },
          ]);
        case 'chat.mark_all_archives_read': {
          const state = await repository.getState(scope);
          const mutations: ChatMutation[] = state.archivesFile.archived
            .filter((entry) => entry.unread)
            .map((entry) => ({
              type: 'archive.read_state_changed',
              archiveEntryId: entry.tab.id,
              chatId: entry.tab.id,
              unread: false,
            }));
          if (mutations.length === 0)
            return result(
              params,
              state.tabsFile.revision ?? 0,
              'already_applied',
            );
          return commitMutations(
            repository,
            scope,
            params,
            transact,
            mutations,
          );
        }
        case 'chat.patch_tab_settings': {
          const guarded = mainOwnedPatchReason(action);
          if (guarded !== undefined)
            return result(
              params,
              await repository.getRevision(scope),
              'rejected',
              { reason: guarded },
            );
          if (hasChatPersistentEffort(action.patch))
            return result(
              params,
              await repository.getRevision(scope),
              'rejected',
              {
                reason: CHAT_SET_MODEL_REJECTION_REASONS.persistentUnconfirmed,
              },
            );
          const { selectedRepoId } = action.patch;
          if (selectedRepoId) {
            if (!options.fileRoots?.hasRepository)
              throw unavailable(
                'file_roots_uncomposed',
                'The repositories of this chat are not available on this daemon.',
              );
            if (!(await options.fileRoots.hasRepository(scope, selectedRepoId)))
              return result(
                params,
                await repository.getRevision(scope),
                'rejected',
                { reason: REASON_REPOSITORY_UNKNOWN },
              );
          }
          const mayCommit =
            action.fileRef && action.remoteCaller
              ? pairedFileTabCheck(options.pairedCreateHooks, {
                  ...scope,
                  chatId: action.tabId,
                  guardId: action.remoteCaller.fileGuardId,
                })
              : undefined;
          const fileRefPath = action.fileRef
            ? await resolveConfinedChatFile(
                options.dataRoot,
                options.fileRoots,
                scope,
                action.fileRef,
              )
            : undefined;
          let approved: ApprovedPlan | undefined;
          let remoteStart: ReturnType<typeof remotePlanStartOf>;
          if (approvesPlanRequest(action)) {
            const before = await repository.getState(scope, {
              chatIds: [action.tabId],
            });
            const linked = before.tabsFile.tabs.find(
              ({ id }) => id === action.tabId,
            );
            const planId = linked?.trackedPlanId;
            approved = {
              planId,
              plan:
                planId === undefined
                  ? null
                  : await readTrackedPlan(scope, planId),
            };
            remoteStart = linked && remotePlanStartOf(linked, action, approved);
          }
          const startsPlan =
            options.planApprovals && approvesPlanRequest(action)
              ? (action.expectedTrackedPlanRevision ?? remoteStart)
              : undefined;
          const startable =
            startsPlan === undefined ||
            (await options.planApprovals?.startable({
              ...scope,
              chatId: action.tabId,
              ...startsPlan,
            })) === true;
          const settled = await withSavedPlanRevision(action, (planId) =>
            readTrackedPlan(scope, planId),
          );
          const link = await preparePlanLink(
            repository,
            scope,
            action,
            approved,
          );
          const guardId = pairedSettingsGuardIdOf(action);
          const pairedCheck =
            guardId === undefined
              ? undefined
              : pairedSettingsPublishCheck(
                  options.pairedSettingsCheck,
                  { ...scope, chatId: action.tabId, guardId },
                  options.pairedSettingsDeadlineMs,
                );
          let outcome: LifecycleResult['outcome'] = 'applied';
          let reason: string | undefined;
          let closes: ClosedPlanReview | undefined;
          const decide = (current: ChatState): ChatMutation[] => {
            outcome = 'applied';
            reason = undefined;
            closes = undefined;
            const tab = current.tabsFile.tabs.find(
              ({ id }) => id === action.tabId,
            );
            if (!tab) {
              outcome = 'not_found';
              return [];
            }
            const runtime = current.runtimeByChatId[tab.id];
            const remote = decideRemoteSettings(tab, settled, link, approved);
            if (remote.outcome !== 'allowed') {
              outcome = remote.outcome;
              reason = remote.reason ?? REASON_CHAT_CHANGED;
              return [];
            }
            if (
              settingsAnswerStale(tab, runtime, action, approved) ||
              (link !== undefined && link.instruction === undefined)
            ) {
              outcome = 'conflict';
              reason = REASON_CHAT_CHANGED;
              return [];
            }
            if (action.appendedSystemInstruction !== undefined) {
              const appended = appendInstructionMutations(
                tab,
                action.appendedSystemInstruction,
              );
              if (typeof appended !== 'string') return appended;
              outcome = 'rejected';
              reason = appended;
              return [];
            }
            const starting = remotePlanStartOf(tab, action, approved);
            if (
              starting &&
              (starting.planId !== startsPlan?.planId ||
                starting.revisionNumber !== startsPlan.revisionNumber)
            ) {
              outcome = options.planApprovals ? 'conflict' : 'rejected';
              reason = options.planApprovals
                ? REASON_CHAT_CHANGED
                : REMOTE_PLAN_APPROVAL_REFUSAL;
              return [];
            }
            if (startsPlan && !startable) {
              outcome = 'rejected';
              reason = REASON_SAVED_PLAN_CHANGED;
              return [];
            }
            if (startsPlan && implementationBlocked(current, tab, startsPlan)) {
              outcome = 'rejected';
              reason = REASON_PLAN_TARGET_BUSY;
              return [];
            }
            if (pluginSessionChanged(tab, action)) {
              outcome = 'conflict';
              reason = REASON_PLUGIN_SESSION_CHANGED;
              return [];
            }
            if (
              selectedRepoId !== undefined &&
              repositoryOf(selectedRepoId) !==
                repositoryOf(tab.selectedRepoId) &&
              chatStarted(tab, current.runtimeByChatId[tab.id])
            ) {
              outcome = 'rejected';
              reason = REASON_REPOSITORY_LOCKED;
              return [];
            }
            if (
              changesPersistentBasis(action.patch) &&
              hasChatPersistentEffort(tab)
            ) {
              outcome = 'rejected';
              reason = CHAT_SET_MODEL_REJECTION_REASONS.persistentUnconfirmed;
              return [];
            }
            const restart = sessionRestartInfoMessage(
              tab,
              remote.action.patch,
              () => ({ id: randomUUID(), timestamp: now() }),
              getProviderForModel,
            );
            const settles = patchMutation(
              tab,
              remote.action,
              remote,
              fileRefPath,
            );
            if (settles.type === 'tab.metadata_patched')
              closes = closedPlanReviewOf(tab, settles.patch);
            return [
              settles,
              ...autoArchiveOwnerMutations(runtime, action),
              ...(restart
                ? [
                    {
                      type: 'message.upserted' as const,
                      chatId: tab.id,
                      message: restart,
                    },
                  ]
                : []),
            ];
          };
          let committed: Awaited<
            ReturnType<ChatStateV2Repository['transactWith']>
          >;
          try {
            committed = await repository.transactWith(
              scope,
              mayCommit
                ? async (current): Promise<ChatMutation[]> => {
                    await mayCommit();
                    return decide(current);
                  }
                : decide,
              {
                ...forEntity(params, transact, action.tabId),
                ...((mayCommit ?? pairedCheck) && {
                  preparePublish: async (): Promise<void> => {
                    await mayCommit?.();
                    await pairedCheck?.();
                  },
                }),
              },
            );
          } catch (error) {
            if (error instanceof PairedSettingsRefusal)
              return result(
                params,
                await repository.getRevision(scope),
                'rejected',
                { reason: error.reason },
              );
            throw error;
          }
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          if (committed.applied && outcome === 'applied' && closes) {
            const key = closedReviewKey(scope, action.tabId);
            closedReviews.delete(key);
            closedReviews.set(key, closes);
            const [oldest] = closedReviews.keys();
            if (closedReviews.size > MAX_CLOSED_REVIEWS && oldest !== undefined)
              closedReviews.delete(oldest);
          }
          const fields = Object.keys(action.patch).filter((key) =>
            LIVE_SETTINGS_FIELDS.has(key),
          );
          if (live?.syncSettings && outcome === 'applied' && fields.length > 0)
            await live
              .syncSettings({
                target: { ...scope, chatId: action.tabId },
                fields,
              })
              .catch((error: unknown) =>
                options.onError?.(error, 'chat-lifecycle:live-settings'),
              );
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
            ...(reason !== undefined && { reason }),
          });
        }
        case 'chat.set_model':
          return setModel(repository, scope, params, transact, action);
        case 'chat.set_approval_mode': {
          const target = { ...scope, chatId: action.tabId };
          const sync = live?.setLiveApprovalMode;
          const before = await repository.getState(scope, {
            chatIds: [action.tabId],
          });
          const previous = before.tabsFile.tabs.find(
            ({ id }) => id === action.tabId,
          )?.approvalMode;
          const downgrade =
            approvalRank(action.approvalMode) <
            approvalRank(previous ?? 'full-access');
          let finishLowering: (() => void) | undefined;
          try {
            if (sync && downgrade) {
              const changeSettled = new Promise<void>((resolve) => {
                finishLowering = resolve;
              });
              await liveSync(() =>
                sync({
                  target,
                  approvalMode: action.approvalMode,
                  lowering: true,
                  changeSettled,
                }),
              );
            }
            let outcome: LifecycleResult['outcome'] = 'applied';
            let lowered = downgrade;
            const committed = await repository.transactWith(
              scope,
              (current) => {
                outcome = 'applied';
                const tab = current.tabsFile.tabs.find(
                  ({ id }) => id === action.tabId,
                );
                if (!tab) {
                  outcome = 'not_found';
                  return [];
                }
                lowered =
                  downgrade ||
                  approvalRank(action.approvalMode) <
                    approvalRank(tab.approvalMode ?? 'full-access');
                return [
                  {
                    type: 'tab.metadata_patched',
                    tabId: action.tabId,
                    patch: { approvalMode: action.approvalMode },
                  },
                ];
              },
              forEntity(params, transact, action.tabId),
            );
            if (!committed.applied && outcome === 'applied')
              outcome = 'already_applied';
            if (sync && outcome === 'applied')
              await sync({
                target,
                approvalMode: action.approvalMode,
                ...(lowered && { committed: true as const }),
              }).catch((error: unknown) =>
                options.onError?.(error, 'chat-lifecycle:live-approval-mode'),
              );
            return result(params, committed.revision, outcome, {
              entityId: action.tabId,
            });
          } finally {
            finishLowering?.();
          }
        }
        case 'chat.reopen_plan_review': {
          const key = closedReviewKey(scope, action.tabId);
          let outcome: LifecycleResult['outcome'] = 'applied';
          const committed = await repository.transactWith(
            scope,
            (current) => {
              const tab = current.tabsFile.tabs.find(
                ({ id }) => id === action.tabId,
              );
              const patch =
                tab && reopenedPlanReview(tab, closedReviews.get(key), action);
              outcome = patch ? 'applied' : tab ? 'conflict' : 'not_found';
              return patch
                ? [{ type: 'tab.metadata_patched', tabId: action.tabId, patch }]
                : [];
            },
            forEntity(params, transact, action.tabId),
          );
          if (committed.applied) closedReviews.delete(key);
          else if (outcome === 'applied') outcome = 'already_applied';
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
          });
        }
        case 'chat.reject_plan_implementation_delivery': {
          let matched = false;
          const at = now();
          await repository.transactWith(
            scope,
            (current) => {
              const settled = rejectPlanDeliveryMutations(current, action, at);
              matched = settled.matched;
              return settled.mutations;
            },
            {
              source: 'terminal',
              mutationId: `plan-terminal:${action.userMessageId}:failed`,
              chatIds: [action.chatId],
            },
          );
          return result(
            params,
            await repository.getRevision(scope),
            matched ? 'applied' : 'already_applied',
          );
        }
        default:
          throw unavailable(
            'action_unserved',
            'The daemon does not serve this chat action.',
            { action: (action as { type: string }).type },
          );
      }
    });
  };

  const createPaired = (
    params: CreateParams,
    action: CreateTabAction,
    guardId: string,
    fingerprint: string,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const committed = await commitPairedCreate({
        hooks: options.pairedCreateHooks,
        repository,
        target: { ...scope, chatId: action.tabId, guardId },
        action,
        transact: forEntity(params, transact, action.tabId),
        buildTab: (prepared) => {
          validateCreate(prepared);
          return createdTab(
            scope.projectId,
            prepared,
            new Date(now()).toISOString(),
          );
        },
        scopeRefusal: () => botCreateRefusal(options.dataRoot, scope),
      });
      const { revision, outcome, reason, existingChatId } = committed;
      if (existingChatId !== undefined)
        return result(params, revision, outcome, {
          entityId: existingChatId,
          reason: REASON_SCOPE_HAS_CHAT,
        });
      if (outcome === 'rejected')
        return result(params, revision, outcome, { reason });
      return result(
        params,
        revision,
        outcome,
        outcome === 'not_found'
          ? { reason: REASON_TOMBSTONED }
          : { entityId: action.tabId },
      );
    });

  const create = (
    params: CreateParams,
    action: CreateTabAction,
    fingerprint: string,
    keepsActiveTab: boolean,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      if (action.seedFileRef)
        await resolveConfinedChatFile(
          options.dataRoot,
          options.fileRoots,
          scope,
          action.seedFileRef,
        );
      const credits = daemonChatCreateCredits(action);
      const tab: PersistedTab = {
        ...createdTab(scope.projectId, action, new Date(now()).toISOString()),
        ...(credits && { aiCreditsRouting: credits }),
      };
      let existingChatId: string | undefined;
      let refusal: string | undefined;
      const committed = await repository.transactWith(
        scope,
        async (current, _revision, context) => {
          existingChatId = undefined;
          refusal = await botCreateRefusal(options.dataRoot, scope);
          if (refusal !== undefined) return [];
          if (current.tabsFile.tabs.some(({ id }) => id === tab.id)) return [];
          if (context.hasRemovedTab(tab.id)) return [];
          if (action.starter) {
            existingChatId = current.tabsFile.tabs.find(
              (candidate) => (candidate.kind ?? 'chat') === 'chat',
            )?.id;
            if (existingChatId !== undefined) return [];
          }
          const opensBehind =
            action.activate === false &&
            current.tabsFile.tabs.some(
              ({ id }) => id === current.tabsFile.activeTabId,
            );
          return [
            { type: 'tab.created', tab },
            ...(opensBehind || (keepsActiveTab && current.tabsFile.activeTabId)
              ? []
              : [{ type: 'tab.active_changed' as const, activeTabId: tab.id }]),
          ];
        },
        forEntity(params, transact, tab.id),
      );
      if (refusal !== undefined)
        return result(params, committed.revision, 'rejected', {
          reason: refusal,
        });
      const exists = committed.state.tabsFile.tabs.some(
        ({ id }) => id === tab.id,
      );
      if (!exists && existingChatId !== undefined)
        return result(params, committed.revision, 'already_applied', {
          entityId: existingChatId,
          reason: REASON_SCOPE_HAS_CHAT,
        });
      if (!exists)
        return result(params, committed.revision, 'not_found', {
          reason: REASON_TOMBSTONED,
        });
      return result(
        params,
        committed.revision,
        committed.applied ? 'applied' : 'already_applied',
        { entityId: tab.id },
      );
    });

  const createFileTab = (
    params: CreateParams,
    action: CreateFileTabAction,
    fingerprint: string,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const filePath = action.fileRef
        ? await resolveConfinedChatFile(
            options.dataRoot,
            options.fileRoots,
            scope,
            action.fileRef,
          )
        : '';
      const name = action.fileRef?.relativePath.split('/').pop();
      const tab: PersistedTab = {
        id: action.tabId,
        title: action.title?.trim() || name || filePath,
        createdAt: new Date(now()).toISOString(),
        kind: 'file',
        filePath,
        fileViewMode: action.viewMode ?? 'raw',
        ...(action.pinned && { pinned: true }),
        messages: [],
      };
      const { pairedCreateGuardId: guardId } = action;
      const mayCommit =
        guardId === undefined
          ? undefined
          : pairedFileTabCheck(options.pairedCreateHooks, {
              ...scope,
              chatId: tab.id,
              guardId,
            });
      const mutations = (
        current: ChatState,
        removed: boolean,
      ): ChatMutation[] =>
        current.tabsFile.tabs.some(({ id }) => id === tab.id) || removed
          ? []
          : [
              { type: 'tab.created', tab },
              ...(action.activate === false
                ? []
                : [
                    {
                      type: 'tab.active_changed',
                      activeTabId: tab.id,
                    } as const,
                  ]),
            ];
      const committed = await repository.transactWith(
        scope,
        mayCommit
          ? async (current, _revision, context): Promise<ChatMutation[]> => {
              await mayCommit();
              return mutations(current, context.hasRemovedTab(tab.id));
            }
          : (current, _revision, context): ChatMutation[] =>
              mutations(current, context.hasRemovedTab(tab.id)),
        {
          ...forEntity(params, transact, tab.id),
          ...(mayCommit && { preparePublish: mayCommit }),
        },
      );
      if (!committed.state.tabsFile.tabs.some(({ id }) => id === tab.id))
        return result(params, committed.revision, 'not_found', {
          reason: REASON_TOMBSTONED,
        });
      return result(
        params,
        committed.revision,
        committed.applied ? 'applied' : 'already_applied',
        { entityId: tab.id },
      );
    });

  const fork = (
    params: ForkParams,
    fingerprint: string,
    continued?: HarnessSwitch,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const {
        sourceTabId,
        targetTabId,
        atMessageId,
        activate,
        sourceSdkSessionId,
        answersOpenCalls,
        syncWarning,
        pairedContinuation,
      } = params.action;
      const assertPaired =
        pairedContinuation &&
        pairedContinuationCheck(options.pairedCreateHooks, {
          ...scope,
          chatId: targetTabId,
          guardId: pairedContinuation.guardId,
        });
      let address: Awaited<ReturnType<typeof scopeChatAddress>>;
      try {
        address = await scopeChatAddress(options.dataRoot, scope);
      } catch (error) {
        if (error instanceof CoworkAddressUnavailableError)
          throw unavailable(
            'address_unavailable',
            "The daemon cannot resolve this chat's address.",
          );
        throw error;
      }
      const forkedAt = now();
      let tombstoned = false;
      let missing = false;
      let refused: string | undefined;
      let foreignSession = false;
      const committed = await repository.transactWith(
        scope,
        async (current, _revision, context) => {
          await assertPaired?.();
          tombstoned = context.hasRemovedTab(targetTabId);
          missing = false;
          refused = undefined;
          foreignSession = false;
          if (tombstoned) return [];
          const existing = current.tabsFile.tabs.find(
            ({ id }) => id === targetTabId,
          );
          if (existing) {
            if (
              continued &&
              (existing.forkedFrom?.chatId !== sourceTabId ||
                existing.forkedFrom.continuedFromProvider !==
                  continued.seed.forkedFrom.continuedFromProvider ||
                existing.providerType !== continued.seed.providerType)
            )
              refused = REASON_CONTINUATION_TARGET_TAKEN;
            return [];
          }
          const source = current.tabsFile.tabs.find(
            ({ id }) => id === sourceTabId,
          );
          if (source && isPrimaryTab(scope, source)) {
            if (!continued) throw new PrimaryChatProtectedError('fork');
            refused = await primaryHandoffRefusal(
              options.dataRoot,
              scope,
              source,
              current.runtimeByChatId[source.id],
              continued,
            );
            if (refused !== undefined) return [];
          } else if (continued && source) {
            refused = continuationBusyReason(
              current.runtimeByChatId[source.id],
            );
            if (refused !== undefined) return [];
          }
          if (
            source &&
            sourceSdkSessionId !== undefined &&
            sourceSdkSessionId !== source.sdkSessionId &&
            sourceSdkSessionId !== source.claudeTerminal?.sdkSessionId
          ) {
            foreignSession = true;
            return [];
          }
          const shared = {
            scope,
            targetTabId,
            now: forkedAt,
            createId: randomUUID,
            address,
            providerForModel: getProviderForModel,
          };
          let forked: PersistedTab | undefined;
          if (source && continued) {
            const outcome = projectChatContinuation({
              ...shared,
              ...continued,
              source,
              normalizePluginSelections:
                desktopSharedPluginSelectionsNormalizer,
            });
            if (outcome && 'refused' in outcome) {
              if (outcome.unnamedPlugins)
                throw continuationPluginsUnnamed(
                  outcome.refused,
                  outcome.unnamedPlugins,
                );
              refused = outcome.refused;
              return [];
            }
            if (
              outcome &&
              pairedContinuation &&
              !(await summarizedTextIsCurrent(
                source.messages,
                pairedContinuation.summarySha256,
              ))
            ) {
              refused = CHAT_CONTINUATION_STALE_REASON;
              return [];
            }
            forked = outcome?.tab;
          } else if (source) {
            forked = projectChatFork({
              ...shared,
              source:
                sourceSdkSessionId === undefined
                  ? source
                  : { ...source, sdkSessionId: sourceSdkSessionId },
              ...(atMessageId !== undefined && { atMessageId }),
            });
            if (
              answersOpenCalls &&
              forked &&
              forked.sdkSessionId === undefined &&
              (sourceSdkSessionId ?? source.sdkSessionId) !== undefined
            ) {
              refused = REASON_FORK_HISTORY;
              return [];
            }
          }
          const tab =
            forked && syncWarning
              ? withTerminalSyncWarning(forked, syncWarning, now())
              : forked;
          if (!source || !tab) {
            missing = true;
            return [];
          }
          return [
            { type: 'tab.created', tab, transcriptSourceChatId: source.id },
            ...(activate === false
              ? []
              : [{ type: 'tab.active_changed' as const, activeTabId: tab.id }]),
          ];
        },
        {
          ...forEntity(params, transact, targetTabId),
          chatIds: [sourceTabId],
          fullTranscript: true,
          ...(assertPaired && { preparePublish: assertPaired }),
        },
      );
      if (tombstoned)
        return result(params, committed.revision, 'not_found', {
          entityId: targetTabId,
          reason: REASON_FORK_TOMBSTONED,
        });
      if (missing) return result(params, committed.revision, 'not_found');
      if (refused !== undefined)
        return result(params, committed.revision, 'rejected', {
          reason: refused,
        });
      if (foreignSession)
        return result(params, committed.revision, 'rejected', {
          entityId: targetTabId,
          reason: REASON_FORK_SESSION,
        });
      const exists = committed.state.tabsFile.tabs.some(
        ({ id }) => id === targetTabId,
      );
      return result(
        params,
        committed.revision,
        !exists
          ? 'not_found'
          : committed.applied
            ? 'applied'
            : 'already_applied',
        { entityId: targetTabId },
      );
    });

  const once = async (
    operation: string,
    params: LifecycleParams,
    start: (fingerprint: string) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> => {
    const key = JSON.stringify([
      params.projectId,
      params.worktreeId,
      params.commandId,
    ]);
    const { _meta: _ignored, ...canonical } = params;
    void _ignored;
    const fingerprint = createHash('sha256')
      .update(
        stableStringify([
          operation,
          withoutRemoteCaller(operation, canonical),
        ]) ?? 'null',
      )
      .digest('hex');
    let binding = bindings.get(key);
    if (binding && binding.fingerprint !== fingerprint)
      throw new CanopyOperationError({
        kind: 'conflict',
        message: REASON_KEY_REUSED,
        retry: { kind: 'never' },
      });
    const replay = (outcome: LifecycleResult): LifecycleResult =>
      outcome.outcome === 'applied'
        ? { ...outcome, outcome: 'already_applied' }
        : outcome;
    if (binding?.settled) return replay(binding.settled);
    if (binding?.inFlight) return replay(await binding.inFlight);
    bindings.delete(key);
    binding ??= { fingerprint, holders: 0 };
    binding.holders += 1;
    bindings.set(key, binding);
    for (const oldest of bindings.keys()) {
      if (bindings.size <= MAX_BOUND_COMMAND_KEYS) break;
      bindings.delete(oldest);
    }
    const held = binding;
    const release = (): void => {
      held.holders -= 1;
      if (held.holders === 0 && bindings.get(key) === held)
        bindings.delete(key);
    };
    const attempt = start(fingerprint);
    held.inFlight = attempt;
    try {
      const outcome = await attempt;
      if (
        outcome.outcome === 'conflict' ||
        outcome.reason === REASON_CLOSE_BACKGROUND_WORK ||
        (operation === 'core.chat.create' &&
          outcome.outcome === 'rejected' &&
          outcome.reason === REASON_NOT_SAVED)
      )
        release();
      else held.settled = outcome;
      return outcome;
    } catch (error) {
      release();
      throw error;
    } finally {
      if (held.inFlight === attempt) delete held.inFlight;
    }
  };

  const admit = (params: LifecycleParams): void => {
    requireDaemonWriter();
    if (params._meta.idempotencyKey !== params.commandId)
      throw invalid('Chat command ID and idempotency key must match.');
    if (params.origin === 'portal')
      throw unavailable(
        'origin_unserved',
        "The daemon does not serve another computer's chat commands.",
      );
  };

  const archivePorts = options.archive ?? {};
  const ownRead = <T>(
    { projectId, worktreeId }: ScopeKey,
    read: (repository: ChatStateV2Repository, scope: ScopeKey) => Promise<T>,
  ): Promise<T> => {
    const repository = options.getRepository();
    if (!repository)
      return Promise.reject(new Error('The chat store is not open.'));
    const scope = { projectId, worktreeId };
    return runWorkflowScopeHostWork([scope], () => read(repository, scope));
  };
  archivePorts.bindChatOpen?.(
    (target) =>
      ownRead(target, async (repository, scope) => {
        const state = await repository.getState(
          scope,
          { chatIds: [] },
          { initializeIfMissing: false },
        );
        return state.tabsFile.tabs.some((tab) => tab.id === target.chatId);
      }),
    (target, { commandId, fingerprint }) =>
      ownRead(target, async (repository, scope) => {
        const receipt = await repository.getReceipt(scope, commandId);
        if (!receipt) return undefined;
        return (
          receipt.outcome === 'applied' &&
          receipt.lifecycleRequestFingerprint === fingerprint
        );
      }),
    (target, id) =>
      ownRead(target, (repository, scope) =>
        repository.hasSecretClose(scope, id),
      ),
  );
  const closeBlockReason =
    archivePorts.chatCloseBlockReason ?? ((): null => null);

  const assertNoPrimaryClosed = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    action: Parameters<typeof closedChatTargets>[0],
  ): Promise<void> => {
    if (!isBotProjectId(scope.projectId)) return;
    const { tabs } = (await repository.getState(scope)).tabsFile;
    await guardDaemonChatBotStorage(scope.projectId, []).catch(
      (error: unknown) => {
        if (
          !(error instanceof DaemonRepositoryPortRefusalError) ||
          error.code !== 'bot_storage_unavailable'
        )
          throw error;
      },
    );
    for (const { chatId, teardown } of closedChatTargets(action))
      if (tabs.some((tab) => tab.id === chatId && isPrimaryTab(scope, tab)))
        throw new PrimaryChatProtectedError(
          teardown.archived ? 'archive' : 'close',
        );
  };

  const revokeWorkflowSecrets = async (
    { projectId, worktreeId }: ScopeKey,
    chatIds: readonly string[],
  ): Promise<void> => {
    const revoke = archivePorts.revokeClosedChatSecrets;
    if (!revoke) throw new Error('secret_revocation_unavailable');
    const settled = await Promise.allSettled(
      chatIds.map((chatId) => revoke({ projectId, worktreeId, chatId })),
    );
    if (settled.some(({ status }) => status === 'rejected'))
      throw new Error("Could not delete a workflow assistant chat's secrets.");
  };

  const settleWorkflowCloseSecrets = async (
    scope: ScopeKey,
    outcome: 'applied' | 'already_applied',
    chatIds: readonly string[],
  ): Promise<void> => {
    if (outcome === 'applied') {
      await revokeWorkflowSecrets(scope, chatIds).catch((error: unknown) =>
        options.onError?.(
          error,
          "[core.chat.archive] Couldn't delete a closed workflow assistant chat's secrets",
        ),
      );
      return;
    }
    try {
      await requireRepository().transactWith(
        scope,
        async ({ tabsFile }) => {
          await revokeWorkflowSecrets(
            scope,
            chatIds.filter((id) => !tabsFile.tabs.some((tab) => tab.id === id)),
          );
          return [];
        },
        { source: 'renderer-command', requireDurableState: true },
      );
    } catch (error) {
      options.onError?.(
        error,
        "[core.chat.archive] Couldn't delete a closed workflow assistant chat's secrets",
      );
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "The closed chat's secrets could not be deleted yet.",
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      });
    }
  };

  const sentInBackground = new AsyncLocalStorage<boolean>();
  const archiveCommit = (
    params: ArchiveParams | DeleteParams,
    fingerprint: string,
    replacement: Exclude<ReturnType<typeof daemonChatReplacement>, false>,
    closes: ReturnType<typeof closedChatTargets>,
    started: Map<string, Promise<void>>,
    callerDeadline?: number,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const action = params.action;
      const workflowRestore =
        action.type === 'chat.restore_archive' &&
        workflowScopeKind(scope) !== null;
      const autoArchive =
        action.type === 'chat.archive_tab' && action.keepSession === true;
      const ctx: ArchiveCommitContext = {
        keepsActiveTab: sentInBackground.getStore() === true,
        repository,
        scope,
        commandId: params.commandId,
        transact,
        now,
        closeBlockReason: (projectId, worktreeId, chatId) =>
          closeBlockReason(projectId, worktreeId, chatId) ??
          (options.liveSessions?.keptWorkRefusesClose?.(
            { projectId, worktreeId, chatId },
            autoArchive,
          ) === true
            ? 'background'
            : null),
        unconfirmedUnderWay: (chatId) =>
          options.liveSessions?.unconfirmedUnderWay?.({ ...scope, chatId }) ===
          true,
        launching: (attemptRef) =>
          options.liveSessions?.launching?.(attemptRef) === true,
        replacementTab: (tabId, createdAt) => ({
          ...createdTab(
            scope.projectId,
            replacement ?? { type: 'chat.create_tab', tabId },
            createdAt,
            true,
          ),
          ...(replacement?.aiCreditsRouting && {
            aiCreditsRouting: replacement.aiCreditsRouting,
          }),
        }),
        ...(action.type === 'chat.restore_archive' &&
          action.pairedRestoreGuardId !== undefined && {
            assertPairedRestore: pairedRestoreCheck(options.pairedCreateHooks, {
              ...scope,
              chatId: action.archiveEntryId,
              guardId: action.pairedRestoreGuardId,
            }),
          }),
        ...(action.type !== 'chat.restore_archive' &&
          action.pairedCloseGuardId !== undefined && {
            assertPairedClose: pairedRestoreCheck(options.pairedCreateHooks, {
              ...scope,
              chatId: closedChatTargets(action)[0]?.chatId ?? '',
              guardId: action.pairedCloseGuardId,
            }),
          }),
        ...(workflowRestore && {
          workflowRestore: {
            startRevision: await repository.getRevision(scope),
            revokeSecrets: (chatIds: readonly string[]): Promise<void> =>
              revokeWorkflowSecrets(scope, chatIds),
          },
        }),
      };
      if (action.type === 'chat.restore_archive') {
        const refusal = await botEntryRefusal(
          options.dataRoot,
          scope.projectId,
        );
        if (refusal !== undefined)
          return result(
            params,
            await repository.getRevision(scope),
            'rejected',
            { reason: refusal },
          );
        const chatId = action.targetTabId ?? action.archiveEntryId;
        const checkOwner = await archivePorts.prepareRestore?.(
          { ...scope, chatId },
          callerDeadline,
        );
        const restore = (): ReturnType<typeof commitRestoreArchive> =>
          commitRestoreArchive(ctx, action, checkOwner);
        const { revision, outcome, ...details } =
          await (archivePorts.orderRestore
            ? archivePorts.orderRestore(restore)
            : restore());
        return result(params, revision, outcome, details);
      }
      if (closes.length > 0 && archivePorts.ownerNeedsUpdate?.())
        throw closeOwnerUpdateRequired('close');
      if (closes.length > 0 && archivePorts.closeHooksAvailable?.() === false)
        throw unavailable(
          'close_hooks_unavailable',
          "The daemon can't close this chat while the desktop app that holds its sessions and secrets isn't connected.",
          { action: params.action.type },
        );
      await assertNoPrimaryClosed(repository, scope, action);
      const targets = closes.map(({ chatId }) => ({ ...scope, chatId }));
      const destroy = options.liveSessions?.destroySession;
      const attempt = archivePorts.beginClose?.(
        callerDeadline,
        async (target) => {
          try {
            await destroy?.(target);
          } finally {
            endDaemonChatCodexBackgroundWork(target);
          }
        },
        { commandId: params.commandId, fingerprint },
      );
      try {
        const prepared = attempt
          ? {
              ...ctx,
              closeBlockReason: (
                ...chat: Parameters<ArchiveCommitContext['closeBlockReason']>
              ): ReturnType<ArchiveCommitContext['closeBlockReason']> =>
                attempt.chatCloseBlockReason(...chat) ??
                ctx.closeBlockReason(...chat),
              transact: {
                ...transact,
                secretClose: attempt.secretClose,
                beforePublish: (): void => {
                  if (closes.length && archivePorts.ownerNeedsUpdate?.())
                    throw closeOwnerUpdateRequired('close');
                  attempt.publishing(targets);
                },
                onApplied: (): void => {
                  for (const { chatId, teardown } of closes)
                    started.set(
                      chatId,
                      attempt.teardownClosedChat(
                        { ...scope, chatId },
                        teardown,
                      ),
                    );
                },
              },
            }
          : ctx;
        const { revision, outcome, ...details } = await prepareChatClose(
          prepared,
          (retiredScopeReason(scope) ??
            (await botCreateRefusal(options.dataRoot, scope))) === undefined
            ? action
            : withoutReplacement(action),
          attempt?.prepareClose ?? archivePorts.prepareClose,
        );
        return result(params, revision, outcome, details);
      } finally {
        await attempt?.finish();
      }
    });

  const archiveOrDelete = (
    operation: 'core.chat.archive' | 'core.chat.delete',
    params: ArchiveParams | DeleteParams,
    deadlineAt?: string,
  ): Promise<LifecycleResult> => {
    admit(params);
    const { action } = params;
    const replacement =
      action.type === 'chat.close_tab' || action.type === 'chat.close_tabs'
        ? daemonChatReplacement(action)
        : undefined;
    if (
      replacement === false ||
      ('revision' in params && params.revision !== undefined)
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Daemon chats do not serve these fields.',
        details: {
          unsupported: [
            ...('revision' in params && params.revision !== undefined
              ? ['revision']
              : []),
            ...(replacement === false ? ['action.replacementTab'] : []),
          ],
          reason: 'unserved',
        },
        retry: {
          kind: 'after_refresh',
          resource: 'core.runtime.manifest.get',
        },
      });
    if (!surfaceServesLifecycle(params))
      throw unavailable(
        'surface_unserved',
        'The daemon does not archive or close chats on this surface.',
      );
    const readOnly = readOnlyArchiveReason(params);
    if (readOnly !== undefined)
      return Promise.resolve(
        result(params, 0, 'rejected', { reason: readOnly }),
      );
    for (const [id, label] of archiveActionIds(params.action))
      readId(id, label);
    if (replacement) validateCreate(replacement, true);
    const closes = closedChatTargets(action);
    if ('replacementTabId' in action && action.replacementTabId !== undefined) {
      assertNewChatIdWithinCap('replacementTabId', action.replacementTabId);
      if (closes.some(({ chatId }) => chatId === action.replacementTabId))
        throw invalid('A replacement must name a new chat.');
    }
    const workflow = workflowScopeKind(params) !== null;
    if (
      (workflow ||
        archiveRevokesSecrets(
          params.action,
          scopeDiscardsUsedChats(params.projectId),
        )) &&
      !archivePorts.revokeClosedChatSecrets
    )
      throw unavailable(
        'secret_revocation_unavailable',
        "The daemon can't delete an archived chat's secrets yet.",
        { action: params.action.type },
      );
    const started = new Map<string, Promise<void>>();
    const deadline = Math.min(
      deadlineAt ? Date.parse(deadlineAt) : Infinity,
      params._meta.deadlineAt ? Date.parse(params._meta.deadlineAt) : Infinity,
    );
    return once(operation, params, (fingerprint) =>
      archiveCommit(
        params,
        fingerprint,
        replacement,
        closes,
        started,
        Number.isFinite(deadline) ? deadline : undefined,
      ),
    ).then(async (committed) => {
      const asked = new Set<string>();
      const revoke = (): Promise<void> | undefined =>
        closes.length
          ? archivePorts.revokeCommitted?.(
              { projectId: params.projectId, worktreeId: params.worktreeId },
              params.commandId,
              asked,
            )
          : undefined;
      if (
        workflow &&
        closes.length > 0 &&
        (committed.outcome === 'applied' ||
          committed.outcome === 'already_applied')
      ) {
        if (archivePorts.revokeCommitted) await revoke();
        else
          await settleWorkflowCloseSecrets(
            { projectId: params.projectId, worktreeId: params.worktreeId },
            committed.outcome,
            closes.map(({ chatId }) => chatId),
          );
      }
      if (committed.outcome !== 'applied') {
        if (started.size || committed.outcome === 'already_applied')
          await revoke();
        return committed;
      }
      const teardown = archivePorts.teardownClosedChat;
      const destroy = options.liveSessions?.destroySession;
      const closed = closes.map(({ chatId, teardown: how }) => ({
        how,
        target: {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId,
        },
      }));
      for (const { how, target } of closed) {
        if (archivePorts.beginClose) {
          await started.get(target.chatId);
          continue;
        }
        if (destroy && !how.keepSession)
          await destroy(target).catch((error: unknown) => {
            options.onError?.(
              error,
              '[core.chat.delete] Live session teardown failed',
            );
          });
        if (teardown) await teardown(target, how);
        if (!how.keepSession) endDaemonChatCodexBackgroundWork(target);
      }
      await revoke();
      return committed;
    });
  };

  const archiveCommands = (deadlineAt?: string): ChatArchiveCommandAdapter => {
    const archiveEffects = createDaemonChatArchiveEffects(
      archivePorts,
      (message, error) => options.onError?.(error, message),
    );
    return withChatArchiveEffects(
      {
        instructions: {
          'core.chat.archive': (params: unknown) =>
            archiveOrDelete(
              'core.chat.archive',
              CoreChatArchiveParamsSchema.parse(params),
              deadlineAt,
            ),
          'core.chat.delete': (params: unknown) =>
            archiveOrDelete(
              'core.chat.delete',
              CoreChatDeleteParamsSchema.parse(params),
              deadlineAt,
            ),
        },
      },
      () => {
        const repository = options.getRepository();
        if (!repository) return null;
        return {
          getState: async (scope: ScopeKey): Promise<ArchiveStateSnapshot> => {
            await confine(scope);
            const state = await repository.getState(scope);
            const at = now();
            return {
              schemaVersion: 1,
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              revision: state.tabsFile.revision ?? 0,
              tabsFile: state.tabsFile,
              archives: state.archivesFile.archived.map((entry) =>
                daemonToArchivedChatSummary(entry, at),
              ),
              runtimeByChatId: state.runtimeByChatId,
              queue: [],
            };
          },
        };
      },
      archiveEffects.effects,
      archiveEffects.host,
    );
  };

  const visuals = new KeyedOutcomes<CoreChatVisualStageResult>({
    forget: (error): boolean =>
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.retry.kind === 'same_idempotency_key'),

    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: REASON_KEY_REUSED,
        retry: { kind: 'never' },
      }),
  });
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_LIFECYCLE_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.visual.stage':
          CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS[
            'core.chat.visual.stage'
          ],
        'core.chat.archive': CORE_INSTRUCTION_DEFINITIONS['core.chat.archive'],
        'core.chat.create': CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
        'core.chat.delete': CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'],
        'core.chat.fork': CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
        'core.chat.update': CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.visual.stage': async (params, context) => {
          requireDaemonWriter();
          const {
            workspaceId: projectId,
            worktreeId,
            chatId,
          } = params.recipient;
          const scope = { projectId, worktreeId };
          if (!isValidId(chatId)) throw invalid('Invalid chat identifier.');
          assertScopeServed(scope);
          if (
            !surfaceStagesVisuals(projectId) ||
            projectId.toLowerCase() === STANDALONE_CHAT_PROJECT_ID
          )
            throw unavailable(
              'surface_unserved',
              'The daemon does not stage visuals on this surface.',
            );
          if (context.metadata.idempotencyKey !== params._meta.idempotencyKey)
            throw invalid('Visual staging needs a matching idempotency key.');
          await confine(scope);
          const repository = requireRepository();
          return visuals.run(context, params, async () => {
            try {
              const { visualId, byteLength, sha256 } =
                await repository.stageVisual(scope, { chatId }, params.visual);
              return { visualId, byteLength, sha256 };
            } catch (error) {
              translateChatReadError(error, 'core.chat.visual.stage');
            }
          });
        },
        'core.chat.archive': (
          params,
          context,
        ): Promise<ArchiveOrDeleteResult> =>
          sentInBackground.run(
            context.caller.clientInstanceId ===
              DAEMON_CHAT_BACKGROUND_CREATE_CLIENT,
            () =>
              archiveCommands(context.metadata.deadlineAt).instructions[
                'core.chat.archive'
              ](params),
          ),
        'core.chat.delete': (params, context): Promise<ArchiveOrDeleteResult> =>
          archiveCommands(context.metadata.deadlineAt).instructions[
            'core.chat.delete'
          ](params),
        'core.chat.create': async (params, context): Promise<CreateResult> => {
          admit(params);
          const unserved = unservedCreateFields(params);
          if (unserved.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unserved, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          const action = params.action;
          if (!surfaceServesLifecycle(params))
            throw unavailable(
              'surface_unserved',
              'The daemon does not create chats on this surface.',
            );
          const retired = retiredScopeReason(params);
          if (retired !== undefined)
            return result(params, 0, 'rejected', { reason: retired });
          if (action.type === 'chat.create_file_tab') {
            assertNewChatIdWithinCap('tabId', action.tabId);
            readId(action.tabId, 'action.tabId');
            readBounded(action.title, 'action.title');
            const refusal = await botFileTabRefusal(options.dataRoot, params);
            if (refusal !== undefined)
              return result(params, 0, 'rejected', { reason: refusal });
            return once('core.chat.create', params, (fingerprint) =>
              createFileTab(params, action, fingerprint),
            );
          }
          validateCreate(action);
          const refusal = await botCreateRefusal(options.dataRoot, params);
          if (refusal !== undefined)
            return result(params, 0, 'rejected', { reason: refusal });
          return once('core.chat.create', params, (fingerprint) =>
            action.pairedCreateGuardId === undefined
              ? create(
                  params,
                  action,
                  fingerprint,
                  context.caller.clientInstanceId ===
                    DAEMON_CHAT_BACKGROUND_CREATE_CLIENT,
                )
              : createPaired(
                  params,
                  action,
                  action.pairedCreateGuardId,
                  fingerprint,
                ),
          );
        },
        'core.chat.fork': async (params): Promise<ForkResult> => {
          admit(params);
          const unserved = unservedForkFields(params);
          if (unserved.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unserved, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (!surfaceServesLifecycle(params))
            throw unavailable(
              'surface_unserved',
              'The daemon does not fork chats on this surface.',
            );
          readId(params.action.sourceTabId, 'action.sourceTabId');
          readId(params.action.targetTabId, 'action.targetTabId');
          readBounded(params.action.atMessageId, 'action.atMessageId');
          readBounded(
            params.action.sourceSdkSessionId,
            'action.sourceSdkSessionId',
          );
          readBounded(params.action.syncWarning, 'action.syncWarning');
          const continued = readHarnessSwitch(params);
          if (!continued && params.action.pairedContinuation)
            throw canopyInvalidArgumentError(
              'Only a continue on another harness has a pairing check.',
            );
          if (continued)
            assertNewChatIdWithinCap('targetTabId', params.action.targetTabId);
          const retired = retiredScopeReason(params);
          if (retired !== undefined)
            return result(params, 0, 'rejected', { reason: retired });
          const refusal = await botCreateRefusal(options.dataRoot, params);
          if (refusal !== undefined)
            return result(params, 0, 'rejected', { reason: refusal });
          return once('core.chat.fork', params, (fingerprint) =>
            fork(params, fingerprint, continued),
          );
        },
        'core.chat.update': async (
          params,
          context,
        ): Promise<LifecycleResult> => {
          admit(params);
          if (
            params.action.type === 'chat.record_withheld_settings' &&
            !isLocalChatRowCaller(context.caller)
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: "Only this computer's app may record a settings notice.",
              details: { reason: 'settings_notice_caller' },
              retry: { kind: 'never' },
            });
          if (params.action.type === 'chat.record_bot_mode_change')
            assertBotModeRowCaller(context.caller);
          if (params.action.type === 'chat.record_lost_bot_trigger')
            assertLostBotTriggerCaller(context.caller);
          if (
            params.action.type === 'chat.patch_tab_settings' ||
            pairedSettingsGuardIdOf(params.action) !== undefined
          )
            assertPairedSettingsCaller(params.action, context.caller);
          if (params.revision !== undefined)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve this revision.',
              details: { unsupported: ['revision'], reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (
            !(DAEMON_CHAT_UPDATE_SERVED_ACTIONS as readonly string[]).includes(
              params.action.type,
            )
          )
            throw unavailable(
              'action_unserved',
              'The daemon does not serve this chat action.',
              unservedActionDetails(params.action.type),
            );
          if (isSharedContainerViewerScope(params.projectId))
            throw unavailable(
              'surface_unserved',
              'The daemon does not change chats in this scope.',
              { action: params.action.type },
            );
          const unservedModel =
            params.action.type === 'chat.set_model' &&
            options.modelChangeHooks === undefined
              ? (
                  [
                    'executionHarness',
                    'settings',
                    'notice',
                    'expectedProviderType',
                    'requireProviderSwitchConfirmation',
                    'legacyCodexEffort',
                    'publishGuardId',
                  ] as const
                )
                  .filter(
                    (field) =>
                      (params.action as SetModelAction)[field] !== undefined,
                  )
                  .map((field) => `action.${field}`)
              : [];
          if (unservedModel.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unservedModel, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (params.action.type === 'chat.patch_tab_settings') {
            const unserved = [
              ...unservedPatchFields(params.action),
              ...(pairedSettingsGuardIdOf(params.action) !== undefined &&
              options.pairedSettingsCheck === undefined
                ? ['action.pairedSettingsGuardId']
                : []),
            ];
            if (unserved.length > 0)
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'Daemon chats do not serve these fields.',
                details: { unsupported: unserved, reason: 'unserved' },
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.runtime.manifest.get',
                },
              });
            if (
              (params.action.patch.pluginSelections !== undefined ||
                params.action.patch.disabledGlobalPluginSelections !==
                  undefined) &&
              !live?.syncSettings
            )
              throw daemonChatExecutionUncomposed(
                'Changing chat plugins requires live chat sessions, which are not composed on this daemon.',
              );
          }
          validateUpdate(params.action);
          const readOnly = readOnlyArchiveReason(params);
          if (readOnly !== undefined)
            return result(params, 0, 'rejected', { reason: readOnly });
          return once('core.chat.update', params, (fingerprint) =>
            update(params, fingerprint),
          );
        },
      },
      streams: {},
    },
  });
  const keyed = options.commandFingerprints
    ? wrapChatModuleWithSharedCommandFingerprints(
        module,
        options.commandFingerprints,
      )
    : module;
  return options.admit ? options.admit(keyed) : keyed;
}
