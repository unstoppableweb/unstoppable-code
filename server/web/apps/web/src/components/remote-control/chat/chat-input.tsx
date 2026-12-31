'use client';

import { resolveModelSelectionMetadata } from '@canopy/protocol/models';

import {
  ComposerNoticeRank,
  ComposerNoticeStack,
  ModelSelectionNotice,
} from '@canopy/ui-shared/components';

import { useSuggestionsClaimApi } from '@canopy/ui-app/suggestions';
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeFailure,
  ComposerVoiceModeSurface,
  useComposerVoiceMode,
} from '@canopy/ui-app/voice';
import { composerHasSendableContent } from '@canopy/ui-app/code/composer/composer-send-content';

import {
  AttachmentDropOverlay,
  ComposerFooterStatusOverlay,
  Surface,
  ComposerTipArbiterProvider,
  UnresolvedCapabilitySelection,
} from '@canopy/ui-shared/components';

import { ChatThreadVisibleContext } from '@canopy/app-state';
import {
  GitHubStarPrompt,
  PlanModeHint,
  readChatSelection,
  useClaudeModComposerAnswerer,
  type ClaudeModComposerAnswerer,
  type ClaudeModSurfaceChat,
  useGitHubStarPrompt,
  useGitHubStarPromptStore,
  usePlanModeSuggestion,
  usePlanModeHintStore,
  useComposerHintActivity,
} from '@canopy/ui-app';
import { githubStarRepositoryFor } from '@/lib/marketing-surface';

import {
  PlanApprovalPrompt,
  PLAN_APPROVAL_BOX_CLASS,
  PLAN_APPROVAL_EDITOR_CONTAINER_CLASS,
} from '@canopy/ui-shared/components/chat/PlanApprovalPrompt';
import { ComposerIconButton } from '@canopy/ui-shared/components/chat/ComposerIconButton';
import { isTypingOutside } from '@canopy/ui-shared/components/chat/ComposerPrompt';
import { useRefocusAfterPromptClose } from '@canopy/ui-shared/components/chat/useRefocusAfterPromptClose';
import {
  QuestionPrompt,
  QuestionSkipButton,
} from '@canopy/ui-shared/components/chat/QuestionPrompt';
import {
  questionPromptPlaceholder,
  useQuestionPrompt,
} from '@canopy/ui-shared/components/chat/useQuestionPrompt';
import {
  setQuestionPromptClosed,
  useQuestionPromptClosed,
} from '@canopy/ui-shared/components/chat/question-prompt-progress';
import type {
  SecretRequestPromptItem,
  SecretRequestPromptSubmission,
} from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import { ChatInputSecretPrompt } from './chat-input-secret-prompt';
import type {
  ChatPlanReviewApproval,
  RemoteControlChatPlanReview,
} from '@canopy/protocol/remote-control/shell';

import {
  createOpenCodeUsageResponse,
  PendingTurnSettingsHint,
  pendingTurnSettings,
  UsageIndicator,
} from '@canopy/ui-shared/components';

import {
  INSERT_CHAT_TEXT_EVENT,
  insertChatTextIsFor,
  isInsertChatTextDetail,
  PlanApprovalOutcomeError,
} from '@canopy/app-core';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import dynamic from 'next/dynamic';
import { countComposerCloudAttachments } from '@/lib/cloud-client/attachment-reference';
import { isRetryableCloudAttachmentError } from '@/lib/cloud-client/cloud-attachments';
import {
  useCloudComposerAiCreditsBalance,
  useCloudComposerWallet,
} from '@/components/chat/use-cloud-composer-ai-credits-balance';
import { workspaceFileReferencesForMessage } from '@/lib/cloud/workspace-file-reference';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  invalidatePendingAttachmentUpload,
  type PendingCloudAttachment,
} from '@/lib/remote-control/attachment-draft-recovery';
import {
  chatDraftFiles,
  filesToUpload,
  noteSentFiles,
  onReturnedFiles,
  onReturnedSend,
  returnFiles,
  saveChatDraft,
  takeReturnedFiles,
  takeReturnedSends,
  useChatDraftKey,
} from '@/lib/remote-control/chat-drafts';
import {
  refusedSend,
  withReturnedSends,
} from '@/lib/remote-control/returned-sends';
import {
  applyComposerRecovery,
  composerRecoveryTranscriptHead,
  decideComposerRecovery,
  type ComposerRecoveryStore,
  type ComposerRecoveryTranscriptMessage,
} from '@canopy/ui-app/composer-recovery';

export interface WebComposerRecoveryValue {
  text: string;
  fileReferences: SerializedFileReference[];
}

export interface WebComposerRecoveryInputs {
  attachments: PendingCloudAttachment[];
  clearedRevision: number;
}

export interface WebComposerRecoveryHost {
  store: ComposerRecoveryStore<
    WebComposerRecoveryValue,
    WebComposerRecoveryInputs
  >;
  targetKey: string;
  draftRevision: number;
  canRecord: boolean;
  transcript: readonly ComposerRecoveryTranscriptMessage[] | null;
  refusedUserMessageIds: readonly string[];
  succeededUserMessageIds?: readonly string[];
  onRestored?: (userMessageId: string) => void;
}
import { AttachmentSendDiscardedError } from '@/lib/remote-control/attachment-send-identity';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
  RemoteControlChatCloudAttachmentRef,
  RemoteControlChatProviderAvailability,
  RemoteControlChatSettingApplication,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatTurnSettings,
  RemoteControlChatUsage,
  RemoteControlConnectionStatus,
  RemoteControlPluginCatalog,
  SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
  isCloudAttachmentFilename,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import type { ModelCatalog, ModelPickerAutoOption } from '@canopy/ui-shared';
import {
  type AgentExecutionHarness,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { CodexSpeed } from '@canopy/protocol/automations';
import {
  type ThinkingLevel,
  type ThinkingSetting,
} from '@canopy/protocol/thinking';
import { PluginsIcon } from '@canopy/ui-shared/icons';
import { FileIcon, PlanModeIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  defaultChatPlaceholder,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared/lib';
import {
  ChatComposerShell,
  ComposerStatusRow,
  ComposerAccessUsage,
  ModelPickerTriggerControl,
  Tooltip,
  ONE_LINE_COMPOSER_CLASS_NAMES,
  TOUCH_ONE_LINE_EDITOR_CONTAINER_CLASS,
  expandedComposerEditorContainerClassName,
  CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
  useOneLineComposer,
  useAnimatedComposerBox,
  useComposerChipsCompact,
  useStatusRowCompact,
  ChatComposerToolbar,
  ComposerSendButton,
  ComposerDrawer,
  buildPlanModeChip,
  type ChatComposerToolbarChipConfig,
  buildQuestionReadyChip,
  ErrorBanner,
  ModelProviderIcon,
  ThinkingLevelPanelPicker,
  ThinkingLevelProviderHint,
  useIsPhone,
  type UsageIndicatorUsage,
} from '@canopy/ui-shared';
import type {
  FileMentionOption,
  SerializedFileReference,
  SlashCommandOption,
  SlashCommandPreparation,
} from '@canopy/ui-rich/types';
import {
  type AddMarketplaceSeam,
  ComposerEditorMenu,
  type ComposerMenuCommandOutcome,
  type ComposerMenuItem,
  type ComposerMenuPick,
  countRemoteControlPluginSelections,
  type DirectoryPickerOption,
  getSlashCommandInsertText,
  isPluginCatalogLoading,
  ModelGatewayNotice,
  PendingAttachmentRow,
  pluginCatalogFailureAfterLoad,
  pluginCatalogLoadsAfterSettle,
  pluginCatalogLoadsAfterStart,
  type PluginCatalogLoadScope,
  type PluginCatalogScopeLoads,
  RemoteControlDirectoryPicker,
  RemoteControlModelPicker,
  RemoteControlPluginsPicker,
  type RemoteControlPluginsPickerProps,
  resolveComposerThinking,
  resolveModelOptionProviderType,
  resolveRemoteControlExecutionHarness,
  resolveUsageIndicatorIsCodex,
  toUsageIndicatorUsage,
  usePinnedPlanCopy,
} from '@canopy/ui-app';
import { useAccountMcpSeam } from './AccountMcpConnection';
import { isCapabilityInvocableEnableRef } from '@/lib/capabilities/invocable-inventory-contract';
import { useBrowserModelRoutingAvailability } from './use-model-routing-availability';
import { resolveCapabilityHarness } from '@/lib/capabilities/capability-harness-resolver';
import type { RemoteControlSlateEditorHandle } from './remote-control-slate-editor';
import {
  createComposerMenuChannel,
  type ComposerEditorMenuSession,
} from '@canopy/ui-rich/editor';
import { RemoteControlComposerEditor } from './remote-control-composer-editor';
import {
  RemoteControlScriptTypeahead,
  type RemoteControlScriptActionsTarget,
  type RemoteControlScriptTypeaheadHandle,
} from './remote-control-script-typeahead';
import { usePendingSlashCommand } from './use-pending-slash-command';
import {
  directFileMentions,
  directInvocables,
  directPluginCatalog,
  directResolveInvocable,
  directSlashCommands,
  uploadComposerAttachment,
  useDirectComposerClient,
  type DirectInventoryChat,
} from './direct-composer-client';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  cloudCapabilityCatalogWorkspaceId,
  fetchCloudCapabilityCatalog,
  useCloudCapabilityCatalog,
} from '@/lib/cloud-client/cloud-capability-catalog';
import {
  invocableRowsToCommands,
  workspaceInvocableInventory,
} from '@/lib/cloud-client/cloud-invocables';
import type { CatalogInvocablesListParams } from '@canopy/protocol/canopy-core';
import type { CanopyClient, CatalogInvocablesList } from '@canopy/app-core';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  isRemoteControlInvocableCommandData,
  isRemoteControlInvocableWorkspace,
} from '@/lib/canopy-client/composer-editor';
import { useBrandOptional } from '@/components/brand-provider';
import {
  ATTACHMENT_SIGN_IN_COPY,
  useGuestGate,
  type GuestDraftSnapshot,
} from '@/components/guest-gate';
import { useComposerModelLibrary } from '@/components/remote-control/chat/use-composer-model-library';
import { FirstScreenShellStateContext } from '@/components/remote-control/new-task-first-screen-controls';
import {
  composerThinkingLevels,
  resolveComposerModelView,
  resolveComposerPlaceholder,
  type ComposerControlsData,
  type ComposerModelView,
} from './composer-controls-view';
import { FirstScreenRegion } from '@/components/first-screen/first-screen';

interface CloudAttachmentTarget {
  readonly workspaceLocalId: string;
  readonly chatId: string;
}

const CloudMarketplaceAddDialog = dynamic(
  () =>
    import('@/components/remote-control/chat/CloudMarketplaceAddDialog').then(
      (module) => module.CloudMarketplaceAddDialog,
    ),
  { ssr: false },
);

export {
  defaultChatPlaceholder,
  getSlashCommandInsertText,
  resolveComposerThinking,
  resolveModelOptionProviderType,
  resolveRemoteControlExecutionHarness,
  resolveUsageIndicatorIsCodex,
  toUsageIndicatorUsage,
};

import type { PluginsPickerSaveBase } from '@canopy/ui-app';
export { buildComposerOverflowMenuItems } from '@canopy/ui-app';

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};
Object.freeze(EMPTY_SELECTIONS.collectionIds);
Object.freeze(EMPTY_SELECTIONS.skillRefs);
Object.freeze(EMPTY_SELECTIONS.pluginRefs);
Object.freeze(EMPTY_SELECTIONS);

const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 2;
const STOP_SENT_LAPSE_MS = 10_000;
const COMMAND_ENABLE_UNAVAILABLE_REASON =
  'Choose plugins from a code task to use this command';

function focusIsIntentionallyElsewhere(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) {
    return false;
  }
  if (
    active.isContentEditable ||
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  ) {
    return true;
  }
  if (active.getAttribute('aria-expanded') === 'true') {
    return true;
  }
  return (
    active.closest('[role="listbox"], [role="menu"], [role="dialog"]') !== null
  );
}

function dataTransferHasFiles(
  dataTransfer: DataTransfer | null | undefined,
): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

function mergeUniqueSelections<T>(
  defaults: T[],
  current: T[],
  keyOf: (value: T) => string,
): T[] {
  const seen = new Set(defaults.map(keyOf));
  return [
    ...defaults,
    ...current.filter((value) => {
      const key = keyOf(value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
}

function mergePluginSelectionSnapshots(
  defaults: RemoteControlChatTabPluginSelections,
  current: RemoteControlChatTabPluginSelections,
): RemoteControlChatTabPluginSelections {
  const defaultMcpServerRefs = defaults.mcpServerRefs ?? [];
  const currentMcpServerRefs = current.mcpServerRefs ?? [];
  return {
    ...defaults,
    ...current,
    collectionIds: mergeUniqueSelections(
      defaults.collectionIds,
      current.collectionIds,
      (id) => id,
    ),
    skillRefs: mergeUniqueSelections(
      defaults.skillRefs,
      current.skillRefs,
      (ref) => `${ref.sourceId}\u0000${ref.skillName}`,
    ),
    pluginRefs: mergeUniqueSelections(
      defaults.pluginRefs,
      current.pluginRefs,
      (ref) => `${ref.marketplaceId}\u0000${ref.pluginName}`,
    ),
    ...(defaults.mcpServerRefs !== undefined ||
    current.mcpServerRefs !== undefined
      ? {
          mcpServerRefs: mergeUniqueSelections(
            defaultMcpServerRefs,
            currentMcpServerRefs,
            (ref) => `${ref.serverId}\u0000${ref.configId}`,
          ),
        }
      : {}),
  };
}

export interface ChatInputQuestion {
  readonly requestId: string;
  readonly toolUseId?: string;
  readonly questions: readonly RemoteControlAskUserQuestion[];
  readonly busy: 'answer' | 'dismiss' | null;
  readonly errorKind: 'submit' | 'dismiss' | null;
  readonly locked: boolean;
  readonly readOnlyHint?: string;
  readonly onAnswer: (answers: RemoteControlAskUserQuestionAnswer[]) => void;
  readonly onSkip: () => void;
  readonly onRetry: () => void;
  readonly secretRequest?: ChatInputSecretRequest;
}

export interface ChatInputSecretRequest {
  readonly agentName: string;
  readonly reason: string;
  readonly items: readonly SecretRequestPromptItem[];
  readonly busy: 'submit' | 'decline' | null;
  readonly errorKind: 'submit' | 'decline' | null;
  readonly errorMessage?: string;
  readonly settled?: 'ended' | 'answered';
  readonly accessMode?: 'ask' | 'full' | 'cloud';
  readonly storage?: 'encrypted' | 'session';
  readonly computerName?: string;
  readonly computerOffline?: boolean;
  readonly onSubmit: (submission: SecretRequestPromptSubmission) => void;
  readonly onDecline: () => void;
}

const NO_QUESTIONS: readonly RemoteControlAskUserQuestion[] = [];
const NO_PLUS_ITEMS: ComposerMenuItem[] = [];

export interface ChatInputComposerTools {
  readonly focusComposer: () => void;
}

const TOO_MANY_FILES =
  'Attach up to eight files per message. Remove a file before adding more.';

interface ChatInputProps {
  recovery?: WebComposerRecoveryHost;
  beforeComposer?:
    | ReactNode
    | ((composerTip: ReactNode, tools: ChatInputComposerTools) => ReactNode);
  afterComposer?: ReactNode;
  planReview?: RemoteControlChatPlanReview | null;
  onApprovePlan?: (approval: ChatPlanReviewApproval) => Promise<void>;
  question?: ChatInputQuestion | null;
  chatId?: string;
  draftKey?: string;
  startedAsDraftKey?: string;
  composerKey?: string;
  voiceModeChatId?: string;
  insertChatId?: string;
  composerText: string;
  initialText?: string;
  onDraftReady?: (
    draft: { text: string; fileReferences: SerializedFileReference[] },
    focus: () => void,
  ) => void;
  initialFileReferences?: SerializedFileReference[];
  setComposerText: (value: string) => void;
  onDraftChange?: (draft: {
    readonly text: string;
    readonly fileReferences: readonly SerializedFileReference[];
  }) => void;
  onFileReferencesChange?: (fileReferences: SerializedFileReference[]) => void;
  onPendingAttachmentsChange?: (pending: boolean) => void;
  commandsDisabled: boolean;
  editorDisabled?: boolean;
  hideSubmitControl?: boolean;
  sendBlocked?: boolean;
  scriptActionsTarget?: RemoteControlScriptActionsTarget | null;
  modChat?: ClaudeModSurfaceChat | null;
  autoFocus?: boolean;
  turnInFlight: boolean;
  runningTurnSendMode?: SendWhileRunning;
  settingApplication?: RemoteControlChatSettingApplication;
  turnSettings?: RemoteControlChatTurnSettings;
  placeholderOverride?: string;
  visibleStatus: RemoteControlConnectionStatus;
  onSend: (input?: {
    text: string;
    fileReferences: SerializedFileReference[];
    cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
    cloudAttachmentFiles?: File[];
    onSubmissionIdentity?: (userMessageId: string) => void;
  }) => void | Promise<void>;
  attachmentsEnabled?: boolean;
  cloudAttachmentChatId?: string;
  deferAttachmentUploads?: boolean;
  onStop?: () => void | Promise<void>;
  sessionId?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  standaloneInventoryChatId?: string;
  searchCloudFileMentions?: (query: string) => Promise<FileMentionOption[]>;
  multiRepo?: boolean;
  providerType?: ChatThinkingProviderHint;
  thinkingProviderHint?: ChatThinkingProviderHint;
  modelLabel?: string;
  model?: string;
  availableModels?: ModelCatalog;
  modelLibraryAccess?: ModelLibraryAccess;
  hideModelBilling?: boolean;
  providerAvailability?: RemoteControlChatProviderAvailability;
  capturedHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  usage?: RemoteControlChatUsage;
  onSelectModel?: (
    modelId: string,
    harness?: AgentExecutionHarness,
  ) => void | Promise<boolean>;
  modelSelectionMode?: 'auto';
  modelRoutingSupported?: boolean;
  onSelectAuto?: () => void;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  inheritWorkspacePluginSelections?: boolean;
  inheritedPluginSelections?: RemoteControlChatTabPluginSelections;
  deferredPluginPolicy?: RemoteControlPluginsPickerProps['deferredTools'];
  onChangePluginSelections?: (
    selections: RemoteControlChatTabPluginSelections,
    base?: PluginsPickerSaveBase,
  ) => void | Promise<void>;
  pluginDefaultsRevision?: string;
  onPluginSelectionsApplied?: (
    next: RemoteControlChatTabPluginSelections,
    previous: RemoteControlChatTabPluginSelections,
  ) => void;
  pluginSelectionsUnavailable?: readonly CapabilityUnavailable[];
  unreadPluginSelections?: RemoteControlPluginsPickerProps['unreadSelections'];
  canUsePlanMode?: boolean;
  planHintPipelineMode?: boolean;
  planHintReadOnly?: boolean;
  planHintActive?: boolean;
  githubStarPromptEnabled?: boolean;
  planMode?: boolean;
  onPlanModeChange?: (next: boolean) => void | Promise<boolean>;
  thinkingLevel?: ThinkingLevel;
  allowThinkingDefault?: boolean;
  thinkingDefaultSelected?: boolean;
  onCycleThinking?: (next: ThinkingSetting) => void;
  thinkingDisabled?: boolean;
  fastMode?: boolean;
  fastModeSupported?: boolean;
  onFastModeChange?: (next: boolean) => void;
  speed?: CodexSpeed;
  childRepos?: DirectoryPickerOption[];
  selectedRepoId?: string;
  onSelectRepo?: (repoId: string | undefined) => void;
  directorySessionLocked?: boolean;
  chatControlsVisible?: boolean;
  extraPlusItems?: readonly ComposerMenuItem[];
  workflowChip?: ChatComposerToolbarChipConfig;
  footerSlot?: ReactNode;
  phoneFooterSlot?: ReactNode;
  controlsFromFirstScreen?: (
    render: (data: ComposerControlsData | null) => ReactNode,
  ) => ReactNode;
  footerStatus?: ReactNode;
}

interface ComposerControlState {
  readonly view: ComposerModelView;
  readonly availableModels: ModelCatalog | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly providerAvailability:
    | RemoteControlChatProviderAvailability
    | undefined;
  readonly planMode: boolean;
  readonly fastMode: boolean;
  readonly supportsFastMode: boolean;
  readonly executionHarness: ChatThinkingProviderHint | undefined;
}

interface ToolbarControls {
  readonly pluginsSlot: ReactNode;
  readonly modelSlot: ReactNode;
  readonly thinkingSlot: ReactNode;
  readonly pendingSlot: ReactNode;
}

function ToolbarControlsGroup({
  controls,
}: {
  readonly controls: ToolbarControls;
}): ReactNode {
  return (
    <>
      {controls.pluginsSlot}
      {controls.modelSlot}
      {controls.thinkingSlot}
      {controls.pendingSlot}
    </>
  );
}

export function ChatInput(props: ChatInputProps): ReactNode {
  return (
    <ComposerTipArbiterProvider>
      <ChatInputContent {...props} />
    </ComposerTipArbiterProvider>
  );
}

function ChatInputContent({
  beforeComposer,
  afterComposer,
  chatId,
  draftKey,
  startedAsDraftKey,
  composerKey,
  voiceModeChatId = chatId,
  insertChatId = chatId,
  composerText,
  initialText,
  onDraftReady,
  initialFileReferences,
  setComposerText,
  onDraftChange,
  onFileReferencesChange,
  onPendingAttachmentsChange,
  commandsDisabled,
  editorDisabled = commandsDisabled,
  hideSubmitControl = false,
  sendBlocked = false,
  scriptActionsTarget = null,
  modChat = null,
  autoFocus = false,
  turnInFlight,
  runningTurnSendMode = 'queue',
  settingApplication,
  turnSettings,
  placeholderOverride,
  visibleStatus,
  planReview,
  onApprovePlan,
  question = null,
  onSend,
  recovery,
  attachmentsEnabled = false,
  cloudAttachmentChatId,
  deferAttachmentUploads = false,
  onStop,
  sessionId,
  workspaceLocalId,
  worktreeLocalId,
  standaloneInventoryChatId,
  searchCloudFileMentions,
  multiRepo = false,
  providerType,
  thinkingProviderHint,
  modelLabel,
  model,
  availableModels,
  modelLibraryAccess,
  hideModelBilling = false,
  providerAvailability,
  capturedHarness,
  modelHarnessLocked,
  usage,
  onSelectModel,
  modelSelectionMode,
  modelRoutingSupported = false,
  onSelectAuto,
  pluginSelections,
  inheritWorkspacePluginSelections = false,
  inheritedPluginSelections,
  pluginDefaultsRevision,
  onChangePluginSelections,
  deferredPluginPolicy,
  onPluginSelectionsApplied,
  pluginSelectionsUnavailable,
  unreadPluginSelections,
  canUsePlanMode = true,
  planHintPipelineMode = false,
  planHintReadOnly = false,
  planHintActive = true,
  githubStarPromptEnabled = true,
  planMode,
  onPlanModeChange,
  thinkingLevel,
  allowThinkingDefault = false,
  thinkingDefaultSelected = false,
  onCycleThinking,
  thinkingDisabled,
  fastMode,
  fastModeSupported,
  onFastModeChange,
  speed,
  childRepos,
  selectedRepoId,
  onSelectRepo,
  directorySessionLocked = false,
  chatControlsVisible = true,
  extraPlusItems = NO_PLUS_ITEMS,
  workflowChip,
  footerSlot,
  phoneFooterSlot,
  footerStatus,
  controlsFromFirstScreen,
}: ChatInputProps): ReactNode {
  const brand = useBrandOptional();
  const managingAppName = brand?.displayName ?? 'the desktop app';
  const guestGate = useGuestGate();
  const [closedPlanReviewId, setClosedPlanReviewId] = useState<string>();
  const [approvingPlanId, setApprovingPlanId] = useState<string>();
  const approvingPlanRef = useRef<string | undefined>(undefined);
  const [planApprovalError, setPlanApprovalError] = useState<{
    requestId: string;
    chatId: string | undefined;
    message: string;
    persistsAfterReview: boolean;
  }>();
  const [planApprovalErrorScope, setPlanApprovalErrorScope] = useState({
    chatId,
    turnInFlight,
  });
  if (
    planApprovalErrorScope.chatId !== chatId ||
    planApprovalErrorScope.turnInFlight !== turnInFlight
  ) {
    setPlanApprovalErrorScope({ chatId, turnInFlight });
    setPlanApprovalError(undefined);
  }
  const [stopSentScope, setStopSentScope] = useState<string | null>(null);
  const stopScope = turnInFlight ? (chatId ?? '') : null;
  const stopSent = stopScope !== null && stopSentScope === stopScope;
  if (stopSentScope !== null && stopSentScope !== stopScope) {
    setStopSentScope(null);
  }
  useEffect(() => {
    if (stopSentScope === null) return undefined;
    const lapse = setTimeout(() => setStopSentScope(null), STOP_SENT_LAPSE_MS);
    return (): void => clearTimeout(lapse);
  }, [stopSentScope]);
  const voiceMode = useComposerVoiceMode(
    workspaceLocalId && worktreeLocalId && voiceModeChatId
      ? {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          chatId: voiceModeChatId,
        }
      : null,
    Boolean(workspaceLocalId && worktreeLocalId && voiceModeChatId),
  );
  const voiceModeActive = voiceMode?.active === true;
  const planReviewAvailable = planReview != null && onApprovePlan !== undefined;
  const planReviewCopy = usePinnedPlanCopy(
    planReview != null &&
      onApprovePlan !== undefined &&
      workspaceLocalId &&
      worktreeLocalId
      ? {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          planId: planReview.planId,
          revisionNumber: planReview.revisionNumber,
        }
      : null,
  );
  const planReviewOpen =
    planReviewAvailable && closedPlanReviewId !== planReview.requestId;
  const onAnswerQuestion = question?.onAnswer;
  const questionPrompt = useQuestionPrompt({
    requestId: question?.requestId ?? '',
    questions: question?.questions ?? NO_QUESTIONS,
    onSubmit: useCallback(
      (answers: RemoteControlAskUserQuestionAnswer[]): void =>
        onAnswerQuestion?.(answers),
      [onAnswerQuestion],
    ),
  });
  const questionPromptClosed = useQuestionPromptClosed(question?.requestId);
  const questionPromptOpen = question !== null && !questionPromptClosed;
  const questionReady = question !== null && !questionPromptOpen;
  const questionLocked =
    question === null ||
    question.busy !== null ||
    question.locked ||
    question.readOnlyHint !== undefined;
  const [questionFocusRequest, setQuestionFocusRequest] = useState(0);
  const closeQuestionPrompt = (): void => {
    if (question) setQuestionPromptClosed(question.requestId, true);
    setQuestionFocusRequest((count) => count + 1);
  };
  const reopenQuestionPrompt = (): void => {
    if (question) setQuestionPromptClosed(question.requestId, false);
    setQuestionFocusRequest((count) => count + 1);
  };
  const skipQuestion = (): void => {
    questionPrompt.discard();
    question?.onSkip();
  };
  const approvePlan = (): void => {
    if (
      !planReview ||
      !onApprovePlan ||
      commandsDisabled ||
      sendBlocked ||
      turnInFlight ||
      approvingPlanRef.current
    )
      return;
    const { requestId, planId, revisionNumber } = planReview;
    approvingPlanRef.current = requestId;
    setApprovingPlanId(requestId);
    setPlanApprovalError(undefined);
    void onApprovePlan({ requestId, planId, revisionNumber })
      .catch((error: unknown) => {
        const outcome =
          error instanceof PlanApprovalOutcomeError ? error : undefined;
        setPlanApprovalError({
          requestId,
          chatId,
          message: outcome?.message ?? 'Could not approve the plan. Try again.',
          persistsAfterReview: outcome?.persistsAfterReview ?? false,
        });
      })
      .finally(() => {
        approvingPlanRef.current = undefined;
        setApprovingPlanId(undefined);
      });
  };
  const planModeControlled = planMode !== undefined;
  const [localPlanMode, setLocalPlanMode] = useState(false);
  const effectivePlanMode = planModeControlled ? planMode : localPlanMode;

  const thinkingControlled = thinkingLevel !== undefined;
  const [localThinkingLevel, setLocalThinkingLevel] =
    useState<ThinkingLevel>('off');
  const effectiveThinkingLevel = thinkingControlled
    ? thinkingLevel
    : localThinkingLevel;
  const effectiveThinkingDisabled = thinkingDisabled ?? commandsDisabled;

  const fastModeControlled = fastMode !== undefined;
  const [localFastMode, setLocalFastMode] = useState(false);
  const effectiveFastMode = fastModeControlled ? fastMode : localFastMode;
  const selectionMetadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: model,
    executionHarness: capturedHarness,
    providerHint: providerType,
  });
  const executionHarness = selectionMetadata.executionHarness ?? providerType;
  const supportsFastMode = fastModeSupported ?? executionHarness === 'codex';

  const directoryOptions = childRepos ?? [];
  const showDirectoryPicker =
    multiRepo && directoryOptions.length > 0 && onSelectRepo !== undefined;

  const editorRef = useRef<RemoteControlSlateEditorHandle | null>(null);
  const [composerTools] = useState((): ChatInputComposerTools => ({
    focusComposer: (): void => editorRef.current?.focus(),
  }));
  const scriptTypeaheadRef = useRef<RemoteControlScriptTypeaheadHandle | null>(
    null,
  );
  const scriptAnchorRef = useRef<HTMLSpanElement | null>(null);
  const scriptTypeaheadActive =
    scriptActionsTarget !== null && !commandsDisabled;
  const handleScriptKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      scriptTypeaheadRef.current?.handleKeyDown(event);
    },
    [],
  );
  const handleScriptSelectionChange = useCallback((): void => {
    scriptTypeaheadRef.current?.onSelectionChange();
  }, []);
  const getScriptSelection = useCallback(
    () => editorRef.current?.editor.selection,
    [],
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentSequenceRef = useRef(0);
  const attachmentUploadQueueRef = useRef<string[]>([]);
  const activeAttachmentUploadsRef = useRef(0);
  const sendingAttachmentIdsRef = useRef(new Set<string>());
  const detachedSendingAttachmentsRef = useRef(
    new Map<string, CloudAttachmentTarget & { attachmentId: string }>(),
  );
  const directClient = useDirectComposerClient();
  const client = useOptionalCanopyClient();
  const draftKeyOf = useChatDraftKey();
  const clientRef = useRef(client);
  useLayoutEffect(() => {
    clientRef.current = client;
  }, [client]);
  const draftScope = JSON.stringify([cloudAttachmentChatId]);
  const drainAttachmentUploadQueueRef = useRef<() => void>((): void => {});
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const fileDragDepthRef = useRef(0);
  const [pendingAttachments, setPendingAttachments] = useState<
    PendingCloudAttachment[]
  >(() =>
    draftKey === undefined ? [] : chatDraftFiles(draftKey, startedAsDraftKey),
  );
  const [attachmentIngestionError, setAttachmentIngestionError] = useState<
    string | null
  >(null);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  const saveDraftFiles = useCallback((): void => {
    if (draftKey === undefined) return;
    saveChatDraft(draftKey, {
      files: pendingAttachmentsRef.current.filter(
        ({ localId }) => !sendingAttachmentIdsRef.current.has(localId),
      ),
    });
  }, [draftKey]);
  const saveDraftFilesRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    saveDraftFilesRef.current = saveDraftFiles;
    return (): void => {
      saveDraftFilesRef.current = null;
    };
  }, [saveDraftFiles]);
  useEffect(() => {
    saveDraftFiles();
  }, [pendingAttachments, saveDraftFiles]);
  const inputRevisionRef = useRef(0);
  const recoveryHostRef = useRef(recovery);
  useLayoutEffect(() => {
    recoveryHostRef.current = recovery;
  }, [recovery]);
  const hasPendingAttachments = pendingAttachments.length > 0;
  useEffect(() => {
    onPendingAttachmentsChange?.(hasPendingAttachments);
  }, [hasPendingAttachments, onPendingAttachmentsChange]);
  useEffect(
    () => (): void => onPendingAttachmentsChange?.(false),
    [onPendingAttachmentsChange],
  );
  const [draftFileReferences, setDraftFileReferences] = useState({
    chatId,
    references: initialFileReferences ?? [],
  });
  const currentFileReferences = useMemo(
    () =>
      draftFileReferences.chatId === chatId
        ? draftFileReferences.references
        : (initialFileReferences ?? []),
    [chatId, draftFileReferences, initialFileReferences],
  );
  const observedEditorDraftRef = useRef({
    scope: draftScope,
    text: composerText,
    fileReferences: initialFileReferences ?? [],
  });
  useLayoutEffect(() => {
    if (observedEditorDraftRef.current.scope !== draftScope) {
      observedEditorDraftRef.current = {
        scope: draftScope,
        text: composerText,
        fileReferences: initialFileReferences ?? [],
      };
    }
  }, [composerText, initialFileReferences, draftScope]);
  const handleTextChange = useCallback(
    (text: string): void => {
      if (observedEditorDraftRef.current.text !== text) {
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        observedEditorDraftRef.current.text = text;
      }
      setComposerText(text);
    },
    [setComposerText],
  );
  const replaceScriptDraft = useCallback(
    (text: string): void => {
      editorRef.current?.replaceDraft(text, []);
      handleTextChange(text);
      editorRef.current?.focus();
    },
    [handleTextChange],
  );
  const clearDraft = useCallback((): void => {
    editorRef.current?.reset();
    handleTextChange('');
    editorRef.current?.focus();
  }, [handleTextChange]);
  const takeQuestionText = useCallback((): string => {
    const text = editorRef.current?.serialize().text ?? '';
    if (!text.trim()) return '';
    editorRef.current?.reset();
    handleTextChange('');
    return text;
  }, [handleTextChange]);
  const handleFileReferencesChange = useCallback(
    (references: SerializedFileReference[]): void => {
      if (
        JSON.stringify(observedEditorDraftRef.current.fileReferences) !==
        JSON.stringify(references)
      ) {
        observedEditorDraftRef.current.fileReferences = references;
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
      }
      setDraftFileReferences({ chatId, references });
      onFileReferencesChange?.(references);
    },
    [chatId, onFileReferencesChange],
  );
  const handleDraftChange = useCallback(
    (draft: {
      readonly text: string;
      readonly fileReferences: readonly SerializedFileReference[];
    }): void => {
      const references = draft.fileReferences.map((reference) => ({
        ...reference,
      }));
      if (
        observedEditorDraftRef.current.text !== draft.text ||
        JSON.stringify(observedEditorDraftRef.current.fileReferences) !==
          JSON.stringify(references)
      ) {
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        observedEditorDraftRef.current = {
          scope: draftScope,
          text: draft.text,
          fileReferences: references,
        };
      }
      setDraftFileReferences({ chatId, references });
      if (onDraftChange)
        onDraftChange({ text: draft.text, fileReferences: references });
      else {
        setComposerText(draft.text);
        onFileReferencesChange?.(references);
      }
    },
    [
      chatId,
      draftScope,
      onDraftChange,
      onFileReferencesChange,
      setComposerText,
    ],
  );
  const attachmentCount = countComposerCloudAttachments(
    pendingAttachments,
    currentFileReferences,
  );
  const replacePendingAttachments = useCallback(
    (
      update:
        | PendingCloudAttachment[]
        | ((current: PendingCloudAttachment[]) => PendingCloudAttachment[]),
    ): void => {
      const next =
        typeof update === 'function'
          ? update(pendingAttachmentsRef.current)
          : update;
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [],
  );

  const updatePendingAttachment = useCallback(
    (localId: string, update: Partial<PendingCloudAttachment>): void => {
      replacePendingAttachments((current) =>
        current.map((attachment) =>
          attachment.localId === localId
            ? { ...attachment, ...update }
            : attachment,
        ),
      );
    },
    [replacePendingAttachments],
  );

  const runAttachmentUpload = useCallback(
    async (attachment: PendingCloudAttachment): Promise<void> => {
      const abort = new AbortController();
      try {
        if (!cloudAttachmentChatId) return;
        updatePendingAttachment(attachment.localId, {
          state: 'uploading',
          error: undefined,
          abort,
        });
        if (client === null || !workspaceLocalId) {
          throw new Error('Attachment upload failed');
        }
        const uploaded = await uploadComposerAttachment(client, {
          workspaceLocalId,
          worktreeLocalId,
          chatId: cloudAttachmentChatId,
          file: attachment.file,
          signal: abort.signal,
        });
        if (abort.signal.aborted) {
          await client
            .command('chat.attachments.delete', {
              workspaceLocalId,
              chatId: cloudAttachmentChatId,
              attachmentId: uploaded.attachmentId,
            })
            .catch(() => undefined);
          return;
        }
        updatePendingAttachment(attachment.localId, {
          state: 'ready',
          uploaded,
          abort: undefined,
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        updatePendingAttachment(attachment.localId, {
          state: 'error',
          error:
            error instanceof Error ? error.message : 'Attachment upload failed',
          retryable: isRetryableCloudAttachmentError(error),
          abort: undefined,
        });
      } finally {
        activeAttachmentUploadsRef.current -= 1;
        drainAttachmentUploadQueueRef.current();
      }
    },
    [
      client,
      cloudAttachmentChatId,
      updatePendingAttachment,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );

  const drainAttachmentUploadQueue = useCallback((): void => {
    if (commandsDisabled || !attachmentsEnabled || !cloudAttachmentChatId) {
      return;
    }
    while (
      activeAttachmentUploadsRef.current < MAX_CONCURRENT_ATTACHMENT_UPLOADS
    ) {
      const localId = attachmentUploadQueueRef.current.shift();
      if (localId === undefined) return;
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) =>
          candidate.localId === localId && candidate.state === 'uploading',
      );
      if (!attachment) continue;
      activeAttachmentUploadsRef.current += 1;
      void runAttachmentUpload(attachment);
    }
  }, [
    attachmentsEnabled,
    cloudAttachmentChatId,
    commandsDisabled,
    runAttachmentUpload,
  ]);
  useEffect(() => {
    drainAttachmentUploadQueueRef.current = drainAttachmentUploadQueue;
    drainAttachmentUploadQueue();
  }, [drainAttachmentUploadQueue]);

  const enqueueAttachmentUpload = useCallback(
    (attachment: PendingCloudAttachment): void => {
      updatePendingAttachment(attachment.localId, {
        state: 'uploading',
        error: undefined,
        abort: undefined,
      });
      attachmentUploadQueueRef.current.push(attachment.localId);
      drainAttachmentUploadQueue();
    },
    [drainAttachmentUploadQueue, updatePendingAttachment],
  );

  const draftSnapshot = useCallback((): GuestDraftSnapshot => {
    const handle = editorRef.current;
    const payload =
      handle && typeof handle.serialize === 'function'
        ? handle.serialize()
        : { text: composerText, fileReferences: [] };
    return {
      target: chatId ? { kind: 'chat', chatId } : { kind: 'new-task' },
      text: payload.text,
      fileReferences: payload.fileReferences,
      ...(model !== undefined ? { modelId: model } : {}),
    };
  }, [chatId, composerText, model]);

  useEffect(
    () =>
      guestGate.registerAttachmentDraftSource(
        chatId ? { kind: 'chat', chatId } : { kind: 'new-task' },
        draftSnapshot,
      ),
    [chatId, draftSnapshot, guestGate],
  );

  const addAttachmentFiles = useCallback(
    (files: readonly File[]): void => {
      if (guestGate.interceptAttachment(draftSnapshot())) return;
      if (
        commandsDisabled ||
        !attachmentsEnabled ||
        (!cloudAttachmentChatId && !deferAttachmentUploads)
      ) {
        return;
      }
      const remaining =
        CLOUD_ATTACHMENTS_MAX_PER_MESSAGE -
        countComposerCloudAttachments(
          pendingAttachmentsRef.current,
          editorRef.current?.serialize().fileReferences ??
            currentFileReferences,
        );
      setAttachmentIngestionError(
        files.length > Math.max(0, remaining) ? TOO_MANY_FILES : null,
      );
      for (const file of files.slice(0, Math.max(0, remaining))) {
        attachmentSequenceRef.current += 1;
        const localId = `cloud-attachment-${Date.now()}-${attachmentSequenceRef.current}`;
        const validationError = !isCloudAttachmentFilename(file.name)
          ? 'Attachment filename is not supported'
          : file.size === 0
            ? 'Attachment is empty'
            : file.size > CLOUD_ATTACHMENT_MAX_BYTES
              ? 'Attachment is too large'
              : !isCloudAttachmentMediaType(file.type)
                ? 'Attachment type is not supported'
                : undefined;
        const attachment: PendingCloudAttachment = {
          localId,
          file,
          filename: file.name || 'Pasted image',
          sizeBytes: file.size,
          mediaType: file.type,
          state: validationError
            ? 'error'
            : deferAttachmentUploads
              ? 'staged'
              : 'uploading',
          error: validationError,
          retryable: validationError === undefined,
        };
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        replacePendingAttachments((current) => [...current, attachment]);
        if (!validationError && !deferAttachmentUploads) {
          enqueueAttachmentUpload(attachment);
        }
      }
    },
    [
      attachmentsEnabled,
      cloudAttachmentChatId,
      commandsDisabled,
      currentFileReferences,
      deferAttachmentUploads,
      draftSnapshot,
      enqueueAttachmentUpload,
      guestGate,
      replacePendingAttachments,
    ],
  );

  const fileDropEnabled =
    guestGate.isGuest || (!commandsDisabled && attachmentsEnabled);

  const resetFileDrag = useCallback((): void => {
    fileDragDepthRef.current = 0;
    setIsDraggingFiles(false);
  }, []);

  const handleFileDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!fileDropEnabled || !dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      fileDragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [fileDropEnabled],
  );

  const handleFileDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (fileDragDepthRef.current === 0) return;
      event.preventDefault();
      fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
      if (fileDragDepthRef.current === 0) {
        setIsDraggingFiles(false);
      }
    },
    [],
  );

  const handleFileDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!fileDropEnabled || !dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [fileDropEnabled],
  );

  const handleFileDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      resetFileDrag();
      if (!fileDropEnabled) return;
      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      event.preventDefault();
      addAttachmentFiles(files);
    },
    [addAttachmentFiles, fileDropEnabled, resetFileDrag],
  );

  useEffect(() => {
    if (!isDraggingFiles) return undefined;
    window.addEventListener('dragend', resetFileDrag);
    window.addEventListener('drop', resetFileDrag);
    return (): void => {
      window.removeEventListener('dragend', resetFileDrag);
      window.removeEventListener('drop', resetFileDrag);
    };
  }, [isDraggingFiles, resetFileDrag]);

  const showFileDropOverlay =
    !guestGate.isGuest && isDraggingFiles && fileDropEnabled;

  const removePendingAttachment = useCallback(
    (localId: string): void => {
      if (sendingAttachmentIdsRef.current.has(localId)) return;
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) => candidate.localId === localId,
      );
      if (!attachment) return;
      const host = recoveryHostRef.current;
      inputRevisionRef.current += 1;
      if (host) host.store.noteUserInput(host.targetKey);
      replacePendingAttachments((current) =>
        current.filter((candidate) => candidate.localId !== localId),
      );
      attachmentUploadQueueRef.current =
        attachmentUploadQueueRef.current.filter(
          (candidate) => candidate !== localId,
        );
      attachment.abort?.abort();
      if (
        attachment.uploaded &&
        cloudAttachmentChatId &&
        workspaceLocalId &&
        !attachment.sendStarted
      ) {
        void client
          ?.command('chat.attachments.delete', {
            workspaceLocalId,
            chatId: cloudAttachmentChatId,
            attachmentId: attachment.uploaded.attachmentId,
          })
          .catch(() => undefined);
      }
    },
    [
      client,
      cloudAttachmentChatId,
      replacePendingAttachments,
      workspaceLocalId,
    ],
  );

  const retryPendingAttachment = useCallback(
    (localId: string): void => {
      if (commandsDisabled || !attachmentsEnabled || !cloudAttachmentChatId) {
        return;
      }
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) => candidate.localId === localId,
      );
      if (attachment) enqueueAttachmentUpload(attachment);
    },
    [
      attachmentsEnabled,
      cloudAttachmentChatId,
      commandsDisabled,
      enqueueAttachmentUpload,
    ],
  );

  const cleanupPendingAttachments = useCallback(
    (
      target: CloudAttachmentTarget | undefined,
      clearLocalState: boolean,
    ): void => {
      attachmentUploadQueueRef.current = [];
      for (const attachment of pendingAttachmentsRef.current) {
        attachment.abort?.abort();
        if (attachment.uploaded && target) {
          if (
            attachment.sendStarted ||
            sendingAttachmentIdsRef.current.has(attachment.localId)
          ) {
            if (
              !detachedSendingAttachmentsRef.current.has(attachment.localId)
            ) {
              detachedSendingAttachmentsRef.current.set(attachment.localId, {
                ...target,
                attachmentId: attachment.uploaded.attachmentId,
              });
            }
            continue;
          }
          void clientRef.current
            ?.command('chat.attachments.delete', {
              ...target,
              attachmentId: attachment.uploaded.attachmentId,
            })
            .catch(() => undefined);
        }
      }
      if (clearLocalState) replacePendingAttachments([]);
    },
    [replacePendingAttachments],
  );
  const attachmentTarget = useMemo<CloudAttachmentTarget | undefined>(
    () =>
      cloudAttachmentChatId && workspaceLocalId
        ? { workspaceLocalId, chatId: cloudAttachmentChatId }
        : undefined,
    [cloudAttachmentChatId, workspaceLocalId],
  );
  const previousAttachmentChatIdRef = useRef(attachmentTarget);
  useEffect(() => {
    const previousAttachmentChatId = previousAttachmentChatIdRef.current;
    previousAttachmentChatIdRef.current = attachmentTarget;
    if (previousAttachmentChatId === attachmentTarget) return;
    saveDraftFiles();
    cleanupPendingAttachments(previousAttachmentChatId, true);
    if (draftKey !== undefined)
      replacePendingAttachments(chatDraftFiles(draftKey));
  }, [
    attachmentTarget,
    cleanupPendingAttachments,
    draftKey,
    replacePendingAttachments,
    saveDraftFiles,
  ]);
  useEffect(
    () => () => {
      cleanupPendingAttachments(previousAttachmentChatIdRef.current, false);
    },
    [cleanupPendingAttachments],
  );
  useEffect(() => {
    if (draftKey === undefined) return;
    for (const attachment of pendingAttachmentsRef.current)
      if (
        attachment.state === 'uploading' &&
        attachment.abort?.signal.aborted !== false &&
        !attachmentUploadQueueRef.current.includes(attachment.localId)
      )
        enqueueAttachmentUpload(attachment);
  }, [attachmentTarget, draftKey, enqueueAttachmentUpload]);
  const takeFiles = useCallback((): void => {
    if (draftKey === undefined) return;
    const held = new Set(
      pendingAttachmentsRef.current.flatMap(({ localId, file }) =>
        sendingAttachmentIdsRef.current.has(localId) ? [] : [file],
      ),
    );
    const returned = takeReturnedFiles(draftKey).filter(
      ({ file }) => !held.has(file),
    );
    if (returned.length === 0) return;
    const host = recoveryHostRef.current;
    inputRevisionRef.current += 1;
    if (host) host.store.noteUserInput(host.targetKey);
    replacePendingAttachments((current) => [...current, ...returned]);
    saveDraftFiles();
    if (
      pendingAttachmentsRef.current.length > CLOUD_ATTACHMENTS_MAX_PER_MESSAGE
    )
      setAttachmentIngestionError(TOO_MANY_FILES);
    for (const attachment of returned)
      if (attachment.state === 'uploading') enqueueAttachmentUpload(attachment);
  }, [
    draftKey,
    enqueueAttachmentUpload,
    replacePendingAttachments,
    saveDraftFiles,
  ]);
  const takeFilesRef = useRef(takeFiles);
  useLayoutEffect(() => {
    takeFilesRef.current = takeFiles;
  }, [takeFiles]);
  useEffect(() => {
    const take = (): void => takeFilesRef.current();
    take();
    return onReturnedFiles(take);
  }, [draftKey]);
  const onDraftReadyRef = useRef(onDraftReady);
  useLayoutEffect(() => {
    onDraftReadyRef.current = onDraftReady;
  }, [onDraftReady]);
  const restoredHostDraftRef = useRef<{
    chatId: string | undefined;
    text: string;
    references: string;
  } | null>(null);
  useEffect(() => {
    const referencesKey = JSON.stringify(initialFileReferences ?? []);
    const restored = restoredHostDraftRef.current;
    if (
      restored !== null &&
      restored.chatId === chatId &&
      restored.text === composerText &&
      restored.references === referencesKey
    )
      return;
    restoredHostDraftRef.current = {
      chatId,
      text: composerText,
      references: referencesKey,
    };
    const handle = editorRef.current;
    if (!handle || typeof handle.serialize !== 'function') return;
    const liveText = handle.serialize().text;
    if (composerText === '') {
      if (liveText.length > 0) {
        observedEditorDraftRef.current = {
          scope: draftScope,
          text: '',
          fileReferences: [],
        };
        handle.reset();
      }
    } else if (
      liveText.length === 0 &&
      typeof handle.replaceDraft === 'function'
    ) {
      const references = initialFileReferences ?? [];
      observedEditorDraftRef.current = {
        scope: draftScope,
        text: composerText,
        fileReferences: references,
      };
      handle.replaceDraft(composerText, references);
      setDraftFileReferences({ chatId, references });
    }
    const accepted = handle.serialize();
    if (accepted.text === composerText)
      onDraftReadyRef.current?.(accepted, () => handle.focus());
  }, [chatId, composerText, initialFileReferences, draftScope]);
  const takeReturned = useCallback((): void => {
    const handle = editorRef.current;
    if (
      insertChatId === undefined ||
      typeof handle?.replaceDraft !== 'function'
    )
      return;
    const returned = takeReturnedSends(draftKeyOf(insertChatId));
    if (returned.length === 0) return;
    const draft = withReturnedSends(handle.serialize(), returned);
    handle.replaceDraft(draft.text, [...draft.fileReferences]);
    handleDraftChange(draft);
  }, [draftKeyOf, handleDraftChange, insertChatId]);
  const takeReturnedRef = useRef(takeReturned);
  useLayoutEffect(() => {
    takeReturnedRef.current = takeReturned;
  }, [takeReturned]);
  useEffect(() => {
    const take = (): void => takeReturnedRef.current();
    take();
    return onReturnedSend(take);
  }, [draftKeyOf, insertChatId]);
  const composerScopeKey = JSON.stringify([
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
    chatId ?? cloudAttachmentChatId,
  ]);
  const editorScopeKey = JSON.stringify([
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
    composerKey ?? chatId ?? cloudAttachmentChatId,
  ]);
  const pendingInsertRef = useRef<{ text: string; scopeKey: string } | null>(
    null,
  );
  const commandGenerationRef = useRef(0);
  useLayoutEffect(
    () => (): void => {
      commandGenerationRef.current += 1;
      pendingInsertRef.current = null;
    },
    [composerScopeKey, commandsDisabled],
  );
  const pendingChatTextRef = useRef<
    Array<{ chatId: string | undefined; text: string }>
  >([]);
  const pendingFileReferencesRef = useRef<
    Array<{ chatId: string | undefined; ref: SerializedFileReference }>
  >([]);
  const didAutoFocusRef = useRef(false);
  const autoFocusRef = useRef(autoFocus);
  useEffect(() => {
    autoFocusRef.current = autoFocus;
  }, [autoFocus]);

  const attachEditorRef = useCallback(
    (handle: RemoteControlSlateEditorHandle | null): void => {
      editorRef.current = handle;
      if (handle) queueMicrotask(() => takeReturnedRef.current());
      if (
        handle &&
        typeof handle.insertSlashCommand === 'function' &&
        pendingInsertRef.current !== null
      ) {
        const pending = pendingInsertRef.current;
        pendingInsertRef.current = null;
        if (pending.scopeKey === composerScopeKey && !commandsDisabled)
          handle.insertSlashCommand(pending.text);
      }
      if (handle) {
        for (const item of pendingChatTextRef.current.splice(0)) {
          if (item.chatId !== insertChatId) continue;
          handle.appendText(item.text);
          handle.focus();
        }
      }
      if (handle && typeof handle.insertFileReference === 'function') {
        for (const item of pendingFileReferencesRef.current.splice(0)) {
          if (item.chatId === chatId) handle.insertFileReference(item.ref);
        }
      }
      if (handle && typeof handle.serialize === 'function')
        onDraftReadyRef.current?.(handle.serialize(), () => handle.focus());
      if (
        handle &&
        autoFocusRef.current &&
        !didAutoFocusRef.current &&
        typeof handle.focus === 'function'
      ) {
        didAutoFocusRef.current = true;
        if (!focusIsIntentionallyElsewhere()) {
          handle.focus();
        }
      }
    },
    [chatId, composerScopeKey, commandsDisabled, insertChatId],
  );

  const canSubmitPayload = useCallback(
    (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): boolean => {
      if (commandsDisabled || sendBlocked) return false;
      const attachments = pendingAttachmentsRef.current;
      if (
        attachments.some(
          (attachment) =>
            attachment.state !== 'ready' && attachment.state !== 'staged',
        )
      )
        return false;
      return composerHasSendableContent({
        text: payload.text,
        fileReferenceCount: payload.fileReferences.length,
        attachmentCount: attachments.filter(
          (attachment) =>
            (attachment.uploaded !== undefined ||
              attachment.state === 'staged') &&
            !sendingAttachmentIdsRef.current.has(attachment.localId),
        ).length,
      });
    },
    [commandsDisabled, sendBlocked],
  );
  const draftHasSendableContent = composerHasSendableContent({
    text: composerText,
    fileReferenceCount: currentFileReferences.length,
    attachmentCount: pendingAttachments.filter(
      (attachment) =>
        attachment.uploaded !== undefined || attachment.state === 'staged',
    ).length,
  });
  const sendDisabled =
    commandsDisabled ||
    sendBlocked ||
    !draftHasSendableContent ||
    pendingAttachments.some(
      (attachment) =>
        attachment.state !== 'ready' && attachment.state !== 'staged',
    );
  const queuedWhileReconnecting =
    visibleStatus === 'reconnecting' && !commandsDisabled;

  const effectiveThinkingLevels = useMemo<readonly ThinkingLevel[]>(
    () =>
      composerThinkingLevels(
        availableModels,
        model,
        thinkingProviderHint,
        providerType,
        capturedHarness,
      ),
    [
      availableModels,
      capturedHarness,
      model,
      providerType,
      thinkingProviderHint,
    ],
  );
  const autoSelected =
    onSelectAuto !== undefined && modelSelectionMode === 'auto';
  const cloudWallet = useCloudComposerWallet();
  const isCloudScope = Boolean(
    workspaceLocalId && isCloudLocalId(workspaceLocalId),
  );
  const firstScreenShell = useContext(FirstScreenShellStateContext);
  const gatewayNotice =
    workspaceLocalId === undefined ||
    (isCloudScope && firstScreenShell?.catalogLanded(workspaceLocalId) === true)
      ? cloudWallet?.modelGatewayNotice
      : undefined;
  const controlsView = resolveComposerModelView(
    {
      isGuest: guestGate.isGuest,
      availableModels,
      model,
      modelLabel,
      providerType,
      thinkingProviderHint,
      capturedHarness,
      thinkingLevel: effectiveThinkingLevel,
      thinkingDefaultSelected,
      canSelectModel: onSelectModel !== undefined,
      hasModelNotice: gatewayNotice !== undefined,
      commandsDisabled,
      autoSelected,
      pluginSelections,
    },
    effectiveThinkingLevels,
  );
  const usageModel = usage?.model ?? model;
  const usageCatalogModel = useMemo(
    () =>
      resolveModelSelectionMetadata({
        catalog: availableModels,
        selection: usageModel,
        executionHarness: capturedHarness,
      }).metadataRow,
    [availableModels, usageModel, capturedHarness],
  );
  const catalogContextWindow = usageCatalogModel?.contextWindow;
  const usageModelLabel =
    usageCatalogModel?.label ?? (usageModel === model ? modelLabel : undefined);
  const usageIndicatorIsCodex = resolveUsageIndicatorIsCodex(
    executionHarness,
    availableModels,
    model,
  );
  const usageIndicatorUsage = useMemo<UsageIndicatorUsage | undefined>(
    () => toUsageIndicatorUsage(usage, catalogContextWindow, model),
    [usage, catalogContextWindow, model],
  );
  const seededUsageIndicatorUsage = useMemo<UsageIndicatorUsage | undefined>(
    () =>
      catalogContextWindow !== undefined && catalogContextWindow > 0
        ? {
            contextTokens: 0,
            contextWindow: catalogContextWindow,
            totalCostUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            durationMs: 0,
            numTurns: 0,
            model: model ?? '',
          }
        : undefined,
    [catalogContextWindow, model],
  );

  const togglePlanMode = useCallback((): void => {
    if (planModeControlled) {
      onPlanModeChange?.(!effectivePlanMode);
      return;
    }
    setLocalPlanMode((prev) => !prev);
  }, [planModeControlled, onPlanModeChange, effectivePlanMode]);

  const changeThinking = useCallback(
    (next: ThinkingSetting): void => {
      if (effectiveThinkingDisabled) return;
      if (thinkingControlled) {
        onCycleThinking?.(next);
        return;
      }
      if (next !== 'default') setLocalThinkingLevel(next);
    },
    [effectiveThinkingDisabled, onCycleThinking, thinkingControlled],
  );

  const toggleFastMode = useCallback((): void => {
    if (fastModeControlled) {
      onFastModeChange?.(!effectiveFastMode);
      return;
    }
    setLocalFastMode((prev) => !prev);
  }, [fastModeControlled, onFastModeChange, effectiveFastMode]);

  const canQueryEditorCatalog = Boolean(
    directClient !== null &&
    workspaceLocalId &&
    worktreeLocalId &&
    isRemoteControlInvocableWorkspace(workspaceLocalId),
  );

  const refreshModels = useMemo(
    () =>
      client !== null && workspaceLocalId && !isCloudScope
        ? (): void => {
            void client
              .command('models.refresh', { workspaceLocalId })
              .catch(() => undefined);
          }
        : undefined,
    [client, isCloudScope, workspaceLocalId],
  );
  const invocableCatalog =
    workspaceLocalId !== undefined &&
    client !== null &&
    (client.capabilitiesFor?.(workspaceLocalId) ?? client.capabilities)
      .chatInvocableCatalog === true;
  const composerCredits = useCloudComposerAiCreditsBalance({
    enabled:
      cloudWallet !== null &&
      isCloudScope &&
      workspaceLocalId !== undefined &&
      chatControlsVisible &&
      cloudWallet.isPersonalWorkspace(workspaceLocalId),
    identityKey: cloudWallet?.identityKey ?? '',
    turnInFlight,
  });
  const autoAvailability = useBrowserModelRoutingAvailability(
    isCloudScope || modelRoutingSupported,
  );
  const composerModelLibrary = useComposerModelLibrary({
    catalog: availableModels,
    access: modelLibraryAccess,
    cloudScope: isCloudScope,
    cloudPersonal:
      cloudWallet !== null &&
      workspaceLocalId !== undefined &&
      cloudWallet.isPersonalWorkspace(workspaceLocalId),
    chatId,
    currentModel: model,
    onSelectModel,
    draftSnapshot,
  });
  const showGatewayNotice =
    chatControlsVisible &&
    !guestGate.isGuest &&
    !composerModelLibrary.loading &&
    availableModels?.length === 0 &&
    gatewayNotice !== undefined;
  const autoOption = useMemo<ModelPickerAutoOption | undefined>(() => {
    if (
      !onSelectAuto ||
      (!autoAvailability.offered && modelSelectionMode !== 'auto')
    ) {
      return undefined;
    }
    return {
      selected: modelSelectionMode === 'auto',
      onSelect: onSelectAuto,
      ...(autoAvailability.unavailableReason
        ? { unavailableReason: autoAvailability.unavailableReason }
        : {}),
      ...(autoAvailability.unavailableAction
        ? { unavailableAction: autoAvailability.unavailableAction }
        : {}),
    };
  }, [
    autoAvailability.offered,
    autoAvailability.unavailableAction,
    autoAvailability.unavailableReason,
    modelSelectionMode,
    onSelectAuto,
  ]);
  const canQueryCapabilityCatalog = isCloudScope
    ? Boolean(sessionId && workspaceLocalId)
    : canQueryEditorCatalog;
  const canQuerySlashCatalog = isCloudScope
    ? Boolean(sessionId && workspaceLocalId)
    : canQueryEditorCatalog;
  const canQueryFileMentions = isCloudScope
    ? Boolean(
        sessionId && workspaceLocalId && chatId && searchCloudFileMentions,
      )
    : canQueryEditorCatalog;

  useEffect(() => {
    const handler = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== 'object' || detail === null) return;
      if (
        !('displayPath' in detail) ||
        typeof detail.displayPath !== 'string' ||
        detail.displayPath.length === 0
      )
        return;
      const identity = isCloudScope
        ? 'absolutePath' in detail && typeof detail.absolutePath === 'string'
          ? detail.absolutePath
          : undefined
        : 'referenceId' in detail && typeof detail.referenceId === 'string'
          ? detail.referenceId
          : undefined;
      if (!identity) return;
      const target =
        'chatId' in detail && typeof detail.chatId === 'string'
          ? detail.chatId
          : undefined;
      if (
        isCloudScope
          ? chatId === undefined || target !== chatId
          : target !== undefined && target !== chatId
      )
        return;
      const reference: SerializedFileReference = {
        displayPath: detail.displayPath,
        absolutePath: identity,
        ...('repoName' in detail && typeof detail.repoName === 'string'
          ? { repoName: detail.repoName }
          : {}),
        ...('kind' in detail && typeof detail.kind === 'string'
          ? { kind: detail.kind }
          : {}),
      };
      const handle = editorRef.current;
      if (handle && typeof handle.insertFileReference === 'function')
        handle.insertFileReference(reference);
      else pendingFileReferencesRef.current.push({ chatId, ref: reference });
    };
    document.addEventListener('canopy:insert-file-reference', handler);
    return (): void => {
      document.removeEventListener('canopy:insert-file-reference', handler);
      pendingFileReferencesRef.current = [];
    };
  }, [chatId, isCloudScope]);

  useEffect(() => {
    const handler = (event: Event): void => {
      if (
        !(event instanceof CustomEvent) ||
        !isInsertChatTextDetail(event.detail)
      )
        return;
      const detail = event.detail;
      if (
        !insertChatTextIsFor(detail, {
          chatId: insertChatId,
          ownChatOnly: isCloudScope,
        })
      )
        return;
      const handle = editorRef.current;
      if (handle) {
        handle.appendText(detail.text);
        handle.focus();
      } else
        pendingChatTextRef.current.push({
          chatId: insertChatId,
          text: detail.text,
        });
      detail.markHandled?.();
    };
    document.addEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    return () => {
      document.removeEventListener(INSERT_CHAT_TEXT_EVENT, handler);
      pendingChatTextRef.current = [];
    };
  }, [insertChatId, isCloudScope]);

  const pluginsSelectorEnabled =
    onChangePluginSelections !== undefined &&
    canQueryCapabilityCatalog &&
    !commandsDisabled;
  const [relayPluginCatalogEntry, setRelayPluginCatalogEntry] = useState<{
    client: CanopyClient;
    workspaceLocalId: string;
    worktreeLocalId: string;
    catalog: RemoteControlPluginCatalog;
  } | null>(null);
  const relayPluginCatalog =
    relayPluginCatalogEntry !== null &&
    relayPluginCatalogEntry.client === directClient &&
    relayPluginCatalogEntry.workspaceLocalId === workspaceLocalId &&
    relayPluginCatalogEntry.worktreeLocalId === worktreeLocalId
      ? relayPluginCatalogEntry.catalog
      : null;
  const relayPluginCatalogScopeRef = useRef({
    client: directClient,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  });
  useLayoutEffect(() => {
    relayPluginCatalogScopeRef.current = {
      client: directClient,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    };
  }, [directClient, sessionId, workspaceLocalId, worktreeLocalId]);
  const catalogWorkspaceId =
    cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  const cloudCatalog = useCloudCapabilityCatalog(
    sessionId,
    isCloudScope,
    catalogWorkspaceId,
  );
  const pluginCatalog = isCloudScope
    ? cloudCatalog.catalog
    : relayPluginCatalog;
  const [pluginCatalogLoads, setPluginCatalogLoads] = useState<
    readonly PluginCatalogScopeLoads<PluginCatalogLoadScope>[]
  >([]);
  const pluginCatalogLoading = isPluginCatalogLoading(pluginCatalogLoads, {
    client: directClient,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  });
  const [pluginCatalogFailure, setPluginCatalogFailure] = useState<{
    client: CanopyClient | null;
    sessionId: string | undefined;
    workspaceLocalId: string | undefined;
    worktreeLocalId: string | undefined;
  } | null>(null);
  const pluginCatalogLoadError =
    pluginCatalogFailure !== null &&
    pluginCatalogFailure.client === directClient &&
    pluginCatalogFailure.sessionId === sessionId &&
    pluginCatalogFailure.workspaceLocalId === workspaceLocalId &&
    pluginCatalogFailure.worktreeLocalId === worktreeLocalId;
  const marketplacesEnabled =
    isCloudScope && cloudCatalog.catalog?.marketplacesEnabled === true;
  const pluginPickerHarness = isCloudScope
    ? (executionHarness ??
      resolveCapabilityHarness({
        models: availableModels ?? [],
        pickerModelId: model,
        defaultModelId: availableModels?.find((option) => option.isDefault)?.id,
      }))
    : executionHarness;
  const providerScope: 'claude' | 'codex' | 'ollama' | undefined =
    executionHarness === 'claude' ||
    executionHarness === 'codex' ||
    executionHarness === 'ollama'
      ? executionHarness
      : undefined;
  const pluginCatalogLoadsRef = useRef({
    last: 0,
    latest: new Map<CanopyClient | null, Map<string, number>>(),
  });
  const refreshPluginCatalog = useCallback(
    async (
      forceRefresh = true,
      isLatestLoad: () => boolean = () => true,
    ): Promise<void> => {
      if (!workspaceLocalId) return;
      let load: Promise<void> | null = null;
      if (isCloudLocalId(workspaceLocalId)) {
        if (!sessionId) return;
        load = fetchCloudCapabilityCatalog({
          forceRefresh,
          scope: sessionId,
          ...(catalogWorkspaceId === undefined
            ? {}
            : { workspaceId: catalogWorkspaceId }),
        }).then((catalog) => {
          if (catalog === null) {
            throw new Error('The capability catalog could not be refreshed.');
          }
        });
      } else if (worktreeLocalId && directClient !== null) {
        load = directPluginCatalog(
          directClient,
          { workspaceLocalId, worktreeLocalId },
          providerScope,
        ).then((catalog) => {
          const current = relayPluginCatalogScopeRef.current;
          if (
            current.client !== directClient ||
            current.workspaceLocalId !== workspaceLocalId ||
            current.worktreeLocalId !== worktreeLocalId
          ) {
            return;
          }
          setRelayPluginCatalogEntry({
            client: directClient,
            workspaceLocalId,
            worktreeLocalId,
            catalog,
          });
        });
      }
      if (load === null) return;
      const scope = {
        client: directClient,
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      };
      setPluginCatalogLoads((loads) =>
        pluginCatalogLoadsAfterStart(loads, scope),
      );
      try {
        await load;
        const loaded = { scope, failed: false };
        const current = relayPluginCatalogScopeRef.current;
        const latest = isLatestLoad();
        setPluginCatalogFailure((shown) =>
          pluginCatalogFailureAfterLoad(shown, loaded, current, latest),
        );
      } finally {
        setPluginCatalogLoads((loads) =>
          pluginCatalogLoadsAfterSettle(loads, scope),
        );
      }
    },
    [
      catalogWorkspaceId,
      directClient,
      providerScope,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  const addMarketplaceSeam: AddMarketplaceSeam = useMemo(
    () => ({
      dialog: CloudMarketplaceAddDialog,
      onCatalogRefresh: refreshPluginCatalog,
    }),
    [refreshPluginCatalog],
  );
  const accountMcpSeam = useAccountMcpSeam(refreshPluginCatalog);
  const loadPluginCatalog = useCallback(
    (forceRefresh: boolean): void => {
      const loads = pluginCatalogLoadsRef.current;
      const forClient =
        loads.latest.get(directClient) ?? new Map<string, number>();
      loads.latest.set(directClient, forClient);
      const key = [sessionId, workspaceLocalId, worktreeLocalId].join('\u0000');
      loads.last += 1;
      const load = loads.last;
      forClient.set(key, load);
      const isLatestLoad = (): boolean => forClient.get(key) === load;
      void refreshPluginCatalog(forceRefresh, isLatestLoad).catch(() => {
        const failed = {
          scope: {
            client: directClient,
            sessionId,
            workspaceLocalId,
            worktreeLocalId,
          },
          failed: true,
        };
        const current = relayPluginCatalogScopeRef.current;
        const latest = isLatestLoad();
        setPluginCatalogFailure((shown) =>
          pluginCatalogFailureAfterLoad(shown, failed, current, latest),
        );
      });
    },
    [
      directClient,
      refreshPluginCatalog,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  const fetchPluginCatalog = useCallback((): void => {
    loadPluginCatalog(false);
  }, [loadPluginCatalog]);
  const retryPluginCatalog = useCallback((): void => {
    loadPluginCatalog(true);
  }, [loadPluginCatalog]);
  const relayCatalogNeeded =
    !isCloudScope &&
    !commandsDisabled &&
    (pluginSelections?.mcpServerRefs?.length ?? 0) > 0 &&
    relayPluginCatalog === null;
  const relayCatalogAttemptRef = useRef<{
    client: CanopyClient | null;
    key: string;
  } | null>(null);
  useEffect(() => {
    if (!relayCatalogNeeded || !worktreeLocalId) return;
    const key = `${workspaceLocalId ?? ''}\u0000${worktreeLocalId}`;
    const previous = relayCatalogAttemptRef.current;
    if (previous?.client === directClient && previous.key === key) return;
    relayCatalogAttemptRef.current = { client: directClient, key };
    fetchPluginCatalog();
  }, [
    directClient,
    fetchPluginCatalog,
    relayCatalogNeeded,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  const commandsAvailable = canQuerySlashCatalog && !commandsDisabled;
  const fileMentionsAvailable = canQueryFileMentions && !commandsDisabled;
  const workspaceDefaultPluginSelectionsByCommandRef = useRef(
    new WeakMap<
      SlashCommandOption,
      {
        workspaceId: string;
        selections: RemoteControlChatTabPluginSelections | null;
      }
    >(),
  );

  const canEnableCommands = onChangePluginSelections !== undefined;
  const draftPluginSelectionsKey =
    isCloudScope && !chatId && pluginSelections !== undefined
      ? JSON.stringify(pluginSelections)
      : null;
  const draftPluginSelectionsRef = useRef(pluginSelections);
  useLayoutEffect(() => {
    draftPluginSelectionsRef.current = pluginSelections;
  }, [pluginSelections]);

  const directInventoryEligible = Boolean(
    !isCloudScope &&
    directClient !== null &&
    worktreeLocalId &&
    workspaceLocalId &&
    isRemoteControlInvocableWorkspace(workspaceLocalId),
  );
  const directInventoryWorktreeChatId =
    directInventoryEligible && chatId ? chatId : null;
  const directInventoryStandaloneChatId =
    directInventoryEligible &&
    directInventoryWorktreeChatId === null &&
    standaloneInventoryChatId
      ? standaloneInventoryChatId
      : null;
  const directInventoryChat = useMemo<DirectInventoryChat | null>(() => {
    if (directInventoryWorktreeChatId !== null) {
      return { kind: 'worktree', chatId: directInventoryWorktreeChatId };
    }
    if (directInventoryStandaloneChatId !== null) {
      return { kind: 'standalone', chatId: directInventoryStandaloneChatId };
    }
    return null;
  }, [directInventoryStandaloneChatId, directInventoryWorktreeChatId]);

  const fetchSlashCommands = useMemo(() => {
    if (!commandsAvailable) return undefined;
    return async (): Promise<SlashCommandOption[]> => {
      if (!workspaceLocalId) return [];
      if (isCloudScope) {
        if (!sessionId || !invocableCatalog || client === null) return [];
        const modelHint =
          model === undefined ? {} : { modelDefinitionId: model };
        const list = (
          params: CatalogInvocablesListParams,
        ): Promise<CatalogInvocablesList> =>
          client.query('catalog.invocables.list', { workspaceLocalId, params });
        if (chatId) {
          return invocableRowsToCommands(
            await list({ chatId: cloudExternalIdOf(chatId), ...modelHint }),
          );
        }
        const workspaceId = cloudExternalIdOf(workspaceLocalId);
        const draftSelections =
          draftPluginSelectionsKey === null
            ? undefined
            : draftPluginSelectionsRef.current;
        const inventory = workspaceInvocableInventory(
          await list({
            workspaceId,
            ...modelHint,
            ...(draftSelections === undefined
              ? {}
              : { pluginSelections: draftSelections }),
          }),
        );
        const commands = canEnableCommands
          ? inventory.commands
          : inventory.commands.map((command) =>
              command.section === 'available'
                ? {
                    ...command,
                    disabledReason:
                      command.disabledReason ??
                      COMMAND_ENABLE_UNAVAILABLE_REASON,
                  }
                : command,
            );
        for (const command of commands) {
          workspaceDefaultPluginSelectionsByCommandRef.current.set(command, {
            workspaceId,
            selections: inventory.defaultPluginSelections,
          });
        }
        return commands;
      }
      if (!worktreeLocalId || directClient === null) return [];
      const scope = { workspaceLocalId, worktreeLocalId };
      return directInventoryChat !== null
        ? directInvocables(directClient, scope, directInventoryChat)
        : directSlashCommands(directClient, scope);
    };
  }, [
    canEnableCommands,
    client,
    commandsAvailable,
    chatId,
    directClient,
    directInventoryChat,
    draftPluginSelectionsKey,
    invocableCatalog,
    isCloudScope,
    model,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  const searchFileMentions = useMemo(() => {
    if (!fileMentionsAvailable) return undefined;
    if (isCloudScope) return searchCloudFileMentions;
    return async (query: string): Promise<FileMentionOption[]> => {
      if (!workspaceLocalId || !worktreeLocalId || directClient === null)
        return [];
      return directFileMentions(
        directClient,
        { workspaceLocalId, worktreeLocalId },
        query,
      );
    };
  }, [
    directClient,
    fileMentionsAvailable,
    isCloudScope,
    searchCloudFileMentions,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  const [composerMenuChannel] = useState(createComposerMenuChannel);
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null);
  const composerBoxRef = useRef<HTMLDivElement | null>(null);
  const [composerBox, setComposerBox] = useState<HTMLDivElement | null>(null);
  const attachComposerBox = useCallback(
    (element: HTMLDivElement | null): void => {
      composerBoxRef.current = element;
      setComposerBox(element);
    },
    [],
  );
  const threadVisible = useContext(ChatThreadVisibleContext);
  const claudeModComposer = useMemo<ClaudeModComposerAnswerer>(
    () => ({
      read: () => editorRef.current?.readDraft() ?? null,
      fill: (fill): (() => boolean) | null => {
        const handle = editorRef.current;
        const box = composerBoxRef.current;
        if (
          handle === null ||
          box === null ||
          commandsDisabled ||
          box.ownerDocument.querySelector(
            '[role="dialog"][aria-modal="true"]',
          ) !== null
        ) {
          return null;
        }
        return handle.fillDraft(fill.text, fill.mode, fill.cursor);
      },
      selection: (): string | null => readChatSelection(composerBoxRef.current),
    }),
    [commandsDisabled],
  );
  useClaudeModComposerAnswerer(
    threadVisible ? modChat : null,
    claudeModComposer,
    composerBox,
  );
  const questionFocusKey = questionPromptOpen
    ? `${question?.requestId ?? ''}:${questionPrompt.step}`
    : null;
  const questionStepHasField =
    questionPromptOpen && questionPrompt.kind === 'field';
  const handledQuestionFocusRequest = useRef(0);
  useEffect(() => {
    const requested =
      handledQuestionFocusRequest.current !== questionFocusRequest;
    handledQuestionFocusRequest.current = questionFocusRequest;
    if (questionStepHasField) return undefined;
    if (questionFocusKey === null && !requested) return undefined;
    if (!requested && window.matchMedia?.('(pointer: coarse)').matches)
      return undefined;
    const frame = requestAnimationFrame(() => {
      if (!isTypingOutside(composerBoxRef.current)) editorRef.current?.focus();
    });
    return (): void => cancelAnimationFrame(frame);
  }, [questionFocusKey, questionFocusRequest, questionStepHasField]);
  useRefocusAfterPromptClose(questionPromptOpen, {
    rootRef: composerBoxRef,
    focusEditor: (): void => editorRef.current?.focus(),
    canFocus: (): boolean =>
      window.matchMedia?.('(pointer: coarse)').matches !== true,
  });
  const statusRowRef = useRef<HTMLDivElement | null>(null);
  const statusCompact = useStatusRowCompact(statusRowRef);
  const [pluginsOpenFor, setPluginsOpenFor] = useState<string | null>(null);
  const pluginsOpen = pluginsOpenFor === composerScopeKey;
  const plusCompact = useComposerChipsCompact(composerBox);

  const [overlayScope, setOverlayScope] = useState(composerScopeKey);
  if (
    overlayScope !== composerScopeKey ||
    (commandsDisabled && !guestGate.isGuest && pluginsOpen)
  ) {
    setOverlayScope(composerScopeKey);
    setPluginsOpenFor(null);
  }
  const activeScopeRef = useRef<string | null>(composerScopeKey);
  useLayoutEffect(() => {
    activeScopeRef.current = composerScopeKey;
    return (): void => {
      activeScopeRef.current = null;
    };
  }, [composerScopeKey]);

  const prepareSlashCommand = useCallback(
    async (cmd: SlashCommandOption): Promise<SlashCommandPreparation> => {
      if (directInventoryChat !== null && directClient !== null) {
        if (
          !workspaceLocalId ||
          !worktreeLocalId ||
          !isRemoteControlInvocableCommandData(cmd.data)
        ) {
          return false;
        }
        return (
          (await directResolveInvocable(
            directClient,
            { workspaceLocalId, worktreeLocalId },
            directInventoryChat,
            cmd.data.portalInvocableEntryId,
          )) ?? false
        );
      }
      if (cmd.section !== 'available') return true;
      if (!isCapabilityInvocableEnableRef(cmd.data)) return false;
      const enableRef = cmd.data;
      if (!onChangePluginSelections) return false;
      const emptySelections: RemoteControlChatTabPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      };
      const current = pluginSelections ?? emptySelections;
      const workspaceId =
        !chatId && isCloudScope && workspaceLocalId
          ? cloudExternalIdOf(workspaceLocalId)
          : undefined;
      const defaultSnapshot =
        workspaceDefaultPluginSelectionsByCommandRef.current.get(cmd);
      const inheritedDefaults =
        inheritWorkspacePluginSelections &&
        workspaceId !== undefined &&
        defaultSnapshot?.workspaceId === workspaceId
          ? (defaultSnapshot.selections ?? undefined)
          : undefined;
      const selectionBase = inheritedDefaults
        ? mergePluginSelectionSnapshots(inheritedDefaults, current)
        : current;
      try {
        if ('sourceId' in enableRef) {
          const alreadySelected = selectionBase.skillRefs.some(
            (ref) =>
              ref.sourceId === enableRef.sourceId &&
              ref.skillName === enableRef.skillName,
          );
          await onChangePluginSelections({
            ...selectionBase,
            skillRefs: alreadySelected
              ? selectionBase.skillRefs
              : [...selectionBase.skillRefs, enableRef],
          });
        } else {
          const alreadySelected = selectionBase.pluginRefs.some(
            (ref) =>
              ref.marketplaceId === enableRef.marketplaceId &&
              ref.pluginName === enableRef.pluginName,
          );
          await onChangePluginSelections({
            ...selectionBase,
            pluginRefs: alreadySelected
              ? selectionBase.pluginRefs
              : [...selectionBase.pluginRefs, enableRef],
          });
        }
        return true;
      } catch {
        return false;
      }
    },
    [
      chatId,
      directClient,
      directInventoryChat,
      inheritWorkspacePluginSelections,
      isCloudScope,
      onChangePluginSelections,
      pluginSelections,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );

  const { selectCommand: gateMenuSelect } =
    usePendingSlashCommand(prepareSlashCommand);

  const insertCommand = useCallback(
    (cmd: SlashCommandOption): boolean => {
      const text = getSlashCommandInsertText(cmd);
      const session = composerMenuChannel.getSnapshot();
      const handle = editorRef.current;
      if (session) {
        return session.insertCommandText(text);
      } else if (handle && typeof handle.insertSlashCommand === 'function') {
        handle.insertSlashCommand(text);
      } else {
        pendingInsertRef.current = { text, scopeKey: composerScopeKey };
      }
      return true;
    },
    [composerMenuChannel, composerScopeKey],
  );

  const handleCommandSelect = useCallback(
    (
      cmd: SlashCommandOption,
      pick: ComposerMenuPick,
    ): Promise<ComposerMenuCommandOutcome> | undefined => {
      if (commandsDisabled || cmd.disabledReason !== undefined)
        return undefined;
      const generation = commandGenerationRef.current;
      return gateMenuSelect(
        cmd,
        insertCommand,
        () =>
          pick.signal.aborted || commandGenerationRef.current !== generation,
        pick.signal,
      )?.then((outcome) =>
        outcome === 'inserted'
          ? 'done'
          : outcome === 'failed'
            ? 'failed'
            : 'skipped',
      );
    },
    [gateMenuSelect, insertCommand, commandsDisabled],
  );

  const [fileReferenceError, setFileReferenceError] = useState<{
    message: string;
    text: string;
    chatId: string | undefined;
  } | null>(null);
  const sendComposerPayload = useCallback(
    async (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): Promise<void> => {
      if (isCloudScope) {
        try {
          workspaceFileReferencesForMessage(payload.fileReferences);
          setFileReferenceError(null);
        } catch (error) {
          setFileReferenceError({
            message:
              error instanceof Error
                ? error.message
                : 'Mention up to 20 workspace files per message.',
            text: composerText,
            chatId,
          });
          return;
        }
      }
      const attachments = pendingAttachmentsRef.current.filter(
        (attachment) =>
          (attachment.uploaded !== undefined ||
            attachment.state === 'staged') &&
          !sendingAttachmentIdsRef.current.has(attachment.localId),
      );
      const localIds = new Set(
        attachments.map((attachment) => attachment.localId),
      );
      const recoveryHost = recoveryHostRef.current;
      const submissionGeneration = recoveryHost?.store.beginSubmission(
        recoveryHost.targetKey,
      );
      const submittedInputRevision = inputRevisionRef.current;
      let recoveryGeneration: number | undefined;
      const onSubmissionIdentity = (userMessageId: string): void => {
        if (!recoveryHost?.canRecord) return;
        recoveryGeneration = recoveryHost.store.record(
          recoveryHost.targetKey,
          {
            editorValue: payload,
            reservedInputs: {
              attachments: attachments.map(
                (attachment): PendingCloudAttachment => {
                  const snapshot = { ...attachment };
                  delete snapshot.abort;
                  return snapshot;
                },
              ),
              clearedRevision: recoveryHost.draftRevision + 1,
            },
            outboundText: payload.text.trim(),
            userMessageId,
            priorLastUserMessageId: composerRecoveryTranscriptHead(
              recoveryHost.transcript ?? [],
            ).lastUserMessageId,
            composerCleared:
              inputRevisionRef.current === submittedInputRevision,
          },
          submissionGeneration,
        );
      };
      noteSentFiles(attachments);
      let refusedFiles: PendingCloudAttachment[] = [];
      let returnChatId: string | undefined;
      for (const localId of localIds) {
        sendingAttachmentIdsRef.current.add(localId);
      }
      replacePendingAttachments((current) =>
        current.map((attachment) =>
          localIds.has(attachment.localId)
            ? { ...attachment, sendStarted: true }
            : attachment,
        ),
      );
      try {
        const cloudAttachments = attachments.flatMap((attachment) =>
          attachment.uploaded ? [attachment.uploaded] : [],
        );
        const cloudAttachmentFiles = attachments.flatMap((attachment) =>
          attachment.state === 'staged' ? [attachment.file] : [],
        );
        await onSend({
          ...payload,
          ...(recoveryHost?.canRecord ? { onSubmissionIdentity } : {}),
          ...(cloudAttachments.length > 0 ? { cloudAttachments } : {}),
          ...(cloudAttachmentFiles.length > 0 ? { cloudAttachmentFiles } : {}),
        });
        setPlanApprovalError(undefined);
        for (const localId of localIds) {
          detachedSendingAttachmentsRef.current.delete(localId);
        }
        if (localIds.size > 0) {
          replacePendingAttachments((current) =>
            current.filter((attachment) => !localIds.has(attachment.localId)),
          );
        }
        if (recoveryHost && recoveryGeneration !== undefined) {
          recoveryHost.store.settle(
            recoveryHost.targetKey,
            recoveryGeneration,
            'accepted',
          );
        }
      } catch (error) {
        if (recoveryHost && recoveryGeneration !== undefined) {
          recoveryHost.store.release(
            recoveryHost.targetKey,
            recoveryGeneration,
          );
        }
        const refused = refusedSend(error);
        const { reason } = refused;
        returnChatId = refused.chatId;
        const discarded = reason instanceof AttachmentSendDiscardedError;
        const cancelled = discarded && reason.reason === 'cancelled';
        if (!cancelled)
          refusedFiles = attachments.map((attachment) =>
            discarded
              ? invalidatePendingAttachmentUpload(attachment)
              : { ...attachment, sendStarted: true },
          );
        if (discarded) {
          replacePendingAttachments((current) =>
            cancelled
              ? current.filter(
                  (attachment) => !localIds.has(attachment.localId),
                )
              : current.map((attachment) =>
                  localIds.has(attachment.localId)
                    ? invalidatePendingAttachmentUpload(attachment)
                    : attachment,
                ),
          );
        }
        for (const localId of localIds) {
          const detached = detachedSendingAttachmentsRef.current.get(localId);
          if (!detached) continue;
          detachedSendingAttachmentsRef.current.delete(localId);
        }
      } finally {
        for (const localId of localIds) {
          sendingAttachmentIdsRef.current.delete(localId);
        }
        saveDraftFilesRef.current?.();
        if (returnChatId !== undefined)
          returnFiles(
            draftKeyOf(returnChatId),
            filesToUpload(refusedFiles, false),
          );
        else if (draftKey !== undefined) returnFiles(draftKey, refusedFiles);
      }
    },
    [
      chatId,
      composerText,
      draftKey,
      draftKeyOf,
      isCloudScope,
      onSend,
      replacePendingAttachments,
    ],
  );

  const runComposerRecovery = useCallback((): void => {
    const host = recoveryHostRef.current;
    const handle = editorRef.current;
    if (!host || !handle) return;
    let entry = host.store.get(host.targetKey);
    if (!entry) return;
    if (
      host.succeededUserMessageIds?.includes(entry.submission.userMessageId)
    ) {
      host.store.release(host.targetKey, entry.generation);
      return;
    }
    if (host.refusedUserMessageIds.includes(entry.submission.userMessageId)) {
      host.store.recordAbort(host.targetKey, {
        lastUserMessageId: entry.submission.userMessageId,
        userMessageCount: 0,
      });
      entry = host.store.get(host.targetKey);
      if (!entry) return;
    }
    const draft = handle.serialize();
    const decision = decideComposerRecovery(entry, {
      composerHydrated:
        host.draftRevision >= entry.submission.reservedInputs.clearedRevision,
      transcript: host.transcript,
      occupancy: {
        editorContent: draft.text.length > 0 || draft.fileReferences.length > 0,
        attachments: pendingAttachmentsRef.current.length > 0,
        selections: false,
        revertAttachment: false,
        savedDraft: false,
      },
      mode: 'compose',
    });
    if (decision.kind === 'wait') return;
    if (decision.kind === 'skip') {
      host.store.release(host.targetKey, entry.generation);
      return;
    }
    const attachmentsBefore = pendingAttachmentsRef.current;
    const restore = (
      value: WebComposerRecoveryValue,
      attachments: PendingCloudAttachment[],
    ): void => {
      observedEditorDraftRef.current = { scope: draftScope, ...value };
      handle.replaceDraft(value.text, value.fileReferences);
      setComposerText(value.text);
      setDraftFileReferences({ chatId, references: value.fileReferences });
      onFileReferencesChange?.(value.fileReferences);
      replacePendingAttachments(attachments);
    };
    const restored = applyComposerRecovery(
      host.store,
      host.targetKey,
      decision.generation,
      () =>
        restore(
          entry.submission.editorValue,
          entry.submission.reservedInputs.attachments.map((attachment) => ({
            ...attachment,
            sendStarted: true,
          })),
        ),
      () => restore(draft, attachmentsBefore),
    );
    if (restored) host.onRestored?.(entry.submission.userMessageId);
  }, [
    chatId,
    onFileReferencesChange,
    draftScope,
    replacePendingAttachments,
    setComposerText,
  ]);
  const recoveryStore = recovery?.store;
  const recoveryTargetKey = recovery?.targetKey;
  useEffect(() => {
    if (!recoveryStore || !recoveryTargetKey) return undefined;
    recoveryStore.retryApplication(recoveryTargetKey);
    runComposerRecovery();
    return recoveryStore.subscribe(runComposerRecovery);
  }, [recoveryStore, recoveryTargetKey, runComposerRecovery]);
  useEffect(() => {
    runComposerRecovery();
  }, [recovery, runComposerRecovery]);

  const answersQuestion = useCallback(
    (text: string): boolean =>
      questionPromptOpen && questionPrompt.sendAnswers(text),
    [questionPromptOpen, questionPrompt],
  );
  const canSubmitComposer = useCallback(
    (payload: { text: string; fileReferences: SerializedFileReference[] }) =>
      answersQuestion(payload.text)
        ? !questionLocked && questionPrompt.canSend(payload.text)
        : canSubmitPayload(payload),
    [answersQuestion, canSubmitPayload, questionLocked, questionPrompt],
  );
  const answerFromComposer = useCallback(
    (text: string): boolean => {
      if (!answersQuestion(text)) return false;
      if (questionLocked || !questionPrompt.canSend(text)) return true;
      questionPrompt.send(text);
      clearDraft();
      return true;
    },
    [answersQuestion, clearDraft, questionLocked, questionPrompt],
  );

  const handleSubmit = useCallback(
    async (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): Promise<void> => {
      if (await scriptTypeaheadRef.current?.send()) return;
      if (answerFromComposer(payload.text)) return;
      if (!canSubmitPayload(payload)) return;
      await sendComposerPayload(payload);
    },
    [answerFromComposer, canSubmitPayload, sendComposerPayload],
  );

  const handleSendClick = useCallback(async (): Promise<void> => {
    if (await scriptTypeaheadRef.current?.send()) return;
    const handle = editorRef.current;
    const payload =
      handle && typeof handle.serialize === 'function'
        ? handle.serialize()
        : { text: composerText, fileReferences: [] };
    if (answerFromComposer(payload.text)) return;
    if (!canSubmitPayload(payload)) return;
    await sendComposerPayload(payload);
  }, [answerFromComposer, canSubmitPayload, composerText, sendComposerPayload]);

  const isPhoneComposer = useIsPhone();

  const usageIndicatorNode: ReactNode =
    (isCloudScope || usage !== undefined || executionHarness === 'opencode') &&
    chatControlsVisible &&
    !composerCredits.awaitingFirstRead ? (
      <div className="shrink-0" data-testid="remote-control-chat-usage">
        <UsageIndicator
          usage={usageIndicatorUsage}
          responseUsage={
            executionHarness === 'opencode'
              ? createOpenCodeUsageResponse(usage?.opencodeReportedUsage)
              : undefined
          }
          modelLabel={
            usageModelLabel === usageModel ? '' : (usageModelLabel ?? '')
          }
          isCodex={usageIndicatorIsCodex}
          seedUsage={seededUsageIndicatorUsage}
          hideCost={isCloudScope}
          {...(composerCredits.credits !== null
            ? {
                creditBalance: {
                  credits: composerCredits.credits,
                  ...(composerModelLibrary.labelAccess !== undefined
                    ? { libraryAccess: composerModelLibrary.labelAccess }
                    : {}),
                },
              }
            : {})}
        />
      </div>
    ) : null;

  const placeholder = resolveComposerPlaceholder({
    queuedWhileReconnecting,
    planMode: effectivePlanMode,
    runningTurn: turnInFlight ? runningTurnSendMode : undefined,
    placeholderOverride,
    commandsAvailable,
    fileMentionsAvailable,
    phone: isPhoneComposer,
  });

  const toolbarControlsFor = (
    controls: ComposerControlState,
  ): ToolbarControls => {
    const { view } = controls;
    return {
      pluginsSlot:
        chatControlsVisible &&
        pluginsSelectorEnabled &&
        onChangePluginSelections ? (
          <RemoteControlPluginsPicker
            open={pluginsOpen}
            onOpenChange={(open): void =>
              setPluginsOpenFor(open ? composerScopeKey : null)
            }
            hideTrigger
            returnFocusRef={plusTriggerRef}
            canRestoreFocus={(): boolean =>
              activeScopeRef.current === composerScopeKey && !commandsDisabled
            }
            scopeKey={composerScopeKey}
            catalog={pluginCatalog}
            selections={view.plugins}
            providerType={pluginPickerHarness}
            loading={pluginCatalogLoading}
            loadError={pluginCatalogLoadError}
            onRetryLoad={retryPluginCatalog}
            brandDisplayName={managingAppName}
            onChange={onChangePluginSelections}
            {...(deferredPluginPolicy
              ? { deferredTools: deferredPluginPolicy }
              : {})}
            onOpen={fetchPluginCatalog}
            cloudScope={isCloudScope}
            marketplacesEnabled={marketplacesEnabled}
            addMarketplace={addMarketplaceSeam}
            accountMcp={accountMcpSeam}
            {...(pluginSelectionsUnavailable === undefined
              ? {}
              : { unavailable: pluginSelectionsUnavailable })}
            {...(unreadPluginSelections === undefined
              ? {}
              : { unreadSelections: unreadPluginSelections })}
            inheritedSelections={inheritedPluginSelections}
            {...(pluginDefaultsRevision === undefined
              ? {}
              : { defaultsRevision: pluginDefaultsRevision })}
            {...(onPluginSelectionsApplied === undefined
              ? {}
              : { onApplied: onPluginSelectionsApplied })}
          />
        ) : undefined,
      modelSlot:
        chatControlsVisible &&
        view.model.live &&
        controls.availableModels &&
        composerModelLibrary.onSelectModel ? (
          <RemoteControlModelPicker
            hideAgents={isCloudScope}
            statusRow
            compact={statusCompact}
            menuAlignRef={composerBoxRef}
            triggerTooltip={footerSlot ? 'Model for this task' : null}
            brandDisplayName={brand?.displayName}
            catalog={
              composerModelLibrary.rowsOf(controls.availableModels) ??
              controls.availableModels
            }
            currentModel={controls.model}
            currentModelLabel={controls.modelLabel}
            providerType={controls.providerType}
            providerAvailability={controls.providerAvailability}
            selectedHarness={capturedHarness}
            capturedHarness={
              modelHarnessLocked === false ? undefined : capturedHarness
            }
            autoOption={showGatewayNotice ? undefined : autoOption}
            modelLibrary={composerModelLibrary.modelLibrary}
            libraryAccess={composerModelLibrary.labelAccess}
            hideBilling={hideModelBilling}
            disabled={composerModelLibrary.loading}
            onSelect={composerModelLibrary.onSelectModel}
            {...(refreshModels === undefined
              ? {}
              : { onRefreshModels: refreshModels })}
            {...(gatewayNotice === undefined ? {} : { gatewayNotice })}
          />
        ) : chatControlsVisible ? (
          <Tooltip
            label={`Model selection is managed in ${managingAppName}`}
            allowShrink
          >
            <ModelPickerTriggerControl
              disabled
              aria-label="Model"
              icon={
                <ModelProviderIcon provider={view.model.provider} size="md" />
              }
              label={view.model.label}
              labelClassName="max-w-full"
              hideChevron
              compact={statusCompact}
            />
          </Tooltip>
        ) : undefined,
      pendingSlot: ((): ReactNode => {
        if (!chatControlsVisible) return undefined;
        const pending = pendingTurnSettings({
          turnActive: turnInFlight,
          ...(settingApplication ? { settingApplication } : {}),
          ...(turnSettings ? { turnSettings } : {}),
          selected: {
            ...(controls.model === undefined ? {} : { model: controls.model }),
            ...(allowThinkingDefault && thinkingDefaultSelected
              ? {}
              : { thinkingLevel: effectiveThinkingLevel }),
          },
          supportedThinkingLevels: view.effort.levels,
        });
        return pending ? (
          <span className="flex shrink-0 pl-2">
            <PendingTurnSettingsHint
              pending={pending}
              data-testid="remote-control-chat-pending-turn-settings"
            />
          </span>
        ) : undefined;
      })(),
      thinkingSlot:
        !chatControlsVisible ||
        (!view.effort.visible && !controls.supportsFastMode) ? undefined : (
          <ThinkingLevelProviderHint providerHint={controls.executionHarness}>
            <ThinkingLevelPanelPicker
              testId="remote-control-chat-thinking"
              value={view.effort.level}
              supportedLevels={view.effort.levels}
              includeLow
              allowWorkspaceDefault={allowThinkingDefault}
              workspaceDefaultSelected={
                allowThinkingDefault && thinkingDefaultSelected
              }
              selectionKey={`${composerScopeKey}:${controls.model ?? ''}`}
              speedOnly={!view.effort.visible}
              onChange={(next): void => changeThinking(next ?? 'default')}
              disabled={effectiveThinkingDisabled}
              allowTriggerShrink
              hideTriggerChevron
              menuAlignEdge="left"
              menuAlignOffset={-8}
              {...(controls.supportsFastMode
                ? {
                    fastMode: {
                      on: controls.fastMode || speed === 'ultrafast',
                      ultra: speed === 'ultrafast',
                      disabled: commandsDisabled,
                      onToggle: toggleFastMode,
                    },
                  }
                : {})}
            />
          </ThinkingLevelProviderHint>
        ),
    };
  };
  const propsControlState: ComposerControlState = {
    view: controlsView,
    availableModels,
    model,
    modelLabel,
    providerType,
    providerAvailability,
    planMode: effectivePlanMode,
    fastMode: effectiveFastMode,
    supportsFastMode,
    executionHarness,
  };
  const controlStateFor = (
    data: ComposerControlsData,
  ): ComposerControlState => {
    const harness =
      resolveModelSelectionMetadata({
        catalog: data.availableModels,
        selection: data.model,
        executionHarness: capturedHarness,
        providerHint: data.providerType,
      }).executionHarness ?? data.providerType;
    return {
      view: resolveComposerModelView({
        isGuest: guestGate.isGuest,
        availableModels: data.availableModels,
        model: data.model,
        modelLabel: data.modelLabel,
        providerType: data.providerType,
        thinkingProviderHint: data.thinkingProviderHint,
        capturedHarness,
        thinkingLevel: thinkingControlled
          ? data.thinkingLevel
          : localThinkingLevel,
        thinkingDefaultSelected,
        canSelectModel: onSelectModel !== undefined,
        commandsDisabled,
        autoSelected,
        pluginSelections: data.pluginSelections,
      }),
      availableModels: data.availableModels,
      model: data.model,
      modelLabel: data.modelLabel,
      providerType: data.providerType,
      providerAvailability: data.providerAvailability,
      planMode: planModeControlled ? data.planMode : localPlanMode,
      fastMode: data.fastMode ?? localFastMode,
      supportsFastMode: data.fastModeSupported ?? harness === 'codex',
      executionHarness: harness,
    };
  };
  const propsControls = toolbarControlsFor(propsControlState);
  const regionControls =
    controlsFromFirstScreen !== undefined && chatControlsVisible ? (
      <FirstScreenRegion
        fallback={
          <span inert aria-hidden="true" className="contents">
            <ToolbarControlsGroup controls={propsControls} />
          </span>
        }
      >
        {controlsFromFirstScreen((data) => (
          <ToolbarControlsGroup
            controls={
              data === null
                ? propsControls
                : toolbarControlsFor(controlStateFor(data))
            }
          />
        ))}
      </FirstScreenRegion>
    ) : null;

  const hintRootRef = useRef<HTMLDivElement>(null);
  const hintActivity = useComposerHintActivity(
    hintRootRef,
    planHintActive && !commandsDisabled,
  );
  const hint = usePlanModeSuggestion({
    suggestionsClaimApi: useSuggestionsClaimApi(workspaceLocalId),
    text: composerText,
    draftKey: `portal:${sessionId}:${workspaceLocalId}:${worktreeLocalId}:${chatId}`,
    activationKey: capturedHarness ?? providerType,
    planMode: effectivePlanMode,
    planAvailable:
      canUsePlanMode &&
      chatControlsVisible &&
      (!planModeControlled || onPlanModeChange !== undefined),
    planReadOnly: planHintReadOnly,
    pipelineMode: planHintPipelineMode,
    ...hintActivity,
    store: usePlanModeHintStore(),
    onEnablePlanMode: async () => {
      if (effectivePlanMode) return true;
      if (planModeControlled) {
        if (!onPlanModeChange) return false;
        return (await onPlanModeChange(true)) !== false;
      } else setLocalPlanMode(true);
      return true;
    },
    focusComposer: composerTools.focusComposer,
  });
  const starPrompt = useGitHubStarPrompt({
    store: useGitHubStarPromptStore(),
    repository: githubStarPromptEnabled ? githubStarRepositoryFor(brand) : null,
    starLogin: null,
    active: hintActivity.active && !planHintPipelineMode,
    turnActive: turnInFlight,
    focusComposer: composerTools.focusComposer,
  });
  const composerTips = (
    <>
      <PlanModeHint hint={hint} />
      <GitHubStarPrompt
        prompt={starPrompt}
        appName={brand?.displayName ?? ''}
        starLogin={null}
      />
    </>
  );

  const composerHoldsOneRow =
    !planReviewAvailable &&
    pendingAttachments.length === 0 &&
    currentFileReferences.length === 0 &&
    !attachmentIngestionError &&
    (fileReferenceError === null ||
      fileReferenceError.text !== composerText ||
      fileReferenceError.chatId !== chatId) &&
    (pluginSelections?.unresolvedCapabilities?.length ?? 0) === 0;
  const composerInline = useOneLineComposer({
    boxRef: composerBoxRef,
    measurementText: composerText,
    hasDraftText: composerText.length > 0,
    draftRevision: composerText,
    minTextWidth: CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
    sideContentKey: `${effectivePlanMode}:${plusCompact}`,
    allowed: composerHoldsOneRow && !voiceModeActive,
  });
  useAnimatedComposerBox(composerBoxRef);
  const pluginCount = countRemoteControlPluginSelections(controlsView.plugins);
  const plusItems: ComposerMenuItem[] = [
    {
      id: 'attachment',
      label: 'Files and folders',
      description: guestGate.isGuest
        ? ATTACHMENT_SIGN_IN_COPY.title
        : attachmentsEnabled
          ? 'Add an attachment'
          : sessionId
            ? 'Update the desktop app and reconnect to attach files. Text messages still work.'
            : `Attachments are managed in ${managingAppName}`,
      icon: <FileIcon />,
      popupRole: 'dialog',
      disabled:
        !guestGate.isGuest &&
        (commandsDisabled ||
          !attachmentsEnabled ||
          attachmentCount >= CLOUD_ATTACHMENTS_MAX_PER_MESSAGE),
      dataTestId: 'remote-control-chat-plus-attachment',
      onSelect: (): void => {
        if (guestGate.interceptAttachment(draftSnapshot())) return;
        fileInputRef.current?.click();
      },
    },
    ...(pluginsSelectorEnabled
      ? [
          {
            id: 'plugins',
            label: 'Plugins',
            value: pluginCount > 0 ? String(pluginCount) : undefined,
            ariaChecked: pluginCount > 0,
            description: 'Choose capabilities for this chat',
            icon: <PluginsIcon size="sm" />,
            popupRole: 'dialog' as const,
            disabled: commandsDisabled,
            dataTestId: 'remote-control-chat-plus-plugins',
            onSelect: (): void => {
              setPluginsOpenFor(composerScopeKey);
            },
          },
        ]
      : []),
    ...(canUsePlanMode
      ? [
          {
            id: 'plan',
            label: 'Plan mode',
            description: effectivePlanMode ? 'Turn off' : 'Turn on',
            icon: <PlanModeIcon size="sm" active={effectivePlanMode} />,
            ariaChecked: effectivePlanMode,
            disabled: commandsDisabled,
            dataTestId: 'remote-control-chat-plus-plan',
            onSelect: togglePlanMode,
          },
        ]
      : []),
    ...extraPlusItems,
  ];
  const plusVisible = chatControlsVisible || workflowChip !== undefined;
  const composerMenu = (
    <ComposerEditorMenu
      channel={composerMenuChannel}
      composerAnchorRef={composerBoxRef}
      additionalItems={
        chatControlsVisible
          ? plusItems
          : workflowChip
            ? [...extraPlusItems]
            : NO_PLUS_ITEMS
      }
      loadCommands={fetchSlashCommands}
      onSelectCommand={handleCommandSelect}
      searchFiles={searchFileMentions}
      multiRepo={multiRepo || isCloudScope}
      triggerRef={plusTriggerRef}
      hideTrigger={!plusVisible}
      capsuleTrigger
      tapTarget="touch"
      disabled={commandsDisabled && !guestGate.isGuest}
      dataTestIdPrefix="remote-control-chat"
    />
  );
  const composerMenuSession = useMemo(
    (): ComposerEditorMenuSession => ({
      channel: composerMenuChannel,
      enabled: !commandsDisabled,
      scopeKey: editorScopeKey,
      hasCommands: commandsAvailable,
      hasFiles: fileMentionsAvailable,
    }),
    [
      commandsAvailable,
      commandsDisabled,
      composerMenuChannel,
      editorScopeKey,
      fileMentionsAvailable,
    ],
  );

  const secretRequest = question?.secretRequest;
  const wrapInQuestionPrompt = (textRow: ReactNode): ReactNode =>
    secretRequest !== undefined && question !== null ? (
      <div
        className={questionPromptOpen ? PLAN_APPROVAL_BOX_CLASS : 'contents'}
      >
        {questionPromptOpen && (
          <ChatInputSecretPrompt
            question={question}
            secretRequest={secretRequest}
            onClose={closeQuestionPrompt}
          />
        )}
        <div className={questionPromptOpen ? 'hidden' : 'contents'}>
          {textRow}
        </div>
      </div>
    ) : (
      <div
        className={questionPromptOpen ? PLAN_APPROVAL_BOX_CLASS : 'contents'}
      >
        <QuestionPrompt
          prompt={questionPrompt}
          expanded={questionPromptOpen}
          busy={question?.busy ?? null}
          errorKind={question?.errorKind ?? null}
          locked={question?.locked ?? false}
          {...(question?.readOnlyHint === undefined
            ? {}
            : { readOnlyHint: question.readOnlyHint })}
          onRetry={(): void => question?.onRetry()}
          onClose={closeQuestionPrompt}
          takeText={takeQuestionText}
        >
          {textRow}
        </QuestionPrompt>
      </div>
    );

  const composerEditor = (
    <RemoteControlComposerEditor
      key={editorScopeKey}
      ref={attachEditorRef}
      disabled={editorDisabled}
      typeToFocus
      initialText={initialText}
      draftText={composerText}
      initialFileReferences={initialFileReferences}
      placeholder={
        questionPromptOpen
          ? questionPromptPlaceholder(questionPrompt.question)
          : planReviewOpen
            ? 'Tell the agent what to change'
            : placeholder
      }
      density={planReviewOpen || questionPromptOpen ? 'minimal' : 'comfortable'}
      editableClassName="min-h-5 whitespace-pre-wrap break-words bg-transparent text-s pointer-coarse:text-m leading-5 fg-primary outline-none"
      containerClassName={
        planReviewOpen || questionPromptOpen
          ? PLAN_APPROVAL_EDITOR_CONTAINER_CLASS
          : composerInline
            ? TOUCH_ONE_LINE_EDITOR_CONTAINER_CLASS
            : expandedComposerEditorContainerClassName('comfortable')
      }
      onDraftChange={onDraftChange ? handleDraftChange : undefined}
      onTextChange={onDraftChange ? undefined : handleTextChange}
      onFileReferencesChange={
        onDraftChange ? undefined : handleFileReferencesChange
      }
      onSubmit={handleSubmit}
      {...(scriptTypeaheadActive
        ? {
            onKeyDown: handleScriptKeyDown,
            onSelectionChange: handleScriptSelectionChange,
          }
        : {})}
      canSubmit={canSubmitComposer}
      onPasteFiles={fileDropEnabled ? addAttachmentFiles : undefined}
      composerMenu={composerMenuSession}
    />
  );

  return (
    <div
      ref={hintRootRef}
      className="relative z-30 shrink-0 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      {composerModelLibrary.dialog}
      {showGatewayNotice ? (
        <ComposerNoticeStack>
          <ComposerNoticeRank kind="gateway-key">
            <ModelGatewayNotice notice={gatewayNotice} />
          </ComposerNoticeRank>
        </ComposerNoticeStack>
      ) : null}
      <ModelSelectionNotice
        failure={composerModelLibrary.failure}
        onDismiss={composerModelLibrary.dismissFailure}
      />
      {voiceMode?.failure ? (
        <ComposerNoticeStack data-testid="voice-mode-failure-stack">
          <ComposerVoiceModeFailure voiceMode={voiceMode} />
        </ComposerNoticeStack>
      ) : null}
      {typeof beforeComposer === 'function' ? (
        beforeComposer(composerTips, composerTools)
      ) : (
        <>
          {hint.visible ||
          starPrompt.visible ||
          starPrompt.done === 'starred' ? (
            <ComposerDrawer
              edge="top"
              data-testid="remote-control-composer-tip-drawer"
            >
              {composerTips}
            </ComposerDrawer>
          ) : null}
          {beforeComposer}
        </>
      )}
      <ChatComposerShell
        shellRef={attachComposerBox}
        layout={
          questionPromptOpen ? 'question' : composerInline ? 'one-line' : 'full'
        }
        tapTarget="touch"
        voiceOnly={
          voiceModeActive && composerHoldsOneRow && !questionPromptOpen
        }
        dragActive={showFileDropOverlay}
        dataTestId="remote-control-chat-composer-container"
        onDragEnter={handleFileDragEnter}
        onDragLeave={handleFileDragLeave}
        onDragOver={handleFileDragOver}
        onDrop={handleFileDrop}
        onPasteCapture={(event): void => {
          if (!guestGate.isGuest) return;
          const clipboard = event.clipboardData;
          const hasFiles =
            (clipboard.files?.length ?? 0) > 0 ||
            Array.from(clipboard.items ?? []).some(
              (item) => item.kind === 'file',
            );
          if (!hasFiles) return;
          event.preventDefault();
          event.stopPropagation();
          guestGate.interceptAttachment(draftSnapshot());
        }}
      >
        {showFileDropOverlay ? (
          <AttachmentDropOverlay testId="remote-control-chat-composer-dropzone" />
        ) : null}

        {scriptTypeaheadActive && scriptActionsTarget !== null ? (
          <>
            <span
              ref={scriptAnchorRef}
              aria-hidden
              className="pointer-events-none absolute inset-0"
            />
            <RemoteControlScriptTypeahead
              ref={scriptTypeaheadRef}
              target={{
                ...scriptActionsTarget,
                selectedRepoId: selectedRepoId ?? null,
                multiRepo,
              }}
              draftText={composerText}
              getSelection={getScriptSelection}
              replaceDraft={replaceScriptDraft}
              onSent={clearDraft}
              anchorRef={scriptAnchorRef}
            />
          </>
        ) : null}
        <UnresolvedCapabilitySelection
          capabilities={pluginSelections?.unresolvedCapabilities}
        />
        {wrapInQuestionPrompt(
          <>
            <div
              className={
                questionPromptOpen
                  ? 'min-w-0 flex-1'
                  : composerInline
                    ? ONE_LINE_COMPOSER_CLASS_NAMES.editor
                    : undefined
              }
            >
              {planReviewAvailable && !planReviewOpen && (
                <div className="px-3 pt-2">
                  <ComposerIconButton
                    autoWidth
                    onClick={() => setClosedPlanReviewId(undefined)}
                    data-testid="chat-plan-approval-reopen"
                  >
                    Review plan
                  </ComposerIconButton>
                </div>
              )}
              <div
                key="plan-composer"
                className={planReviewOpen ? PLAN_APPROVAL_BOX_CLASS : undefined}
              >
                <PlanApprovalPrompt
                  expanded={planReviewOpen}
                  {...(planReview?.revisionNumber === undefined
                    ? {}
                    : { revisionNumber: planReview.revisionNumber })}
                  {...(planReviewCopy ? { planCopy: planReviewCopy } : {})}
                  options={[
                    {
                      label: 'Yes, implement this plan',
                      onSelect: approvePlan,
                      disabled:
                        commandsDisabled ||
                        sendBlocked ||
                        turnInFlight ||
                        approvingPlanId !== undefined,
                      testId: 'chat-plan-implement',
                    },
                  ]}
                  onClose={() => setClosedPlanReviewId(planReview?.requestId)}
                >
                  {voiceModeActive && voiceMode !== null ? (
                    <div key="voice-mode" className="min-w-0 flex-1">
                      <ComposerVoiceModeSurface
                        voiceMode={voiceMode}
                        promptKey={
                          questionPromptOpen && question !== null
                            ? `question:${question.requestId}`
                            : planReviewOpen
                              ? `plan:${planReview.requestId}`
                              : null
                        }
                      />
                    </div>
                  ) : null}
                  <div
                    key="editor"
                    className={voiceModeActive ? 'hidden' : 'min-w-0 flex-1'}
                  >
                    {composerEditor}
                  </div>
                </PlanApprovalPrompt>
              </div>
              {planApprovalError &&
                planApprovalError.chatId === chatId &&
                (planApprovalError.requestId === planReview?.requestId ||
                  (planApprovalError.persistsAfterReview &&
                    planReview == null &&
                    !turnInFlight)) && (
                  <div className="px-3 pb-2">
                    <ErrorBanner
                      errorSource="chat-input-plan-approval"
                      className=""
                      error={planApprovalError.message}
                      onDismiss={(): void => setPlanApprovalError(undefined)}
                    />
                  </div>
                )}

              {fileReferenceError !== null &&
                fileReferenceError.text === composerText &&
                fileReferenceError.chatId === chatId && (
                  <div className="px-3 pb-2">
                    <ErrorBanner
                      errorSource="chat-input-file-reference"
                      className=""
                      error={fileReferenceError.message}
                    />
                  </div>
                )}
              <PendingAttachmentRow
                attachments={pendingAttachments}
                onRemove={removePendingAttachment}
                onRetry={retryPendingAttachment}
              />
              {attachmentIngestionError && (
                <div className="px-3 pb-2">
                  <ErrorBanner
                    errorSource="chat-input-attachment-ingestion"
                    className=""
                    error={attachmentIngestionError}
                    onDismiss={(): void => setAttachmentIngestionError(null)}
                  />
                </div>
              )}
            </div>
            <div className={voiceModeActive ? 'hidden' : 'contents'}>
              <ChatComposerToolbar
                capsuleLayout
                inline={composerInline || questionPromptOpen}
                measureInline
                dataTestId="remote-control-chat-composer-toolbar"
                voiceSlot={
                  voiceMode !== null && questionPromptOpen ? (
                    <ComposerVoiceModeButton voiceMode={voiceMode} />
                  ) : undefined
                }
                leadingSlot={
                  plusVisible ? (
                    <div
                      data-composer-inline-fixed
                      data-testid="remote-control-chat-plus-controls"
                      data-plugin-count={pluginCount}
                      className={
                        questionPromptOpen
                          ? 'sr-only'
                          : composerInline
                            ? 'relative shrink-0 order-1'
                            : 'relative shrink-0'
                      }
                      inert={questionPromptOpen}
                    >
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        data-testid="remote-control-chat-attachment-input"
                        onChange={(event): void => {
                          addAttachmentFiles(
                            Array.from(event.currentTarget.files ?? []),
                          );
                          event.currentTarget.value = '';
                        }}
                      />
                      {composerMenu}
                    </div>
                  ) : undefined
                }
                planMode={
                  questionPromptOpen
                    ? undefined
                    : questionReady
                      ? buildQuestionReadyChip({
                          compact: plusCompact,
                          onOpen: reopenQuestionPrompt,
                        })
                      : chatControlsVisible &&
                          canUsePlanMode &&
                          effectivePlanMode
                        ? buildPlanModeChip({
                            presentation: 'dismissible',
                            readOnly: false,
                            disabled: commandsDisabled,
                            onDisable: togglePlanMode,
                            compact: plusCompact,
                            dataTestId: 'remote-control-chat-plan-mode',
                          })
                        : workflowChip
                }
                trailingSlot={
                  hideSubmitControl ? undefined : questionPromptOpen &&
                    question !== null &&
                    (questionPrompt.skips(composerText) ||
                      answersQuestion(composerText)) ? (
                    questionPrompt.skips(composerText) ? (
                      <QuestionSkipButton
                        busy={question.busy}
                        disabled={
                          question.locked || question.readOnlyHint !== undefined
                        }
                        onSkip={skipQuestion}
                      />
                    ) : (
                      <ComposerSendButton
                        kind="send"
                        onSend={() => void handleSendClick()}
                        disabled={
                          questionLocked ||
                          !questionPrompt.canSend(composerText)
                        }
                        pending={false}
                        dataTestId="chat-question-send"
                        tapTarget="touch"
                      />
                    )
                  ) : turnInFlight ? (
                    <ComposerSendButton
                      kind="stop"
                      onStop={() => {
                        setStopSentScope(stopScope);
                        void onStop?.();
                      }}
                      stopSent={stopSent}
                      disabled={commandsDisabled || onStop === undefined}
                      dataTestId="remote-control-chat-stop"
                      tapTarget="touch"
                    />
                  ) : voiceMode !== null &&
                    !questionPromptOpen &&
                    !draftHasSendableContent &&
                    pendingAttachments.length === 0 ? (
                    <ComposerVoiceModeButton
                      voiceMode={voiceMode}
                      primary
                      tapTarget="touch"
                    />
                  ) : (
                    <ComposerSendButton
                      kind="send"
                      onSend={() => void handleSendClick()}
                      disabled={sendDisabled}
                      pending={false}
                      dataTestId="remote-control-chat-send"
                      tapTarget="touch"
                    />
                  )
                }
              />
            </div>
            {plusVisible ? null : composerMenu}
          </>,
        )}
      </ChatComposerShell>
      {afterComposer}
      <div className="relative">
        {chatControlsVisible ? (
          <ComposerStatusRow
            rowRef={statusRowRef}
            fill="start"
            start={
              <>
                {regionControls ?? (
                  <ToolbarControlsGroup controls={propsControls} />
                )}
                {showDirectoryPicker ? (
                  <RemoteControlDirectoryPicker
                    statusRow
                    compact={statusCompact}
                    currentRepoId={selectedRepoId}
                    childRepos={directoryOptions}
                    onSelect={(repoId): void => onSelectRepo?.(repoId)}
                    disabled={directorySessionLocked}
                  />
                ) : null}
              </>
            }
            end={<ComposerAccessUsage usage={usageIndicatorNode} />}
          />
        ) : null}
        {isPhoneComposer && footerStatus ? (
          <ComposerFooterStatusOverlay testId="remote-control-chat-composer-phone-status">
            {footerStatus}
          </ComposerFooterStatusOverlay>
        ) : null}

        {isPhoneComposer && phoneFooterSlot ? (
          <Surface variant="section" boundary="top">
            <div
              className="relative px-3 py-2"
              data-testid="remote-control-chat-composer-footer"
              data-phone-footer="true"
            >
              {phoneFooterSlot}
            </div>
          </Surface>
        ) : null}
        {!isPhoneComposer && (footerSlot || footerStatus) && (
          <Surface variant="section" boundary="top">
            <div
              className="relative px-3 py-2"
              data-testid="remote-control-chat-composer-footer"
            >
              {footerSlot}
              {footerStatus && (
                <div
                  className="pointer-events-none absolute inset-y-0 right-3 flex max-w-3/5 min-w-0 items-center"
                  data-testid="remote-control-chat-composer-footer-status"
                >
                  {footerStatus}
                </div>
              )}
            </div>
          </Surface>
        )}
      </div>
    </div>
  );
}
