'use client';
import { useQueuedHeldOn } from '@/components/chat/direct-remote-control-provider';
import { useCloudChatLive } from './use-cloud-chat-live';
import {
  PairedChatUpdatingContext,
  usePairedChatThread,
} from '@/components/chat/paired-chat-thread';
import {
  canRestoreComposerDraft,
  createComposerRecoveryStore,
  composerRefusedUserMessageId,
  composerRecoveryRemoteControlTranscript,
  type ComposerRecoveryStore,
} from '@canopy/ui-app/composer-recovery';
import { useRouter } from 'next/navigation';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';
import type { CanopyClient } from '@canopy/app-core';
import {
  ChatTranscriptSkeleton,
  ClaudeConnectorNotice,
} from '@canopy/ui-app/chat-panel';
import {
  conversationV2SendRefusals,
  withRefusedSends,
} from '@/lib/cloud-client/session-v2/send-refusals';
import {
  ClaudeModLogNotices,
  ClaudeModStatusDrawer,
  ClaudeModsComposerNotice,
  ClaudeProjectServersNotice,
  ClaudeModsSkippedHostProvider,
  useClaudeModBandKinds,
  useClaudeModSurface,
  useClaudeModSurfaceToasts,
  type ClaudeModsSkippedHost,
} from '@canopy/ui-app/capability';
import type { ClaudeModPluginDetailsTarget } from '@canopy/protocol/claude-mods';
import { pluginDetailPath } from './plugins/plugin-browse-paths';
import { useGitHubStarPromptStore, usePlanModeHintStore } from '@canopy/ui-app';

import { collectRemoteControlTurnFiles } from '@canopy/agent-transcript/lib/remote-control-turn-files';
import {
  locateTurnFilePath,
  turnFileHref,
  type TurnFileRecord,
} from '@canopy/protocol/turn-files';

import type {
  RemoteControlChatPlanReview,
  RemoteControlChatSettingApplication,
  RemoteControlChatTurnSettings,
  ClaudeConnectorAvailability,
} from '@canopy/protocol/remote-control/shell';
import { approveRemoteControlPlan } from '@/lib/remote-control/plan-review';
import { SharedChatAccessLost } from './shared-chat-access-lost';
import {
  beginCloudHistoryRecovery,
  isCloudHistoryRecoveryCurrent,
  markCloudHistoryRecoveryNeeded,
  settleCloudHistoryRecovery,
} from '@/lib/remote-control/cloud-history-recovery';

import {
  isPlanModeReadOnly,
  isGenuinePlanModeUse,
} from '@canopy/ui-shared/lib/plan-mode-suggestion';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  isTranscriptPageForCurrentWindow,
  isOptimisticMessage,
  onboardingTipTranscript,
  useCanopyClient,
  ChatThreadVisibleContext,
  useChatStore,
  useChatStoreApi,
  useRetainChatThread,
  useOnboardingTipsStore,
  useWorkspaceCapabilities,
} from '@canopy/app-state';
import {
  BackgroundTray,
  type BackgroundTrayAgent,
  remoteControlBackgroundProcessToTask,
  remoteControlBackgroundTrayAgents,
  remoteControlBackgroundTrayRuns,
  remoteControlBackgroundTrayWatchers,
  isFinishedTrayRun,
  ChatPanel,
  isFirstTurnHeldForSetup,
  AskUserQuestionInteractionProvider,
  DeliverableInteractionProvider,
  TurnWorkingStatusProvider,
  ChatMessageAttachmentInteractionProvider,
  TranscriptFileLinkInteractionProvider,
  type ChatMessageAttachmentInteraction,
  type TranscriptFileLinkInteraction,
  type FileLinkLineLocation,
  type DeliverableInteraction,
  type AskUserQuestionInteraction,
  type ChatComposerHostControls,
  type ChatPanelSendContext,
  type ChatTranscriptWorktreeSetup,
  type ChatTranscriptProps,
  type ChatTranscriptView,
} from '@canopy/ui-app';
import { composerQuestionStates } from '@/components/chat/use-cloud-composer-question';
import { CLOUD_CHAT_HISTORY_FIRST_CURSOR } from '@/lib/web-core-client/cloud-chat-threads';
import {
  type ThinkingLevel,
  type ThinkingSetting,
} from '@canopy/protocol/thinking';
import type {
  RemoteControlFileRoot,
  RemoteControlChatUsageLimit,
  RemoteControlChatUsage,
  RemoteControlChatStreamingStatus,
  RemoteControlChatMessage,
  RemoteControlWatcherEntity,
  RemoteControlChatTurnGroup,
  RemoteControlChatMessageView,
  RemoteControlChatProviderAvailability,
  RemoteControlQueuedMessage,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatThinkingLevel,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import type {
  AgentSentReceivingContext,
  ModelCatalog,
} from '@canopy/ui-shared';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import { carriedComposerDrafts } from '@/lib/remote-control/composer-draft-cache';
import { AttachmentSendDiscardedError } from '@/lib/remote-control/attachment-send-identity';
import {
  fileReferencesMatch,
  refusedSend,
} from '@/lib/remote-control/returned-sends';
import {
  bringBackChatDraft,
  chatDraftFiles,
  chatDraftText,
  draftBroughtBackFrom,
  keepReturnedSend,
  moveChatDraft,
  noteDraftBroughtBack,
  onReturnedFiles,
  onReturnedSend,
  saveChatDraft,
  sendDraftBack,
  useChatDraftKey,
} from '@/lib/remote-control/chat-drafts';
import { RemoteControlUsageLimitBanner } from './remote-control-usage-limit-banner';
import {
  OnboardingTipSlot,
  type OnboardingTipContext,
} from '@canopy/ui-app/onboarding-tips';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import {
  ComposerDrawer,
  ComposerNoticeRank,
  ComposerNoticeScope,
  ComposerNoticeStack,
  ErrorState,
  Notice,
  OlderFormatChatNotice,
  TurnWorkHeader,
  resolveTurnStartingStatus,
} from '@canopy/ui-shared/components';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type { CodexSpeed } from '@canopy/protocol/automations';
import {
  ChatInput,
  type ChatInputQuestion,
  type WebComposerRecoveryValue,
  type WebComposerRecoveryInputs,
} from './chat/chat-input';
import { remoteControlScriptActionsTarget } from './chat/remote-control-script-typeahead';
import type {
  PluginsPickerSaveBase,
  RemoteControlPluginsPickerProps,
} from '@canopy/ui-app';
import { useCloudFileMentionSearch } from './chat/use-cloud-file-mention-search';
import type { DirectoryPickerOption } from '@canopy/ui-app';
import { BrandLogo } from '@/components/canopy-logo';
import { WebTranscriptHostProviders } from './chat/web-agent-artifact-tile-host';
import { useCloudManagedDelegations } from './chat/use-cloud-managed-delegations';
import { useLiveDelegationCards } from './chat/use-live-delegation-cards';
import {
  managedDelegationIdsKey,
  withCurrentDelegations,
} from '@/lib/remote-control/cloud-delegation-overlay';
import { useBrandOptional } from '@/components/brand-provider';
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';
export { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';

interface WebComposerRecoveryRegistry {
  store: ComposerRecoveryStore<
    WebComposerRecoveryValue,
    WebComposerRecoveryInputs
  >;
  targets: Map<string, string>;
  draftRevisions: Map<string, number>;
}
const composerRecoveries = new WeakMap<
  CanopyClient,
  WebComposerRecoveryRegistry
>();
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { useDirectChatVisualHost } from '@/lib/canopy-client/direct-chat-visual-host';
import { RemoteControlModComposerBusy } from './panels/remote-control-mod-pane-panels';
import {
  cloudFileReferencesForMessage,
  remoteFileReferencesForMessage,
} from '@/lib/remote-control/remote-file-references';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { buildDeliverableLocator } from '@/lib/cloud-client/cloud-deliverables';
import { downloadCloudDeliverable } from '@/lib/cloud/download-deliverable';
import {
  cloudSandboxFileRootId,
  cloudChatAttachmentsFileRootId,
  cloudChatAttachmentRelativePath,
} from '@canopy/protocol/cloud-session';
import type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import { downloadCloudAttachment } from '@/lib/cloud-client/cloud-attachments';
import { useCloudAttachmentImageSrc } from './use-cloud-attachment-image-src';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import {
  takeGuestDraft,
  peekGuestDraft,
  writeGuestDraft,
} from '@/lib/guest-draft-store';
import { useOptionalRemoteControlToastStore } from './notifications/remote-control-toast-context';
import { settleTryItLaunch } from '@/lib/try-it/try-it-launch-store';
import { tryItStagedMessage } from '@canopy/protocol/try-it/staging';
import {
  appendDraftText,
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';

import type { McpSignInOnAdd } from './mcp-sign-in-on-add';
import { useSubagentChatActions } from '@canopy/ui-app/subagents';
import { usePipelineRunReceiptHost } from '@canopy/ui-app/agent-activity';
import { fileLinkTargetOrNull } from '@canopy/ui-app/file-link-status';
import { useDirectComposerClient } from './chat/direct-composer-client';
import { useDirectComposerSkippedMods } from './chat/use-direct-composer-skipped-mods';

const WORKTREE_CHAT_TIPS: readonly OnboardingTipId[] = ['worktree-chat'];

const appliedTranscriptEpochsByClient = new WeakMap<
  object,
  Map<string, number>
>();

interface RunMemory {
  readonly seen: ReadonlySet<string>;
  readonly dismissed: ReadonlySet<string>;
}

const EMPTY_RUN_MEMORY: RunMemory = { seen: new Set(), dismissed: new Set() };

function isHarnessWarning(message: RemoteControlChatMessage): boolean {
  return (
    message.role === 'system' &&
    (message.messageId.includes(':harness-warning:') ||
      message.messageId.includes(':compaction:'))
  );
}

const COMPACTING_STATUS_LABEL = 'Compacting context…';

const WARNING_HISTORY_UNAVAILABLE_MESSAGE_SUFFIX =
  ':harness-warning:canopy:harness-warning-history-unavailable';

function isWarningHistoryUnavailable(
  message: RemoteControlChatMessage,
): boolean {
  return message.messageId.endsWith(WARNING_HISTORY_UNAVAILABLE_MESSAGE_SUFFIX);
}

function omitWarningHistoryUnavailable(
  messages: readonly RemoteControlChatMessage[],
  turnGroups: readonly RemoteControlChatTurnGroup[],
): {
  messages: readonly RemoteControlChatMessage[];
  turnGroups: readonly RemoteControlChatTurnGroup[];
} {
  const hiddenIds = new Set(
    messages
      .filter(isWarningHistoryUnavailable)
      .map((message) => message.messageId),
  );
  if (hiddenIds.size === 0) return { messages, turnGroups };

  return {
    messages: messages.filter((message) => !hiddenIds.has(message.messageId)),
    turnGroups: turnGroups.map((group) => ({
      ...group,
      intermediateMessageIds: group.intermediateMessageIds.filter(
        (messageId) => !hiddenIds.has(messageId),
      ),
      finalMessageIds: group.finalMessageIds.filter(
        (messageId) => !hiddenIds.has(messageId),
      ),
      ...(group.expandedMessageIds
        ? {
            expandedMessageIds: group.expandedMessageIds.filter(
              (messageId) => !hiddenIds.has(messageId),
            ),
          }
        : {}),
    })),
  };
}

function sameIds(next: readonly string[], current: readonly string[]): boolean {
  return (
    next.length === current.length &&
    next.every((id, index) => id === current[index])
  );
}

export function keepHarnessWarningsWithFinalAnswer(
  messages: readonly RemoteControlChatMessage[],
  turnGroups: readonly RemoteControlChatTurnGroup[],
): readonly RemoteControlChatTurnGroup[] {
  const messagesById = new Map(
    messages.map((message) => [message.messageId, message]),
  );
  const isNotice = (id: string): boolean => {
    const message = messagesById.get(id);
    return message !== undefined && isHarnessWarning(message);
  };
  const isCompactionNotice = (id: string): boolean =>
    isNotice(id) && id.includes(':compaction:');

  const regrouped = turnGroups.map((group) => {
    const messageIds = [
      ...group.intermediateMessageIds,
      ...group.finalMessageIds,
    ];
    let finalAnswerIndex = -1;
    for (let index = messageIds.length - 1; index >= 0; index -= 1) {
      const message = messagesById.get(messageIds[index]);
      if (
        message &&
        !isHarnessWarning(message) &&
        message.text.trim().length > 0
      ) {
        finalAnswerIndex = index;
        break;
      }
    }
    if (finalAnswerIndex === -1) return group;
    const before = messageIds.slice(0, finalAnswerIndex);
    const trailingNotice = messageIds
      .slice(finalAnswerIndex + 1)
      .some(isNotice);
    const liftedCompactions = before.filter(isCompactionNotice);
    if (!trailingNotice && liftedCompactions.length === 0) return group;

    const intermediateMessageIds = before.filter(
      (id) => !isCompactionNotice(id),
    );
    const finalMessageIds = [
      ...liftedCompactions,
      ...messageIds.slice(finalAnswerIndex),
    ];
    return sameIds(intermediateMessageIds, group.intermediateMessageIds) &&
      sameIds(finalMessageIds, group.finalMessageIds)
      ? group
      : { ...group, intermediateMessageIds, finalMessageIds };
  });
  return regrouped.every((group, index) => group === turnGroups[index])
    ? turnGroups
    : regrouped;
}

function withHarnessWarnings(view: ChatTranscriptView): ChatTranscriptView {
  const turnGroups = keepHarnessWarningsWithFinalAnswer(
    view.messages,
    view.turnGroups,
  );
  return turnGroups === view.turnGroups
    ? view
    : { messages: view.messages, turnGroups };
}

function withHarnessWarningsNoFallback(
  view: ChatTranscriptView,
): ChatTranscriptView {
  const visible = omitWarningHistoryUnavailable(view.messages, view.turnGroups);
  return withHarnessWarnings(
    visible.messages === view.messages ? view : visible,
  );
}

export function toUiThinkingLevel(
  level: RemoteControlChatThinkingLevel | undefined,
): ThinkingLevel {
  if (level === undefined) return 'off';
  return level;
}

interface ComposerDraft {
  text: string;
  fileReferences: SerializedFileReference[];
  revision: number;
}

function isEmptyComposerDraft(draft: Omit<ComposerDraft, 'revision'>): boolean {
  return draft.text.trim() === '' && draft.fileReferences.length === 0;
}

export interface RemoteControlSharedChatPanelProps {
  readonly planReview?: RemoteControlChatPlanReview | null;
  readonly question?: ChatInputQuestion | null;
  readonly chatId: string;
  readonly ownerControlsEnabled?: boolean;
  readonly promptingEnabled?: boolean;
  readonly olderFormatChat?: boolean;
  readonly onCreateChat?: () => void;
  readonly lostShareId?: string | null;
  readonly renderLatestTurnAction?: (context: {
    readonly disabled: boolean;
  }) => ReactNode;
  readonly composerNotice?: ReactNode;
  readonly foldSilentRuns?: boolean;
  readonly forkContext?: ChatTranscriptProps['forkContext'];
  readonly worktreeTipContext?: OnboardingTipContext;
  readonly restoreDraft?: { readonly key: string; readonly text: string };
  readonly sendBlocked?: boolean;
  readonly draftCarryKey?: string;
  readonly startedAsChatId?: string;
  readonly firstSendAnswered?: boolean;
  readonly snapshotMessages: readonly RemoteControlChatMessage[];
  readonly snapshotHasOlderMessages?: boolean;
  readonly watchedGitHubItems?: readonly RemoteControlWatcherEntity[];
  readonly onDeleteWatcher?: import('@canopy/ui-app').DeleteBackgroundTrayWatcher;
  readonly snapshotTurnGroups?: readonly RemoteControlChatTurnGroup[];
  readonly projectName?: string;
  readonly snapshotMessagesAuthoritative?: boolean;
  readonly transcriptEpoch?: number;
  readonly turnActive?: boolean;
  readonly settingApplication?: RemoteControlChatSettingApplication;
  readonly turnSettings?: RemoteControlChatTurnSettings;
  readonly queuedMessages?: readonly RemoteControlQueuedMessage[];
  readonly waitingDelegationIds?: readonly string[];
  readonly backgroundProcesses?: readonly import('@canopy/protocol/remote-control/shell').RemoteControlBackgroundProcessEntity[];
  readonly backgroundTasks?: readonly import('@canopy/protocol/background-tasks').BackgroundTask[];
  readonly backgroundTaskActions?: import('@canopy/ui-app').BackgroundTaskHostActions;
  readonly onStopAllBackgroundWork?: () => Promise<boolean>;
  readonly backgroundWorkNotice?: ReactNode;
  readonly backgroundDelegations?: number;
  readonly inputDelivery?: readonly import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  readonly steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  readonly queueTargetReady?: boolean;
  readonly providerType?: string;
  readonly receivingContext?: AgentSentReceivingContext;
  readonly thinkingProviderHint?: string;
  readonly onSend?: (
    text: string,
    context: ChatPanelSendContext,
  ) => void | Promise<void>;
  readonly onStop?: () => void | Promise<boolean>;
  readonly onCancelQueuedMessage?: (messageId: string) => boolean;
  readonly pendingQueuedMessageIds?: ReadonlySet<string>;
  readonly onQueueReordered?: () => void;
  readonly historyLoading?: boolean;
  readonly emptyState?: ReactNode;
  readonly historyLoadingLabel?: string;
  readonly firstSendInFlight?: boolean;
  readonly worktreeSetup?: Omit<ChatTranscriptWorktreeSetup, 'projectName'>;
  readonly firstMessageHeld?: boolean;
  readonly usageLimit?: RemoteControlChatUsageLimit;
  readonly claudeConnectorAvailability?: ClaudeConnectorAvailability;
  readonly sessionId?: string;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly modelLabel?: string;
  readonly model?: string;
  readonly availableModels?: ModelCatalog;
  readonly modelLibraryScope?: 'app_advisor';
  readonly providerAvailability?: RemoteControlChatProviderAvailability;
  readonly capturedHarness?: AgentExecutionHarness;
  readonly modelHarnessLocked?: boolean;
  readonly usage?: RemoteControlChatUsage;
  readonly streamingStatus?: RemoteControlChatStreamingStatus;
  readonly onSelectModel?: (
    modelId: string,
    harness?: AgentExecutionHarness,
  ) => void | Promise<boolean>;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly inheritedPluginSelections?: RemoteControlChatTabPluginSelections;
  readonly pluginDefaultsRevision?: string;
  readonly deferredPluginPolicy?: RemoteControlPluginsPickerProps['deferredTools'];
  readonly onChangePluginSelections?: (
    selections: RemoteControlChatTabPluginSelections,
    base?: PluginsPickerSaveBase,
  ) => void | Promise<void>;
  readonly mcpSignIn?: McpSignInOnAdd;
  readonly pluginSelectionsUnavailable?: readonly CapabilityUnavailable[];
  readonly unreadPluginSelections?: RemoteControlPluginsPickerProps['unreadSelections'];
  readonly visibleStatus?: RemoteControlConnectionStatus;
  readonly fastMode?: boolean;
  readonly fastModeSupported?: boolean;
  readonly onFastModeChange?: (next: boolean) => void;
  readonly speed?: CodexSpeed;
  readonly onPlanModeCommand?: (next: boolean) => Promise<boolean>;
  readonly canUsePlanMode?: boolean;
  readonly onThinkingLevelCommand?: (next: ThinkingSetting) => void;
  readonly thinkingLevelOverride?: ThinkingLevel;
  readonly allowThinkingDefault?: boolean;
  readonly thinkingDefaultSelected?: boolean;
  readonly multiRepo?: boolean;
  readonly childRepos?: DirectoryPickerOption[];
  readonly selectedRepoId?: string;
  readonly onSelectRepo?: (repoId: string | undefined) => void;
  readonly directorySessionLocked?: boolean;
  readonly askUserInteraction?: AskUserQuestionInteraction | null;
  readonly onOpenCode?: (selection: RemoteControlCodeViewerSelection) => void;
}

export function snapshotChatMessages(
  views: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessage[] {
  return views.map(viewToRemoteControlChatMessage);
}

export function RemoteControlSharedChatPanel({
  chatId,
  ownerControlsEnabled = true,
  promptingEnabled = true,
  olderFormatChat = false,
  onCreateChat,
  lostShareId,
  renderLatestTurnAction,
  composerNotice,
  foldSilentRuns,
  forkContext,
  worktreeTipContext,
  restoreDraft,
  sendBlocked = false,
  draftCarryKey,
  startedAsChatId,
  firstSendAnswered = false,
  usageLimit,
  claudeConnectorAvailability,
  snapshotMessages,
  snapshotHasOlderMessages,
  watchedGitHubItems,
  onDeleteWatcher,
  snapshotTurnGroups,
  projectName,
  snapshotMessagesAuthoritative = true,
  transcriptEpoch = 0,
  turnActive,
  settingApplication,
  turnSettings,
  queuedMessages,
  waitingDelegationIds,
  backgroundProcesses,
  backgroundTasks: hostBackgroundTasks,
  backgroundTaskActions,
  onStopAllBackgroundWork,
  backgroundWorkNotice,
  backgroundDelegations = 0,
  inputDelivery,
  steeringCapabilities,
  queueTargetReady = true,
  providerType,
  receivingContext,
  thinkingProviderHint,
  onSend,
  onStop,
  onCancelQueuedMessage,
  pendingQueuedMessageIds,
  onQueueReordered,
  historyLoading: hostHistoryLoading = false,
  emptyState: hostEmptyState,
  historyLoadingLabel = 'Loading conversation…',
  firstSendInFlight = false,
  worktreeSetup,
  firstMessageHeld = false,
  sessionId,
  workspaceLocalId,
  worktreeLocalId,
  modelLabel,
  model,
  availableModels,
  modelLibraryScope,
  providerAvailability,
  capturedHarness,
  modelHarnessLocked,
  usage,
  streamingStatus,
  onSelectModel,
  pluginSelections,
  inheritedPluginSelections,
  pluginDefaultsRevision,
  onChangePluginSelections,
  deferredPluginPolicy,
  mcpSignIn,
  pluginSelectionsUnavailable,
  unreadPluginSelections,
  visibleStatus = 'active',
  fastMode,
  fastModeSupported,
  onFastModeChange,
  speed,
  planReview,
  question,
  onPlanModeCommand,
  canUsePlanMode = true,
  onThinkingLevelCommand,
  thinkingLevelOverride,
  allowThinkingDefault = false,
  thinkingDefaultSelected = false,
  multiRepo,
  childRepos,
  selectedRepoId,
  onSelectRepo,
  directorySessionLocked,
  askUserInteraction,
  onOpenCode,
}: RemoteControlSharedChatPanelProps): JSX.Element {
  const planModeHintStore = usePlanModeHintStore();
  const gitHubStarPromptStore = useGitHubStarPromptStore();
  const capabilities = useWorkspaceCapabilities(workspaceLocalId ?? '');
  const queuedHeldOn = useQueuedHeldOn();
  const chatWatchers = useMemo(
    () =>
      capabilities.chatWatchers === true
        ? remoteControlBackgroundTrayWatchers(watchedGitHubItems, {
            projectId: workspaceLocalId ?? '',
            worktreeId: worktreeLocalId ?? '',
            chatId,
          })
        : [],
    [
      capabilities.chatWatchers,
      watchedGitHubItems,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
    ],
  );
  const client = useCanopyClient();
  const visualsEnabled = capabilities.chatVisuals === true;
  const visualHost = useDirectChatVisualHost(
    client,
    visualsEnabled,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  );
  const waitingDelegationIdsKey = (waitingDelegationIds ?? []).join('\n');
  const backgroundTasks = useMemo(
    () =>
      hostBackgroundTasks === undefined || hostBackgroundTasks.length === 0
        ? (backgroundProcesses ?? []).map(remoteControlBackgroundProcessToTask)
        : [
            ...hostBackgroundTasks,
            ...(backgroundProcesses ?? []).map(
              remoteControlBackgroundProcessToTask,
            ),
          ],
    [backgroundProcesses, hostBackgroundTasks],
  );
  const liveDelegationCards = useLiveDelegationCards(chatId);
  const delegationMessages = useMemo(
    () =>
      liveDelegationCards.length === 0
        ? snapshotMessages
        : [...snapshotMessages, ...liveDelegationCards],
    [snapshotMessages, liveDelegationCards],
  );
  const delegationIdsKey = managedDelegationIdsKey(delegationMessages);
  const cloudDelegations = useCloudManagedDelegations({
    chatId,
    enabled: capabilities.delegationStop === true,
    delegationIdsKey,
    changeKey: `${delegationIdsKey}\u0000${turnActive === true ? 'turn' : ''}`,
    parentActive: turnActive === true,
  });
  const currentMessages = useMemo(
    () =>
      withCurrentDelegations(delegationMessages, cloudDelegations.snapshots),
    [delegationMessages, cloudDelegations.snapshots],
  );
  const backgroundAgents = useMemo(
    () =>
      remoteControlBackgroundTrayAgents(currentMessages, backgroundTasks, {
        canStopDelegates: cloudDelegations.stop !== undefined,
      }),
    [currentMessages, backgroundTasks, cloudDelegations.stop],
  );
  const stopCloudDelegation = cloudDelegations.stop;
  const onStopTrayAgent = useMemo(
    () =>
      stopCloudDelegation === undefined
        ? undefined
        : (agent: BackgroundTrayAgent): Promise<boolean> =>
            agent.kind === 'delegate' && agent.target?.kind === 'managed'
              ? stopCloudDelegation(agent.target.id)
              : Promise.resolve(false),
    [stopCloudDelegation],
  );
  const unlistedDelegations = Math.max(
    0,
    backgroundDelegations -
      backgroundAgents.filter((agent) => agent.kind === 'delegate').length,
  );
  const pipelineRunHost = usePipelineRunReceiptHost();
  const knownRuns = useMemo(
    () =>
      remoteControlBackgroundTrayRuns(
        snapshotMessages,
        pipelineRunHost,
        capabilities.watchedGitHubItems === true
          ? watchedGitHubItems
          : undefined,
        {
          projectId: workspaceLocalId ?? '',
          worktreeId: worktreeLocalId ?? '',
          chatId,
        },
      ),
    [
      pipelineRunHost,
      snapshotMessages,
      watchedGitHubItems,
      capabilities.watchedGitHubItems,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
    ],
  );
  const githubUrls = knownRuns.githubUrls;
  const openGitHubRun = useCallback(
    (runKey: string): void => {
      const url = githubUrls[runKey];
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    },
    [githubUrls],
  );
  const [runMemory, setRunMemory] = useState(EMPTY_RUN_MEMORY);
  const runMemoryKey = (runKey: string): string => `${chatId}\0${runKey}`;
  const liveKnownRunsKey = knownRuns.runs
    .filter((run) => !isFinishedTrayRun(run.status))
    .map((run) => `${chatId}\0${run.id}`)
    .join('\n');
  const unseenLive =
    liveKnownRunsKey === ''
      ? []
      : liveKnownRunsKey.split('\n').filter((key) => !runMemory.seen.has(key));
  if (unseenLive.length > 0) {
    const seen = new Set(runMemory.seen);
    for (const key of unseenLive) seen.add(key);
    setRunMemory({ ...runMemory, seen });
  }
  const backgroundRuns = knownRuns.runs.filter(
    (run) =>
      run.kind === 'github-pr' ||
      !isFinishedTrayRun(run.status) ||
      (runMemory.seen.has(runMemoryKey(run.id)) &&
        !runMemory.dismissed.has(runMemoryKey(run.id))),
  );
  const dismissRun = useCallback(
    (runKey: string): void =>
      setRunMemory((memory) => ({
        ...memory,
        dismissed: new Set(memory.dismissed).add(`${chatId}\0${runKey}`),
      })),
    [chatId],
  );
  const liveRunKeysKey = backgroundRuns
    .filter((run) => !isFinishedTrayRun(run.status))
    .map((run) => run.id)
    .join('\n');
  const liveRunKeys = useMemo(
    (): ReadonlySet<string> | undefined =>
      liveRunKeysKey ? new Set(liveRunKeysKey.split('\n')) : undefined,
    [liveRunKeysKey],
  );
  const onCancelRun = pipelineRunHost?.actions.onCancel;
  const runExecutionIds = knownRuns.executionIds;
  const stopRun = useMemo(
    () =>
      onCancelRun === undefined
        ? undefined
        : (runKey: string): void => {
            const executionId = runExecutionIds[runKey];
            if (executionId !== undefined) onCancelRun(executionId);
          },
    [onCancelRun, runExecutionIds],
  );
  const { onOpenSubagentChat } = useSubagentChatActions();
  const stableWaitingDelegationIds = useMemo(
    (): readonly string[] =>
      waitingDelegationIdsKey ? waitingDelegationIdsKey.split('\n') : [],
    [waitingDelegationIdsKey],
  );
  const brand = useBrandOptional();
  const appIcon = useMemo(
    () =>
      brand ? (
        <BrandLogo brand={brand} size={14} aria-hidden={true} />
      ) : undefined,
    [brand],
  );
  const directClient = useDirectComposerClient();
  const directAttachments =
    directClient !== null &&
    workspaceLocalId !== undefined &&
    !isCloudLocalId(workspaceLocalId) &&
    capabilities.chatAttachments === true;
  const cloudAttachmentChatId =
    workspaceLocalId !== undefined &&
    isCloudLocalId(workspaceLocalId) &&
    isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const attachmentAssetContext = useMemo(
    () => ({
      client,
      chatId,
      workspaceLocalId,
      worktreeLocalId,
      cloudAttachmentChatId,
    }),
    [client, chatId, workspaceLocalId, worktreeLocalId, cloudAttachmentChatId],
  );
  const fileLinkGeneration = useRef(0);
  const attachmentsEnabled =
    ownerControlsEnabled &&
    capabilities.chatAttachments === true &&
    queueTargetReady &&
    (cloudAttachmentChatId !== undefined || directAttachments);
  const downloadDeliverable = useCallback<DeliverableInteraction['onDownload']>(
    (deliverable): void => {
      if (cloudAttachmentChatId === undefined) return;
      downloadCloudDeliverable({
        chatId: cloudAttachmentChatId,
        deliverableId: deliverable.deliverableId,
      });
    },
    [cloudAttachmentChatId],
  );
  const openDeliverable = useCallback<DeliverableInteraction['onOpen']>(
    (deliverable): void => {
      if (
        cloudAttachmentChatId === undefined ||
        workspaceLocalId === undefined ||
        worktreeLocalId === undefined ||
        onOpenCode === undefined
      ) {
        return;
      }
      const relativePath = buildDeliverableLocator({
        chatId: cloudAttachmentChatId,
        deliverableId: deliverable.deliverableId,
        filename: deliverable.filename,
      });
      onOpenCode({
        kind: 'file',
        title: deliverable.filename,
        request: {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          fileRootLocalId: cloudSandboxFileRootId(
            worktreeLocalId,
            cloudAttachmentChatId,
          ),
          relativePath,
        },
      });
    },
    [cloudAttachmentChatId, onOpenCode, workspaceLocalId, worktreeLocalId],
  );
  const deliverableInteraction = useMemo<DeliverableInteraction | null>(
    () =>
      capabilities.chatDeliverables === true &&
      cloudAttachmentChatId !== undefined &&
      workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      onOpenCode !== undefined
        ? { onDownload: downloadDeliverable, onOpen: openDeliverable }
        : null,
    [
      capabilities.chatDeliverables,
      cloudAttachmentChatId,
      downloadDeliverable,
      onOpenCode,
      openDeliverable,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  const openAttachment = useCallback<
    NonNullable<ChatMessageAttachmentInteraction['onOpen']>
  >(
    (attachment): void => {
      if (
        cloudAttachmentChatId === undefined ||
        workspaceLocalId === undefined ||
        worktreeLocalId === undefined ||
        onOpenCode === undefined
      ) {
        return;
      }
      onOpenCode({
        kind: 'file',
        title: attachment.filename,
        mediaType: attachment.mediaType,
        request: {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          fileRootLocalId: cloudChatAttachmentsFileRootId(
            worktreeLocalId,
            cloudAttachmentChatId,
          ),
          relativePath: cloudChatAttachmentRelativePath(
            attachment.attachmentId,
            attachment.filename,
          ),
        },
      });
    },
    [cloudAttachmentChatId, onOpenCode, workspaceLocalId, worktreeLocalId],
  );
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const downloadAttachment = useCallback<
    ChatMessageAttachmentInteraction['onDownload']
  >(
    async (attachment): Promise<void> => {
      if (cloudAttachmentChatId === undefined) {
        throw new Error('Attachment chat is unavailable');
      }
      await downloadCloudAttachment({
        chatId: cloudAttachmentChatId,
        attachmentId: attachment.attachmentId,
        filename: attachment.filename,
        webCore,
      });
    },
    [cloudAttachmentChatId, webCore],
  );
  const attachmentImageSrc = useCloudAttachmentImageSrc(
    cloudAttachmentChatId,
    webCore,
  );
  const attachmentInteraction =
    useMemo<ChatMessageAttachmentInteraction | null>(
      () =>
        capabilities.chatAttachments === true &&
        cloudAttachmentChatId !== undefined
          ? {
              downloadContext: attachmentAssetContext,
              ...(workspaceLocalId !== undefined &&
              worktreeLocalId !== undefined &&
              onOpenCode !== undefined
                ? { onOpen: openAttachment }
                : {}),
              onDownload: downloadAttachment,
              imageSrc: attachmentImageSrc,
            }
          : null,
      [
        attachmentImageSrc,
        capabilities.chatAttachments,
        attachmentAssetContext,
        cloudAttachmentChatId,
        downloadAttachment,
        onOpenCode,
        openAttachment,
        workspaceLocalId,
        worktreeLocalId,
      ],
    );

  const currentFileLinkContext = useRef<object | null>(null);
  const latestOnOpenCode = useRef(onOpenCode);
  useLayoutEffect(() => {
    latestOnOpenCode.current = onOpenCode;
  }, [onOpenCode]);
  useLayoutEffect(() => {
    const context = {
      chatId,
      client,
      cloudAttachmentChatId,
      workspaceLocalId,
      worktreeLocalId,
    };
    currentFileLinkContext.current = context;
    return () => {
      if (currentFileLinkContext.current === context) {
        currentFileLinkContext.current = null;
      }
    };
  }, [
    chatId,
    client,
    cloudAttachmentChatId,
    workspaceLocalId,
    worktreeLocalId,
  ]);
  const canOpenCode = onOpenCode !== undefined;
  const turnFiles = useMemo(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      capabilities.fileSystemAccess === 'none'
    )
      return undefined;
    let rootsPromise: Promise<RemoteControlFileRoot[]> | undefined;
    return {
      collect: collectRemoteControlTurnFiles,
      filesByTurn: Object.fromEntries(
        (snapshotTurnGroups ?? []).map((group) => [
          group.userMessageId,
          group.files ?? [],
        ]),
      ),
      resolve: async (file: TurnFileRecord) => {
        if (
          file.target &&
          (file.target.projectId !== workspaceLocalId ||
            file.target.worktreeId !== worktreeLocalId)
        )
          return null;
        const resolution =
          file.state === 'ready' && !file.removed
            ? await fileLinkTargetOrNull(
                client.query('file.resolveLink', {
                  projectId: workspaceLocalId,
                  worktreeId: worktreeLocalId,
                  href: turnFileHref(file.path),
                  ...(cloudAttachmentChatId !== undefined
                    ? { chatId: cloudAttachmentChatId }
                    : {}),
                }),
              )
            : null;
        const roots = await (rootsPromise ??= client
          .query('file.roots', {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
          })
          .catch((error: unknown) => {
            rootsPromise = undefined;
            throw error;
          }));
        const lexical = locateTurnFilePath(
          file.path,
          roots.map((root) => ({
            id: root.fileRootLocalId,
            absolutePath: root.absolutePath,
          })),
        );
        const root = roots.find(
          (entry) => entry.fileRootLocalId === resolution?.fileRootLocalId,
        );
        const insensitive = /^(?:[a-z]:\/|\/\/)/i.test(
          root?.absolutePath ?? '',
        );
        const identity =
          lexical?.identity ??
          (resolution
            ? `${resolution.fileRootLocalId}:${insensitive ? resolution.relativePath.toLowerCase() : resolution.relativePath}`
            : undefined);
        return identity
          ? {
              identity,
              exists: resolution !== null,
              projectName: projectName ?? worktreeTipContext?.projectName,
            }
          : null;
      },
    };
  }, [
    workspaceLocalId,
    worktreeLocalId,
    capabilities.fileSystemAccess,
    snapshotTurnGroups,
    client,
    cloudAttachmentChatId,
    projectName,
    worktreeTipContext?.projectName,
  ]);
  const fileLinkInteraction = useMemo<TranscriptFileLinkInteraction>(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      capabilities.fileSystemAccess === 'none' ||
      !canOpenCode
    ) {
      return {};
    }
    return {
      turnFiles,
      ...(!isCloudLocalId(workspaceLocalId) && !cloudAttachmentChatId
        ? {
            previewScope: {
              projectId: workspaceLocalId,
              worktreeId: worktreeLocalId,
              chatId,
            },
          }
        : {}),
      openFileLink: async (
        href: string,
        location?: FileLinkLineLocation,
      ): Promise<boolean> => {
        const generation = ++fileLinkGeneration.current;
        const requestContext = currentFileLinkContext.current;
        const resolution = await client.query('file.resolveLink', {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          href,
          ...(cloudAttachmentChatId !== undefined
            ? { chatId: cloudAttachmentChatId }
            : {}),
        });
        const openCode = latestOnOpenCode.current;
        if (
          generation !== fileLinkGeneration.current ||
          requestContext === null ||
          currentFileLinkContext.current !== requestContext
        ) {
          throw new DOMException('File link opening canceled', 'AbortError');
        }
        if (resolution === null || openCode === undefined) return false;
        openCode({
          kind: 'file',
          ...(location === undefined ? {} : { reveal: location }),
          title:
            resolution.relativePath.split('/').pop() ?? resolution.relativePath,
          request: {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
            fileRootLocalId: resolution.fileRootLocalId,
            relativePath: resolution.relativePath,
          },
        });
        return true;
      },
    };
  }, [
    canOpenCode,
    turnFiles,
    capabilities.fileSystemAccess,
    client,
    cloudAttachmentChatId,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  ]);

  const recoveryTargetKey = JSON.stringify([
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  ]);
  const draftKeyOf = useChatDraftKey();
  const draftKey = draftKeyOf(chatId);
  const startedAsDraftKey =
    startedAsChatId === undefined ? undefined : draftKeyOf(startedAsChatId);
  const openingDraft = (
    movedFrom = startedAsDraftKey,
    shown?: ComposerDraft,
  ): Omit<ComposerDraft, 'revision'> => {
    const saved = chatDraftText(draftKey, movedFrom, shown);
    const carried =
      draftCarryKey === undefined
        ? undefined
        : carriedComposerDrafts.get(draftCarryKey);
    return carried !== undefined && isEmptyComposerDraft(saved)
      ? carried
      : saved;
  };
  const [composerDraft, setComposerDraft] = useState<ComposerDraft>(() => ({
    ...openingDraft(),
    revision:
      composerRecoveries.get(client)?.draftRevisions.get(recoveryTargetKey) ??
      0,
  }));
  const recoveryRegistry = useMemo(() => {
    const existing = composerRecoveries.get(client);
    if (existing) return existing;
    const store = createComposerRecoveryStore<
      WebComposerRecoveryValue,
      WebComposerRecoveryInputs
    >();
    const registry = {
      store,
      targets: new Map<string, string>(),
      draftRevisions: new Map<string, number>(),
    };
    composerRecoveries.set(client, registry);
    return registry;
  }, [client]);
  const recoveryStore = recoveryRegistry.store;
  useLayoutEffect(() => {
    recoveryRegistry.draftRevisions.set(
      recoveryTargetKey,
      composerDraft.revision,
    );
  }, [composerDraft.revision, recoveryRegistry, recoveryTargetKey]);
  const chatStoreApi = useChatStoreApi();
  useEffect(() => {
    recoveryRegistry.targets.set(chatId, recoveryTargetKey);
    return chatStoreApi.subscribe((state, previous) => {
      for (const [id, key] of recoveryRegistry.targets) {
        if (previous.threads[id] && !state.threads[id]) {
          recoveryRegistry.store.forget(key);
          recoveryRegistry.draftRevisions.delete(key);
          recoveryRegistry.targets.delete(id);
        }
      }
    });
  }, [chatId, chatStoreApi, recoveryRegistry, recoveryTargetKey]);
  const pendingRecovery = useSyncExternalStore(
    recoveryStore.subscribe,
    useCallback(
      () => recoveryStore.get(recoveryTargetKey),
      [recoveryStore, recoveryTargetKey],
    ),
    () => undefined,
  );
  const recoveryMessages = useChatStore((state) =>
    pendingRecovery ? state.threads[chatId]?.messages : undefined,
  );
  const sendRefusedUserMessageIds = useSyncExternalStore(
    conversationV2SendRefusals.subscribe,
    useCallback(
      () => conversationV2SendRefusals.refusedUserMessageIds(chatId),
      [chatId],
    ),
    () => conversationV2SendRefusals.refusedUserMessageIds(chatId),
  );
  const recoveryTranscript = useMemo(
    () =>
      withRefusedSends(
        recoveryMessages
          ? composerRecoveryRemoteControlTranscript(recoveryMessages)
          : null,
        sendRefusedUserMessageIds,
      ),
    [recoveryMessages, sendRefusedUserMessageIds],
  );
  const refusedUserMessageIds = useMemo(
    () => [
      ...(recoveryMessages?.flatMap((message) => {
        const id = composerRefusedUserMessageId(message);
        return id ? [id] : [];
      }) ?? []),
      ...sendRefusedUserMessageIds,
    ],
    [recoveryMessages, sendRefusedUserMessageIds],
  );
  const succeededUserMessageIds = useMemo(
    () =>
      recoveryMessages?.flatMap((message) => {
        if (
          message.status !== 'complete' ||
          !message.messageId.endsWith(':turn-timer')
        )
          return [];
        const completed = message.parts?.some(
          (part) =>
            part.kind === 'turn_timer' &&
            typeof part.data === 'object' &&
            part.data !== null &&
            'completedAt' in part.data &&
            typeof part.data.completedAt === 'number' &&
            (!('endReason' in part.data) || part.data.endReason === undefined),
        );
        return completed
          ? [message.messageId.slice(0, -':turn-timer'.length)]
          : [];
      }) ?? [],
    [recoveryMessages],
  );
  const setComposerText = useCallback((value: string): void => {
    setComposerDraft((current) =>
      current.text === value
        ? current
        : { ...current, text: value, revision: current.revision + 1 },
    );
  }, []);
  const setComposerFileReferences = useCallback(
    (fileReferences: SerializedFileReference[]): void => {
      setComposerDraft((current) =>
        fileReferencesMatch(current.fileReferences, fileReferences)
          ? current
          : {
              ...current,
              fileReferences,
              revision: current.revision + 1,
            },
      );
    },
    [],
  );
  const [openDraftKey, setOpenDraftKey] = useState(draftKey);
  const [composerGeneration, setComposerGeneration] = useState(0);
  const composerKey = String(composerGeneration);
  const currentComposerKeyRef = useRef(composerKey);
  useLayoutEffect(() => {
    currentComposerKeyRef.current = composerKey;
  }, [composerKey]);
  if (draftKey !== openDraftKey) {
    setOpenDraftKey(draftKey);
    const continuesComposer =
      draftBroughtBackFrom(openDraftKey) === draftKey ||
      (openDraftKey === startedAsDraftKey &&
        (draftCarryKey === undefined || draftCarryKey === startedAsDraftKey));
    const opened = continuesComposer
      ? openingDraft(openDraftKey, composerDraft)
      : openingDraft();
    if (
      !continuesComposer ||
      opened.text !== composerDraft.text ||
      chatDraftFiles(draftKey).length > 0
    ) {
      setComposerGeneration(composerGeneration + 1);
      setComposerDraft({ ...opened, revision: composerDraft.revision + 1 });
    }
  }
  useEffect(() => {
    if (draftCarryKey === undefined) return;
    if (isEmptyComposerDraft(composerDraft)) {
      carriedComposerDrafts.delete(draftCarryKey);
    } else {
      carriedComposerDrafts.set(draftCarryKey, {
        text: composerDraft.text,
        fileReferences: composerDraft.fileReferences,
      });
    }
  }, [composerDraft, draftCarryKey]);
  const shownDraftKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = shownDraftKeyRef.current;
    shownDraftKeyRef.current = draftKey;
    if (previous !== null && draftBroughtBackFrom(previous) === draftKey)
      sendDraftBack(previous);
    if (startedAsDraftKey === undefined || startedAsDraftKey === draftKey)
      return undefined;
    if (previous !== draftKey) {
      if (
        !firstSendAnswered &&
        previous !== null &&
        previous !== startedAsDraftKey
      )
        noteDraftBroughtBack(startedAsDraftKey, draftKey);
      moveChatDraft(startedAsDraftKey, draftKey);
    }
    const bringBack = (): void =>
      bringBackChatDraft(startedAsDraftKey, draftKey, firstSendAnswered);
    bringBack();
    const stopSends = onReturnedSend(bringBack);
    const stopFiles = onReturnedFiles(bringBack);
    return (): void => {
      stopSends();
      stopFiles();
    };
  }, [draftKey, firstSendAnswered, startedAsDraftKey]);
  useEffect(() => {
    saveChatDraft(draftKey, {
      text: composerDraft.text,
      fileReferences: composerDraft.fileReferences,
    });
  }, [composerDraft, draftKey]);
  const stagedChatRef = useRef<string | null>(null);
  const stagedFocusFrameRef = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (stagedFocusFrameRef.current !== undefined)
        cancelAnimationFrame(stagedFocusFrameRef.current);
    },
    [chatId],
  );
  const tryItToast = useOptionalRemoteControlToastStore();
  const modChat = useMemo(
    () =>
      workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      !chatId.startsWith('cloud:')
        ? { projectId: workspaceLocalId, worktreeId: worktreeLocalId, chatId }
        : null,
    [workspaceLocalId, worktreeLocalId, chatId],
  );
  const { logs: modLogs } = useClaudeModSurface(modChat);
  const modBandKinds = useClaudeModBandKinds(modChat);
  const [composerAttachmentsPending, setComposerAttachmentsPending] =
    useState(false);
  useClaudeModSurfaceToasts(modChat, (toast) =>
    tryItToast?.add({
      type: 'info',
      message: `${toast.plugin}: ${toast.text}`,
      blockMessageFromReplay: true,
    }),
  );
  useEffect(() => {
    const draft = takeGuestDraft(CHAT_SHELL_SESSION_ID, {
      kind: 'chat',
      chatId,
    });
    if (!draft) return;
    if (draft.tryItLaunch?.intent === 'stage-draft') {
      stagedChatRef.current = chatId;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setComposerDraft((current) => {
      const appended =
        draft.tryItLaunch?.intent === 'stage-draft' &&
        (current.text.trim().length > 0 || current.fileReferences.length > 0) &&
        (current.text !== draft.text ||
          JSON.stringify(current.fileReferences) !==
            JSON.stringify(draft.fileReferences))
          ? draft.tryItLaunch.editorAccepted
            ? current
            : serializeEditorValue(
                appendDraftText(
                  buildEditorValueFromMessage(
                    current.text,
                    current.fileReferences,
                  ),
                  draft.text,
                ),
              )
          : draft;
      return {
        text: appended.text,
        fileReferences: [...appended.fileReferences],
        revision: current.revision + 1,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (stagedChatRef.current !== chatId || composerDraft.revision === 0)
      return;
    const saved = peekGuestDraft(CHAT_SHELL_SESSION_ID);
    if (saved?.target.kind === 'chat' && saved.target.chatId === chatId) {
      writeGuestDraft(CHAT_SHELL_SESSION_ID, {
        ...saved,
        text: composerDraft.text,
        fileReferences: composerDraft.fileReferences,
      });
    }
  }, [chatId, composerDraft]);

  const acceptStagedDraft = useCallback(
    (
      snapshot: { text: string; fileReferences: SerializedFileReference[] },
      focus: () => void,
    ): void => {
      if (
        stagedChatRef.current !== chatId ||
        composerDraft.revision === 0 ||
        snapshot.text !== composerDraft.text
      )
        return;
      const saved = peekGuestDraft(CHAT_SHELL_SESSION_ID);
      const launch = saved?.tryItLaunch;
      if (
        !saved ||
        saved.target.kind !== 'chat' ||
        saved.target.chatId !== chatId ||
        !launch ||
        launch.editorAccepted
      )
        return;
      if (
        !writeGuestDraft(CHAT_SHELL_SESSION_ID, {
          ...saved,
          text: snapshot.text,
          fileReferences: snapshot.fileReferences,
          tryItLaunch: { ...launch, editorAccepted: true },
        })
      )
        return;
      stagedFocusFrameRef.current = requestAnimationFrame(() => {
        stagedFocusFrameRef.current = undefined;
        focus();
      });
      settleTryItLaunch(launch, 'completed');
      if (launch.capabilityName)
        tryItToast?.add({
          type: 'success',
          message: tryItStagedMessage(launch.capabilityName),
        });
    },
    [chatId, composerDraft, tryItToast],
  );

  const restoredDraftKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!restoreDraft || restoredDraftKeyRef.current === restoreDraft.key)
      return;
    restoredDraftKeyRef.current = restoreDraft.key;
    setComposerDraft((current) =>
      current.text.trim() !== ''
        ? current
        : {
            text: restoreDraft.text,
            fileReferences: [],
            revision: current.revision + 1,
          },
    );
  }, [restoreDraft]);

  const snapshotHasWarningHistoryFallback = snapshotMessages.some(
    isWarningHistoryUnavailable,
  );
  const searchCloudFileMentions = useCloudFileMentionSearch({
    client,
    enabled: workspaceLocalId !== undefined && isCloudLocalId(workspaceLocalId),
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  });
  const [warningFallbackState, setWarningFallbackState] = useState<{
    client: typeof client;
    visibilityByChat: Record<string, boolean>;
  }>(() => ({
    client,
    visibilityByChat: {
      [chatId]:
        !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback,
    },
  }));
  let warningFallbackVisible =
    warningFallbackState.visibilityByChat[chatId] ?? true;
  if (warningFallbackState.client !== client) {
    warningFallbackVisible =
      !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: { [chatId]: warningFallbackVisible },
    });
  } else if (warningFallbackState.visibilityByChat[chatId] === undefined) {
    warningFallbackVisible =
      !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: {
        ...warningFallbackState.visibilityByChat,
        [chatId]: warningFallbackVisible,
      },
    });
  } else if (
    snapshotMessagesAuthoritative &&
    warningFallbackVisible !== snapshotHasWarningHistoryFallback
  ) {
    warningFallbackVisible = snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: {
        ...warningFallbackState.visibilityByChat,
        [chatId]: warningFallbackVisible,
      },
    });
  }
  useRetainChatThread(chatId);
  const hydrate = useChatStore((state) => state.hydrate);
  const getResidencyGeneration = useChatStore(
    (state) => state.getResidencyGeneration,
  );
  const setPlanMode = useChatStore((state) => state.setPlanMode);
  const pendingPlanMutations = useRef(new Map<string, symbol>());
  const paneVisible = useContext(ChatThreadVisibleContext);
  const webCoreThread = useCloudChatLive(chatId, paneVisible, {
    workspaceLocalId,
    worktreeLocalId,
  });
  const paired = usePairedChatThread(chatId, paneVisible);
  const cloudThread = webCoreThread ?? paired.thread;
  const historyLoading = hostHistoryLoading || paired.loading;
  const shellTurnActive = paired.listed ? undefined : turnActive;
  const hostTurnActive = useRef<{ chatId: string; active: boolean } | null>(
    null,
  );

  const historyPage = useRef<{
    chatId: string;
    transcriptEpoch: number;
    cursor: string | null;
    loading: boolean;
  }>({
    chatId,
    transcriptEpoch,
    cursor: CLOUD_CHAT_HISTORY_FIRST_CURSOR,
    loading: false,
  });
  useEffect(() => {
    historyPage.current = {
      chatId,
      transcriptEpoch,
      cursor: CLOUD_CHAT_HISTORY_FIRST_CURSOR,
      loading: false,
    };
  }, [chatId, transcriptEpoch]);

  const recoveryRead = useRef<{ chatId: string; token: number } | null>(null);
  useEffect(() => {
    if (!paneVisible || !chatId?.startsWith('cloud:') || cloudThread !== null)
      return;
    if (chatStoreApi.getState().threads[chatId]?.historyIncomplete === true) {
      markCloudHistoryRecoveryNeeded(chatStoreApi, chatId);
    }
    const token = beginCloudHistoryRecovery(chatStoreApi, chatId);
    if (token === undefined) return;
    recoveryRead.current = { chatId, token };
    const residencyGeneration = getResidencyGeneration(chatId);
    const requested = { chatId, generation: transcriptEpoch };
    client
      .query('chat.history', { chatId, scope: 'worktree', before: null })
      .then(
        (chunk) => {
          if (!isCloudHistoryRecoveryCurrent(chatStoreApi, chatId, token))
            return;
          const page = historyPage.current;
          const landed = isTranscriptPageForCurrentWindow(requested, {
            chatId: page.chatId,
            generation: page.transcriptEpoch,
          });
          settleCloudHistoryRecovery(chatStoreApi, chatId, token, landed);
          if (!landed) return;
          hydrate(chatId, chunk.messages, {
            residencyGeneration,
            hasOlderMessages: chunk.nextCursor != null,
          });
          page.cursor = chunk.nextCursor;
        },
        (): void => {
          settleCloudHistoryRecovery(chatStoreApi, chatId, token, false);
        },
      );
  }, [
    chatStoreApi,
    client,
    chatId,
    cloudThread,
    getResidencyGeneration,
    hydrate,
    paneVisible,
    transcriptEpoch,
  ]);
  useEffect(
    () => (): void => {
      const read = recoveryRead.current;
      if (read?.chatId !== chatId) return;
      recoveryRead.current = null;
      settleCloudHistoryRecovery(chatStoreApi, read.chatId, read.token, false);
    },
    [chatStoreApi, chatId],
  );

  useEffect(() => {
    if (!chatId) return;
    let appliedEpochs = appliedTranscriptEpochsByClient.get(client);
    if (appliedEpochs === undefined) {
      appliedEpochs = new Map();
      appliedTranscriptEpochsByClient.set(client, appliedEpochs);
    }
    const previousEpoch = appliedEpochs.get(chatId) ?? 0;
    const replaceMessages = previousEpoch !== transcriptEpoch;
    appliedEpochs.set(chatId, transcriptEpoch);
    const turnEnded =
      cloudThread !== null &&
      shellTurnActive === false &&
      hostTurnActive.current?.chatId === chatId &&
      hostTurnActive.current.active;
    if (shellTurnActive !== undefined)
      hostTurnActive.current = { chatId, active: shellTurnActive };
    hydrate(chatId, snapshotMessages, {
      replaceMessages,
      hasOlderMessages:
        cloudThread === null ? snapshotHasOlderMessages : undefined,
      ...(turnEnded ? { status: 'idle' as const } : {}),
      turnActive: shellTurnActive,
      queuedMessages,
      waitingDelegationIds: stableWaitingDelegationIds,
      inputDelivery,
      steeringCapabilities,
      ...(queueTargetReady && workspaceLocalId && worktreeLocalId
        ? {
            route: {
              scope: 'worktree',
              workspaceLocalId,
              worktreeLocalId,
            },
          }
        : {}),
    });
  }, [
    client,
    chatId,
    cloudThread,
    snapshotMessages,
    snapshotHasOlderMessages,
    transcriptEpoch,
    shellTurnActive,
    queuedMessages,
    stableWaitingDelegationIds,
    inputDelivery,
    steeringCapabilities,
    queueTargetReady,
    workspaceLocalId,
    worktreeLocalId,
    hydrate,
    paneVisible,
  ]);

  const loadOlder = async (): Promise<void> => {
    if (cloudThread !== null) return cloudThread.loadOlder();
    if (!chatId?.startsWith('cloud:')) return;
    const page = historyPage.current;
    if (page.loading || page.cursor === null) return;
    const requestedIdentity = {
      chatId: page.chatId,
      generation: transcriptEpoch,
    };
    const residencyGeneration = getResidencyGeneration(chatId);
    page.loading = true;
    try {
      const chunk = await client.query('chat.history', {
        chatId,
        scope: 'worktree',
        before: page.cursor,
      });
      const currentIdentity =
        historyPage.current === page
          ? { chatId: page.chatId, generation: page.transcriptEpoch }
          : undefined;
      if (!isTranscriptPageForCurrentWindow(requestedIdentity, currentIdentity))
        return;
      hydrate(chatId, chunk.messages, {
        residencyGeneration,
        hasOlderMessages: chunk.nextCursor != null,
      });
      page.cursor = chunk.nextCursor;
    } finally {
      page.loading = false;
    }
  };

  useEffect(() => {
    if (chatId) client.activateChat?.(chatId);
  }, [client, chatId]);

  const seedTabSettings = useChatStore((state) => state.seedTabSettings);
  const setThinkingLevel = useChatStore((state) => state.setThinkingLevel);
  const settingsSeedState = useRef<{ client: unknown; ids: Set<string> }>({
    client: null,
    ids: new Set(),
  });
  useEffect(() => {
    if (settingsSeedState.current.client !== client) {
      settingsSeedState.current = { client, ids: new Set() };
    }
    if (!chatId || settingsSeedState.current.ids.has(chatId)) {
      return;
    }
    settingsSeedState.current.ids.add(chatId);
    void client
      .query('chat.getTabSettings', { chatId })
      .then((settings) => {
        if (settings) {
          seedTabSettings(chatId, settings, { ifAbsent: true });
        }
      })
      .catch(() => {});
  }, [client, chatId, seedTabSettings]);

  const transcriptHasMessages = useChatStore(
    (state) => (state.threads[chatId]?.messages.length ?? 0) > 0,
  );
  const worktreeSetupPhase = worktreeSetup?.phase;
  const firstTurnHeldForSetup = useChatStore((state) => {
    const thread = state.threads[chatId];
    if (
      thread === undefined ||
      worktreeSetupPhase !== 'git-pending' ||
      thread.turnGroups.length !== 1
    )
      return false;
    return isFirstTurnHeldForSetup(
      thread.turnGroups,
      Object.fromEntries(
        thread.messages.map((message) => [message.messageId, message]),
      ),
      worktreeSetupPhase,
    );
  });
  const worktreeTipTranscript = useChatStore(
    (state): 'loading' | 'empty' | 'used' => {
      const thread = state.threads[chatId];
      return onboardingTipTranscript(
        thread?.messages.filter((message) => !isOptimisticMessage(message)),
        thread !== undefined &&
          !historyLoading &&
          snapshotMessagesAuthoritative,
      );
    },
  );
  const noteOnboardingTurnSent = useOnboardingTipsStore(
    (state) => state.noteTurnSent,
  );
  const transcriptWorktreeSetup = useMemo(
    (): ChatTranscriptWorktreeSetup | undefined =>
      worktreeSetup === undefined
        ? undefined
        : {
            ...worktreeSetup,
            ...(projectName === undefined ? {} : { projectName }),
          },
    [worktreeSetup, projectName],
  );
  const [mountedAtMs] = useState(() => Date.now());
  const setupCreatedAt = worktreeSetup?.createdAt;
  const setupCreatedAtMs =
    typeof setupCreatedAt === 'string'
      ? Date.parse(setupCreatedAt)
      : setupCreatedAt;
  const firstSendQueuedAtMs = queuedMessages?.find(
    (message) => message.enqueuedAtMs > 0,
  )?.enqueuedAtMs;
  const setupOriginMs =
    setupCreatedAtMs !== undefined && Number.isFinite(setupCreatedAtMs)
      ? setupCreatedAtMs
      : firstSendQueuedAtMs;
  const firstSendStartingStatus = resolveTurnStartingStatus({
    starting: firstSendInFlight && !transcriptHasMessages,
    worktreeSetupPhase: worktreeSetup?.phase,
    worktreeCreatedAt: worktreeSetup?.createdAt,
    fallbackStartedAtMs: firstSendQueuedAtMs,
    projectName,
    nowMs:
      setupOriginMs === undefined
        ? mountedAtMs
        : Math.max(mountedAtMs, setupOriginMs),
  });
  const firstSendStatus =
    firstSendStartingStatus !== null ? (
      <TurnWorkHeader
        starting
        startedAt={firstSendQueuedAtMs}
        {...(firstSendStartingStatus.kind === 'setup'
          ? { setup: firstSendStartingStatus }
          : {})}
        dataTestId="remote-control-chat-first-send-pending"
      />
    ) : undefined;
  const transcriptEmptyState = historyLoading ? (
    <div data-testid="remote-control-chat-history-loading" className="h-full">
      <ChatTranscriptSkeleton slowNote={historyLoadingLabel} />
    </div>
  ) : paired.failure === null ? (
    hostEmptyState
  ) : (
    <ErrorState
      space="panel"
      message={paired.failure}
      details={paired.reason}
    />
  );

  const workingStatusLabel =
    streamingStatus === 'compacting' ? COMPACTING_STATUS_LABEL : null;
  const composerQuestions = useMemo(
    () => composerQuestionStates(question),
    [question],
  );

  const router = useRouter();
  const modsSkippedHost = useMemo<ClaudeModsSkippedHost | null>(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      isCloudLocalId(workspaceLocalId) ||
      chatId.startsWith('cloud:')
    ) {
      return null;
    }
    return {
      context: {
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        chatId,
        ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
      },
      onOpenDetails: (details: ClaudeModPluginDetailsTarget): void => {
        router.push(
          pluginDetailPath(details.marketplaceId, details.pluginName),
        );
      },
    };
  }, [chatId, router, selectedRepoId, workspaceLocalId, worktreeLocalId]);
  const pluginSelectionsKey = useMemo(
    () => JSON.stringify(pluginSelections ?? null),
    [pluginSelections],
  );
  const composerSkippedMods = useDirectComposerSkippedMods({
    client: directClient,
    context: modsSkippedHost?.context ?? null,
    selectionsKey: pluginSelectionsKey,
  });

  if (lostShareId !== undefined) {
    return <SharedChatAccessLost containerId={lostShareId} />;
  }

  return (
    <AskUserQuestionInteractionProvider
      value={askUserInteraction ?? null}
      composerQuestions={composerQuestions}
      composerAsks={question !== undefined}
    >
      <DeliverableInteractionProvider value={deliverableInteraction}>
        <ChatMessageAttachmentInteractionProvider value={attachmentInteraction}>
          <TranscriptFileLinkInteractionProvider value={fileLinkInteraction}>
            <TurnWorkingStatusProvider value={workingStatusLabel}>
              <WebTranscriptHostProviders
                visualHost={visualHost}
                managedDelegations={cloudDelegations.live}
              >
                <ComposerNoticeScope scopeKey={chatId}>
                  <ClaudeModsSkippedHostProvider value={modsSkippedHost}>
                    <ChatPanel
                      composerWorkDrawer
                      key={`${workspaceLocalId ?? ''}:${worktreeLocalId ?? ''}:${composerGeneration}`}
                      onLoadOlder={
                        chatId.startsWith('cloud:') || paired.thread !== null
                          ? loadOlder
                          : undefined
                      }
                      olderPagesKey={transcriptEpoch}
                      chatId={chatId}
                      errorDetails={paired.reason}
                      forkContext={forkContext}
                      transcriptTail={
                        modLogs.length > 0 ? (
                          <ClaudeModLogNotices chat={modChat} />
                        ) : undefined
                      }
                      queuedCreditNoticeHandled={
                        composerNotice !== undefined && composerNotice !== null
                      }
                      findScope={{ title: 'Chat' }}
                      onSend={
                        promptingEnabled && onSend
                          ? async (text, context): Promise<void> => {
                              if (sendBlocked)
                                throw new Error(
                                  'Wait for the model selection to finish.',
                                );
                              await onSend(text, context);
                            }
                          : undefined
                      }
                      onStop={promptingEnabled ? onStop : undefined}
                      onCancelQueuedMessage={
                        ownerControlsEnabled && promptingEnabled
                          ? onCancelQueuedMessage
                          : undefined
                      }
                      pendingQueuedMessageIds={pendingQueuedMessageIds}
                      onQueueReordered={
                        ownerControlsEnabled && promptingEnabled
                          ? onQueueReordered
                          : undefined
                      }
                      queuedHeldOn={queuedHeldOn}
                      queueActionsEnabled={
                        ownerControlsEnabled && promptingEnabled
                      }
                      requireLocalEdit
                      queuesSendsBehindPendingMessages={isCloudLocalId(
                        workspaceLocalId ?? '',
                      )}
                      providerType={providerType}
                      receivingContext={receivingContext}
                      appIcon={appIcon}
                      transcriptInitialized={!historyLoading}
                      emptyState={transcriptEmptyState}
                      footerStatus={firstSendStatus}
                      worktreeSetup={transcriptWorktreeSetup}
                      foldSilentRuns={foldSilentRuns}
                      firstSendStartingEnabled={
                        streamingStatus !== 'continuing' &&
                        streamingStatus !== 'compacting'
                      }
                      renderLatestTurnAction={renderLatestTurnAction}
                      liveRunKeys={liveRunKeys}
                      transformTranscript={
                        warningFallbackVisible
                          ? withHarnessWarnings
                          : withHarnessWarningsNoFallback
                      }
                      renderComposer={(
                        controls: ChatComposerHostControls,
                      ): JSX.Element =>
                        olderFormatChat ? (
                          <div className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 pb-4 [&>div>*]:m-0">
                            <ComposerNoticeStack data-testid="remote-control-composer-notices">
                              {composerNotice}
                              <ComposerNoticeRank kind="older-format-chat">
                                <OlderFormatChatNotice
                                  onCreateChat={(): void => onCreateChat?.()}
                                  disabled={onCreateChat === undefined}
                                />
                              </ComposerNoticeRank>
                            </ComposerNoticeStack>
                          </div>
                        ) : (
                          <div data-composer-motion-scope className="shrink-0">
                            <div
                              data-testid="remote-control-composer-notice-gutter"
                              className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 [&>div>*]:m-0"
                            >
                              <ComposerNoticeStack data-testid="remote-control-composer-notices">
                                <ComposerNoticeRank kind="connector-problem">
                                  <ClaudeConnectorNotice
                                    chatKey={JSON.stringify([
                                      workspaceLocalId,
                                      worktreeLocalId,
                                      chatId,
                                    ])}
                                    availability={
                                      providerType === undefined ||
                                      providerType === 'claude'
                                        ? claudeConnectorAvailability
                                        : undefined
                                    }
                                    appName={brand?.displayName ?? 'the app'}
                                    onManageConnections={(): void =>
                                      router.push(
                                        customizeManagementPath('mcp'),
                                      )
                                    }
                                  />
                                </ComposerNoticeRank>
                                {usageLimit ? (
                                  <ComposerNoticeRank
                                    key={`${chatId}:${usageLimit.dismissKey}`}
                                    kind="usage-limit"
                                  >
                                    <RemoteControlUsageLimitBanner
                                      usageLimit={usageLimit}
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                                <PairedChatUpdatingContext.Provider
                                  value={paired.updating}
                                >
                                  {composerNotice}
                                </PairedChatUpdatingContext.Provider>
                                {!promptingEnabled ? (
                                  <Notice
                                    icon={null}
                                    composerRank="prompting-paused"
                                    data-testid="shared-chat-prompting-paused"
                                  >
                                    Prompting is paused for this organization.
                                    You can still read the chat.
                                  </Notice>
                                ) : null}
                                {modsSkippedHost?.context &&
                                composerSkippedMods.length > 0 ? (
                                  <ComposerNoticeRank
                                    key={modsSkippedHost.context.chatId}
                                    kind="mods-skipped"
                                  >
                                    <ClaudeModsComposerNotice
                                      context={modsSkippedHost.context}
                                      mods={composerSkippedMods}
                                      {...(modsSkippedHost.onOpenDetails
                                        ? {
                                            onOpenDetails:
                                              modsSkippedHost.onOpenDetails,
                                          }
                                        : {})}
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                                {modsSkippedHost?.context &&
                                (providerType === undefined ||
                                  providerType === 'claude') ? (
                                  <ComposerNoticeRank
                                    key={`servers:${modsSkippedHost.context.chatId}`}
                                    kind="mods-skipped"
                                  >
                                    <ClaudeProjectServersNotice
                                      context={modsSkippedHost.context}
                                      onAnotherComputer
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                              </ComposerNoticeStack>
                            </div>
                            <div className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4">
                              <RemoteControlModComposerBusy
                                chat={modChat}
                                busy={
                                  controls.isStreaming ||
                                  firstMessageHeld ||
                                  firstTurnHeldForSetup ||
                                  composerDraft.text.trim() !== '' ||
                                  composerDraft.fileReferences.length > 0 ||
                                  composerAttachmentsPending
                                }
                              />
                              <ChatInput
                                modChat={modChat}
                                beforeComposer={(composerTip) => (
                                  <>
                                    <BackgroundTray
                                      presentation="grouped"
                                      composerQueue={{
                                        count: controls.queuedCount ?? 0,
                                        panel: controls.queuedPanel,
                                        waitingForBackgroundWork:
                                          controls.queuedWaitingForBackgroundWork,
                                      }}
                                      composerExtraKinds={modBandKinds}
                                      chatId={chatId}
                                      tasks={backgroundTasks}
                                      taskActions={backgroundTaskActions}
                                      onStopAllBackgroundWork={
                                        onStopAllBackgroundWork
                                      }
                                      agents={backgroundAgents}
                                      unlistedDelegations={unlistedDelegations}
                                      runs={backgroundRuns}
                                      watchers={chatWatchers}
                                      onDeleteWatcher={onDeleteWatcher}
                                      onOpenAgent={onOpenSubagentChat}
                                      {...(onStopTrayAgent === undefined
                                        ? {}
                                        : { onStopAgent: onStopTrayAgent })}
                                      {...(cloudDelegations.stopAll ===
                                      undefined
                                        ? {}
                                        : {
                                            onStopAllDelegations:
                                              cloudDelegations.stopAll,
                                          })}
                                      onOpenGitHubRun={openGitHubRun}
                                      onStopRun={stopRun}
                                      onDismissRun={dismissRun}
                                    />
                                    <ComposerDrawer
                                      edge="top"
                                      data-testid="remote-control-composer-drawer"
                                    >
                                      {composerTip}
                                      {worktreeTipContext !== undefined &&
                                      worktreeLocalId !== undefined ? (
                                        <OnboardingTipSlot
                                          placement="composer"
                                          eligible={WORKTREE_CHAT_TIPS}
                                          arrivalKey={chatId}
                                          worktreeChat={{
                                            chatId,
                                            workspaceLocalId:
                                              workspaceLocalId ?? '',
                                            worktreeLocalId:
                                              worktreeLocalId ?? '',
                                            transcript: worktreeTipTranscript,
                                          }}
                                          scopeLocalId={worktreeLocalId}
                                          context={worktreeTipContext}
                                          data-testid="remote-control-composer-onboarding-tip"
                                        />
                                      ) : null}
                                      {backgroundWorkNotice}
                                    </ComposerDrawer>
                                  </>
                                )}
                                afterComposer={
                                  <ClaudeModStatusDrawer chat={modChat} />
                                }
                                key={composerKey}
                                composerKey={composerKey}
                                draftKey={draftKey}
                                startedAsDraftKey={startedAsDraftKey}
                                recovery={{
                                  store: recoveryStore,
                                  targetKey: recoveryTargetKey,
                                  draftRevision: composerDraft.revision,
                                  canRecord:
                                    !controls.isStreaming &&
                                    (controls.queuedCount ?? 0) === 0,
                                  transcript: recoveryTranscript,
                                  refusedUserMessageIds,
                                  succeededUserMessageIds,
                                  onRestored: (userMessageId) =>
                                    conversationV2SendRefusals.recovered(
                                      chatId,
                                      userMessageId,
                                    ),
                                }}
                                initialText={composerDraft.text}
                                onDraftReady={acceptStagedDraft}
                                searchCloudFileMentions={
                                  ownerControlsEnabled
                                    ? searchCloudFileMentions
                                    : undefined
                                }
                                chatId={chatId}
                                composerText={composerDraft.text}
                                onPendingAttachmentsChange={
                                  setComposerAttachmentsPending
                                }
                                initialFileReferences={
                                  composerDraft.fileReferences
                                }
                                setComposerText={setComposerText}
                                onFileReferencesChange={
                                  setComposerFileReferences
                                }
                                commandsDisabled={controls.onSend === undefined}
                                sendBlocked={sendBlocked}
                                scriptActionsTarget={remoteControlScriptActionsTarget(
                                  {
                                    capabilities,
                                    workspaceLocalId,
                                    worktreeLocalId,
                                    writable:
                                      promptingEnabled &&
                                      ownerControlsEnabled &&
                                      controls.onSend !== undefined,
                                  },
                                )}
                                hideSubmitControl={!promptingEnabled}
                                turnInFlight={
                                  controls.isStreaming ||
                                  firstMessageHeld ||
                                  firstTurnHeldForSetup
                                }
                                runningTurnSendMode={
                                  controls.runningTurnSendMode
                                }
                                settingApplication={settingApplication}
                                turnSettings={turnSettings}
                                visibleStatus={visibleStatus}
                                attachmentsEnabled={attachmentsEnabled}
                                cloudAttachmentChatId={
                                  cloudAttachmentChatId ??
                                  (directAttachments ? chatId : undefined)
                                }
                                planReview={planReview}
                                question={question}
                                onApprovePlan={
                                  capabilities.planProposalReview === true &&
                                  promptingEnabled &&
                                  planReview
                                    ? (approval) =>
                                        approveRemoteControlPlan(
                                          {
                                            send: controls.onSend,
                                            resolvePlanExit: (args) =>
                                              client.command(
                                                'chat.resolvePlanExit',
                                                args,
                                              ),
                                            target:
                                              workspaceLocalId !== undefined &&
                                              worktreeLocalId !== undefined
                                                ? {
                                                    projectId: workspaceLocalId,
                                                    worktreeId: worktreeLocalId,
                                                    chatId,
                                                  }
                                                : null,
                                          },
                                          planReview,
                                          approval,
                                        )
                                    : undefined
                                }
                                onSend={async (input): Promise<void> => {
                                  const raw = input?.text ?? composerDraft.text;
                                  const text = raw.trim();
                                  if (
                                    !text &&
                                    (input?.cloudAttachments?.length ?? 0) ===
                                      0 &&
                                    (input?.fileReferences?.length ?? 0) === 0
                                  )
                                    return;
                                  const leadingTrimmed =
                                    raw.length - raw.trimStart().length;
                                  const submittedFileReferences =
                                    input?.fileReferences ??
                                    composerDraft.fileReferences;
                                  const submittingComposerKey = composerKey;
                                  const submittedPlanMode =
                                    isGenuinePlanModeUse({
                                      planMode: controls.planMode,
                                      planAvailable:
                                        canUsePlanMode && ownerControlsEnabled,
                                      planReadOnly:
                                        isPlanModeReadOnly(providerType),
                                      pipelineMode: false,
                                    });
                                  const submittedDraftRevision =
                                    composerDraft.revision + 1;
                                  const fileReferences =
                                    submittedFileReferences.map((ref) =>
                                      ref.textStart !== undefined &&
                                      leadingTrimmed > 0
                                        ? {
                                            ...ref,
                                            textStart:
                                              ref.textStart - leadingTrimmed,
                                          }
                                        : ref,
                                    );
                                  setComposerDraft({
                                    text: '',
                                    fileReferences: [],
                                    revision: submittedDraftRevision,
                                  });
                                  try {
                                    await controls.onSend?.(
                                      text,
                                      input?.onSubmissionIdentity !==
                                        undefined ||
                                        fileReferences.length > 0 ||
                                        (input?.cloudAttachments?.length ?? 0) >
                                          0
                                        ? {
                                            ...(input?.onSubmissionIdentity
                                              ? {
                                                  onSubmissionIdentity:
                                                    input.onSubmissionIdentity,
                                                }
                                              : {}),
                                            ...(fileReferences.length > 0
                                              ? {
                                                  fileReferences:
                                                    isCloudLocalId(
                                                      workspaceLocalId ?? '',
                                                    )
                                                      ? cloudFileReferencesForMessage(
                                                          fileReferences,
                                                        )
                                                      : remoteFileReferencesForMessage(
                                                          fileReferences,
                                                        ),
                                                }
                                              : {}),
                                            ...(input?.cloudAttachments &&
                                            input.cloudAttachments.length > 0
                                              ? {
                                                  cloudAttachments:
                                                    input.cloudAttachments,
                                                }
                                              : {}),
                                          }
                                        : undefined,
                                    );
                                    if (controls.onSend && submittedPlanMode)
                                      void planModeHintStore
                                        ?.getState()
                                        .markTried();
                                    if (controls.onSend) {
                                      if (modelLibraryScope !== 'app_advisor')
                                        void gitHubStarPromptStore
                                          ?.getState()
                                          .noteTurnSent();
                                      noteOnboardingTurnSent({
                                        worktreeChat:
                                          worktreeTipContext !== undefined &&
                                          worktreeLocalId !== undefined &&
                                          !isCloudLocalId(
                                            workspaceLocalId ?? '',
                                          ),
                                      });
                                    }
                                  } catch (error) {
                                    const refused = refusedSend(error);
                                    if (!(
                                      refused.reason instanceof
                                        AttachmentSendDiscardedError &&
                                      refused.reason.reason === 'cancelled'
                                    )) {
                                      keepReturnedSend(
                                        refused.chatId === undefined
                                          ? draftKey
                                          : draftKeyOf(refused.chatId),
                                        {
                                          text: raw,
                                          fileReferences:
                                            submittedFileReferences,
                                        },
                                      );
                                    } else if (
                                      currentComposerKeyRef.current ===
                                      submittingComposerKey
                                    ) {
                                      setComposerDraft((current) =>
                                        canRestoreComposerDraft({
                                          submittedTarget:
                                            submittingComposerKey,
                                          currentTarget:
                                            currentComposerKeyRef.current,
                                          submittedRevision:
                                            submittedDraftRevision,
                                          currentRevision: current.revision,
                                        })
                                          ? {
                                              text: raw,
                                              fileReferences:
                                                submittedFileReferences,
                                              revision: current.revision + 1,
                                            }
                                          : current,
                                      );
                                    }
                                    throw error;
                                  }
                                }}
                                onStop={controls.onStop}
                                sessionId={
                                  ownerControlsEnabled ? sessionId : undefined
                                }
                                workspaceLocalId={
                                  ownerControlsEnabled
                                    ? workspaceLocalId
                                    : undefined
                                }
                                worktreeLocalId={
                                  ownerControlsEnabled
                                    ? worktreeLocalId
                                    : undefined
                                }
                                providerType={providerType}
                                thinkingProviderHint={thinkingProviderHint}
                                modelLabel={
                                  ownerControlsEnabled ? modelLabel : undefined
                                }
                                model={ownerControlsEnabled ? model : undefined}
                                githubStarPromptEnabled={
                                  modelLibraryScope !== 'app_advisor'
                                }
                                availableModels={
                                  ownerControlsEnabled
                                    ? availableModels
                                    : undefined
                                }
                                providerAvailability={providerAvailability}
                                capturedHarness={capturedHarness}
                                modelHarnessLocked={modelHarnessLocked}
                                usage={usage}
                                onSelectModel={
                                  ownerControlsEnabled && onSelectModel
                                    ? (
                                        modelId,
                                        harness,
                                      ): void | Promise<boolean> => {
                                        return harness === undefined
                                          ? onSelectModel(modelId)
                                          : onSelectModel(modelId, harness);
                                      }
                                    : undefined
                                }
                                pluginSelections={
                                  ownerControlsEnabled
                                    ? pluginSelections
                                    : undefined
                                }
                                inheritedPluginSelections={
                                  ownerControlsEnabled
                                    ? inheritedPluginSelections
                                    : undefined
                                }
                                {...(ownerControlsEnabled &&
                                pluginDefaultsRevision !== undefined
                                  ? { pluginDefaultsRevision }
                                  : {})}
                                deferredPluginPolicy={
                                  ownerControlsEnabled
                                    ? deferredPluginPolicy
                                    : undefined
                                }
                                onChangePluginSelections={
                                  ownerControlsEnabled
                                    ? onChangePluginSelections
                                    : undefined
                                }
                                {...(ownerControlsEnabled &&
                                mcpSignIn !== undefined
                                  ? {
                                      onPluginSelectionsApplied:
                                        mcpSignIn.onApplied,
                                    }
                                  : {})}
                                pluginSelectionsUnavailable={
                                  pluginSelectionsUnavailable
                                }
                                {...(unreadPluginSelections === undefined
                                  ? {}
                                  : { unreadPluginSelections })}
                                chatControlsVisible={ownerControlsEnabled}
                                canUsePlanMode={
                                  ownerControlsEnabled && canUsePlanMode
                                }
                                planHintReadOnly={isPlanModeReadOnly(
                                  providerType,
                                )}
                                planMode={
                                  ownerControlsEnabled && canUsePlanMode
                                    ? controls.planMode
                                    : false
                                }
                                onPlanModeChange={
                                  ownerControlsEnabled && canUsePlanMode
                                    ? async (next): Promise<boolean> => {
                                        const previous = controls.planMode;
                                        const mutation = Symbol();
                                        pendingPlanMutations.current.set(
                                          chatId,
                                          mutation,
                                        );
                                        if (next !== previous)
                                          setPlanMode(chatId, next);
                                        try {
                                          const activated = onPlanModeCommand
                                            ? await onPlanModeCommand(
                                                next,
                                              ).catch(() => false)
                                            : true;
                                          if (
                                            !activated &&
                                            pendingPlanMutations.current.get(
                                              chatId,
                                            ) === mutation
                                          )
                                            setPlanMode(chatId, previous);
                                          return activated;
                                        } finally {
                                          if (
                                            pendingPlanMutations.current.get(
                                              chatId,
                                            ) === mutation
                                          )
                                            pendingPlanMutations.current.delete(
                                              chatId,
                                            );
                                        }
                                      }
                                    : undefined
                                }
                                thinkingLevel={
                                  thinkingLevelOverride ??
                                  toUiThinkingLevel(controls.thinkingLevel)
                                }
                                allowThinkingDefault={allowThinkingDefault}
                                thinkingDefaultSelected={
                                  thinkingDefaultSelected
                                }
                                thinkingDisabled={
                                  controls.onSend === undefined ||
                                  !ownerControlsEnabled ||
                                  onThinkingLevelCommand === undefined
                                }
                                onCycleThinking={(next): void => {
                                  if (next !== 'default')
                                    setThinkingLevel(chatId, next);
                                  if (ownerControlsEnabled) {
                                    onThinkingLevelCommand?.(next);
                                  }
                                }}
                                fastMode={
                                  ownerControlsEnabled ? fastMode : undefined
                                }
                                fastModeSupported={
                                  ownerControlsEnabled
                                    ? fastModeSupported
                                    : false
                                }
                                onFastModeChange={
                                  ownerControlsEnabled
                                    ? onFastModeChange
                                    : undefined
                                }
                                speed={ownerControlsEnabled ? speed : undefined}
                                multiRepo={ownerControlsEnabled && multiRepo}
                                childRepos={
                                  ownerControlsEnabled ? childRepos : undefined
                                }
                                selectedRepoId={
                                  ownerControlsEnabled
                                    ? selectedRepoId
                                    : undefined
                                }
                                onSelectRepo={
                                  ownerControlsEnabled
                                    ? onSelectRepo
                                    : undefined
                                }
                                directorySessionLocked={
                                  ownerControlsEnabled && directorySessionLocked
                                }
                              />
                            </div>
                          </div>
                        )
                      }
                    />
                  </ClaudeModsSkippedHostProvider>
                </ComposerNoticeScope>
              </WebTranscriptHostProviders>
            </TurnWorkingStatusProvider>
          </TranscriptFileLinkInteractionProvider>
        </ChatMessageAttachmentInteractionProvider>
      </DeliverableInteractionProvider>
    </AskUserQuestionInteractionProvider>
  );
}
