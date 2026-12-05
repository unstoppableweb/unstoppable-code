/** @jest-environment jsdom */
import {
  deriveChatWorkflowCapabilities,
  offersQueuedRunNow,
} from '@canopy/app-core';
import { PLAN_PROPOSAL_APPROVAL_MESSAGE } from '@canopy/protocol/canopy-core';
import { useGitHubStore } from '@/stores/githubStore';
import '../../../../cloud-chats/__tests__/jsdom-globals';
import type * as ReactModule from 'react';

// CAN-8042: WorktreePart renders here with its heavy children stubbed; the
// aux window host records its own mounts, so a remount shows.
const mockAuxLifecycle: string[] = [];
jest.mock('@/components/panels/AuxPanelWindow', () => ({
  AuxPanelWindow: ({
    record,
  }: {
    readonly record: { readonly auxWindowId: string };
  }): null => {
    const { useEffect } = jest.requireActual<typeof ReactModule>('react');
    useEffect(() => {
      mockAuxLifecycle.push(`mount ${record.auxWindowId}`);
      return (): void => {
        mockAuxLifecycle.push(`unmount ${record.auxWindowId}`);
      };
    }, [record.auxWindowId]);
    return null;
  },
}));
jest.mock('@/components/panels/PanelGridSurface', () => ({
  PanelGridSurface: (): ReturnType<typeof ReactModule.createElement> =>
    jest
      .requireActual<typeof ReactModule>('react')
      .createElement('div', { 'data-testid': 'panel-grid' }),
}));
jest.mock('@/components/panels/WorktreeTopBar', () => ({
  WorktreeTopBar: (): null => null,
}));
jest.mock('@/components/github/WorktreeGitActionError', () => ({
  WorktreeGitActionError: (): null => null,
}));
jest.mock('@/components/shared-containers/ForkedContainerNotice', () => ({
  ForkedContainerNotice: (): null => null,
}));
jest.mock('@/components/panels/useWorktreeScriptActions', () => ({
  useWorktreeScriptActions: (): readonly never[] => [],
}));
// The openers the hidden panels' commands reach (CAN-7769): recorded here,
// so each case can tell whether a shortcut or palette entry got there.
jest.mock('@/lib/terminalSpawnRequests', () => ({
  requestTerminalSpawn: jest.fn(),
}));
jest.mock('@/lib/panels/terminal-panel-activation', () => ({
  ensureTerminalPanelVisible: jest.fn(() => null),
}));
jest.mock('@/lib/browserUrlFocus', () => ({
  requestBrowserUrlFocus: jest.fn(),
}));
jest.mock('@/components/pr-picker/openCurrentPr', () => ({
  openCurrentWorktreePr: jest.fn(() => ({ kind: 'no-prs' })),
}));
jest.mock('@/lib/remote-control/in-app-browser-availability', () => ({
  ...jest.requireActual<object>(
    '@/lib/remote-control/in-app-browser-availability',
  ),
  isInAppBrowserAvailable: (): boolean => true,
}));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement, Fragment, useEffect, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { BackgroundTasksList, RemoteControlModelPicker } from '@canopy/ui-app';
import { backgroundProcessToTask } from '@/lib/background-tasks';
import {
  isPairedComputerId,
  qualifyId,
} from '@canopy/protocol/authority-qualified-id';
import {
  oneWindowChannelAllowed,
  oneWindowInvocationAllowed,
} from '@canopy/protocol/remote-control/channels';
import type {
  ApprovalRequestEvent,
  CanopyApi,
  ChatCommandEnvelope,
  ChatCommandOutcome,
  ChatCommandResult,
  ChatEvent,
  ChatQueueUpdatedEvent,
  ChatStateChangedEvent,
  ChatStateSnapshot,
  ModelRegistrySnapshot,
  OsNotificationClickEvent,
  PairedComputerLocalProjectFacts,
  PairedComputerState,
  PairedComputerUpdate,
  PairedComputersApi,
  PersistedChatMessage,
  PreferencesLoadResult,
} from '@canopy/desktop-shared/types';
import { ToastContainer } from '@/components/shared/ToastContainer';
import { ensureWorktreePanelLayout } from '@/lib/panels/persistence-bridge';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  resetToastStack,
  toastStack,
  useToastStore,
} from '@/stores/toastStore';
import {
  createDesktopCanopyClient,
  createDesktopCapabilities,
  ipcCanopyClient,
} from '@/client/ipc-canopy-client';
import type { PanelKind } from '@canopy/protocol/panels';
import {
  readModelCatalogPayload,
  type AgentExecutionHarness,
  type ModelCatalog,
} from '@canopy/protocol/models';
import { PanelSurfacePicker } from '@/components/panels/SidePanelEmptyState';
import type { CommandId } from '@/lib/keyboardShortcuts';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import { requestBrowserUrlFocus } from '@/lib/browserUrlFocus';
import { openCurrentWorktreePr } from '@/components/pr-picker/openCurrentPr';
import {
  buildBaseCommands,
  buildPanelCommands,
} from '@/components/command-palette/paletteCommands';
import { getPaletteCommandAvailability } from '@/components/command-palette/paletteAvailability';
import { handleGlobalShortcutKeyDown } from '@/hooks/useGlobalShortcuts';
import { runNewTabShortcut } from '@/lib/newTabShortcut';
import { listAddablePanels, renderPanelContent } from '@/lib/panels/registry';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { addChatPanelToGroup } from '@/lib/panels/addChatPanel';
import {
  createChatFromPress,
  PAIRED_CREATED_CHAT_ARRIVAL_MS,
} from '../../paired-create-chat';
import * as pairedCallTimeout from '../../paired-call-timeout';
import {
  isPairedComputerTask,
  pairedTaskBlocksCommand,
  PAIRED_COMPUTER_BLOCKED_COMMANDS,
  PAIRED_COMPUTER_COMMAND_UNAVAILABLE_MESSAGE,
  PAIRED_COMPUTER_FEATURES,
  PAIRED_COMPUTER_HIDDEN_PANEL_KINDS,
} from '@/lib/panels/paired-computer-support';
import {
  ensureScopePanelRules,
  removeScopeUnavailablePanels,
  scopeServesActivitySection,
} from '@/lib/panels/scope-panel-kinds';
import {
  SharedActivityPanelAdapter,
  type SharedActivityPanelAdapterProps,
} from '@/components/activity/SharedActivityPanelAdapter';
import { ACTIVITY_SECTIONS } from '@/components/activity/activity-sections';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { usePlansAddMenuSection } from '@/components/panels/usePlansAddMenuSection';
import { ChatStateNotices } from '@/components/chat/ChatStateNotices';
import { StaleTranscriptCatchUpControls } from '@/components/chat/StaleTranscriptCatchUpControls';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import {
  pairedModelWriteInFlight,
  pairedPickerAutoOption,
} from '@/components/chat/paired-model-picker';
import { ChatBlockRenderer } from '@/components/chat/ChatBlockRenderer';
import { AuthRecoveryCard } from '@/components/chat/AuthRecoveryCard';
import { MessageImages } from '@/components/chat/MessageImages';
import { AiCreditsUsageLimitBanner } from '@/components/chat/AiCreditsUsageLimitBanner';
import { AiCreditsRoutingStatusBanner } from '@/components/chat/AiCreditsRoutingStatusBanner';
import * as openBillingPageModule from '@/lib/openBillingPage';
import { useAiCreditsBannerStore } from '@/stores/aiCreditsBannerStore';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import { ChatMarkdownLink } from '@/components/chat/ChatMarkdownLink';
import { PipelineRunArtifactCard } from '@/components/chat/PipelineRunArtifactCard';
import {
  flushChatInterest,
  startChatInterestTracking,
  warmUpChat,
} from '@/lib/chat-interest';
import { ChatMarkdownFileTargetContext } from '@/components/chat/chat-markdown-file-target';
import { useImagePreviews } from '@/hooks/useSentAttachments';
import { QueuedMessageCompactRow } from '@/components/chat/QueuedMessageCompactRow';
import {
  QueuedMessageBubble as SharedQueuedMessageBubble,
  QueuedMessageRow as SharedQueuedMessageRow,
  queuedMessageHeldElsewhereReason,
} from '@canopy/ui-shared';
import { useQueuedHeldOn } from '@/lib/remote-control/queued-held-on';
import type { QueuedChatMessage } from '@/stores/chat/types';
import { queuedRowForceAction } from '@/stores/chat/queue-mirror';
import { ToolApprovalDock } from '@/components/chat/ToolApprovalDock';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { webCoreScopeCapabilities } from '@/lib/web-core-scope-capabilities';
import type { BackgroundTaskHostActions } from '@canopy/ui-app';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';
import { useBackgroundTaskActions } from '@/components/activity/useBackgroundTaskActions';
import {
  acquireSubagentTree,
  resetSubagentTreeStoreForTests,
  updateSubagentTreeRootChat,
} from '@/components/subagents/subagent-tree-store';
import { resetWorkflowRunCacheForTests } from '@/components/subagents/workflow-run-cache';
import { TurnDiffPopover } from '@/components/chat/TurnDiffPopover';
import { TurnDiffSummary } from '@/components/chat/TurnDiffSummary';
import { useFileDiffSnapshot } from '@/components/chat/useFileDiffSnapshot';
import { WorkflowBlock } from '@/components/chat/WorkflowBlock';
import {
  DelegationTranscriptSourceContext,
  resolveDelegationTranscriptSource,
  useDelegatedAgentTranscript,
} from '@/components/chat/delegated-agent-transcript';
import { QuestionPrompt } from '@canopy/ui-shared/components/chat/QuestionPrompt';
import { useQuestionPrompt } from '@canopy/ui-shared/components/chat/useQuestionPrompt';
import { useComposerQuestionPrompt } from '@/components/chat/useComposerQuestionPrompt';
import { ApprovalModePicker } from '@/components/chat/ApprovalModePicker';
import { MessageAttachments } from '@/components/chat/MessageAttachments';
import { AttachmentPreviewPopover } from '@/components/shared/AttachmentPreviewPopover';
import { useFilePreview } from '@/hooks/useFilePreview';
import {
  catchUpStaleChat,
  getStaleChatCatchUpState,
  isStaleChatCatchUpRunning,
  startStaleChatCatchUp,
  type StaleChatCatchUpHost,
} from '../../stale-catch-up';
import { noteChatIntent, startChatPrefetch } from '../../chat-prefetch';
import { getPlanExitTarget } from '../../plan-utils';
import { composerRecoveryStore } from '@/stores/composerRecoveryStore';
import {
  ensureHydratedAndReplayPendingEvents,
  hydratedKeys,
  queuePendingHydrationEvent,
} from '../../hydration';
import { clearPairedComputers } from '@/lib/paired-teardown';
import { usePairedApprovalModeDefault } from '@/components/chat/usePairedApprovalModeDefault';
import {
  qualifyActiveSessions,
  qualifyApprovalAutoResolvedEvent,
  qualifyApprovalRequestEvent,
  qualifyChatEvent,
  qualifyChatStateChange,
  qualifyChatStateSnapshot,
  qualifyQueueUpdatedEvent,
  qualifyTabsFile,
  sanitizePairedTranscriptPage,
} from '../translate';
import { isUserCancellationTerminal } from '../../turn-events';
import { isTurnDiffEventData } from '../../turn-diffs';
import { hasPairedComputerTarget } from '../../../../../../shared/paired-computer-target';
import { useActivityStore } from '@/stores/activityStore';
import { BackgroundProcessesSection } from '@/components/activity/BackgroundProcessesSection';
import { SummarySection } from '@/components/activity/SummarySection';
import { deriveNativeTaskStopTarget } from '@/components/chat/native-task-stop';
import {
  liveBackgroundTaskKey,
  selectChatProviderBlocksClose,
  selectChatTabProviderBlocksClose,
  selectWorkspaceProviderBlocksClose,
  selectWorktreeProviderBlocksClose,
  useLiveBackgroundTaskStore,
} from '@/stores/liveBackgroundTaskStore';
import { setChatInterestRedeclareHandler } from '@/lib/chat-interest/redeclare';
import { PairedChatPluginsPicker } from '@/paired-computers/PairedChatPluginsPicker';
import {
  announcedPairedComputerScopeOptions,
  localComposerPluginControls,
  PAIRED_DELIVERY_ROW_ACTIONS,
  PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
  pairedComputerScopeCapabilities,
  holdsQueuedInput,
  pairedPlanCard,
  readOnlyPlanHoldsComposer,
} from '@/lib/paired-computer-scope-capabilities';
import { resolveComposerPendingPlanExit } from '@/components/chat/resolveComposerPendingPlanExit';
import { PlanApprovalPrompt } from '@/components/chat/PlanApprovalPrompt';
import { composerTurnActivity } from '@/stores/chat/turn-activity';
import { PlanApprovalOutcomeError } from '@canopy/app-core';
import { PAIRED_SESSION_REFRESH_RESOURCE } from '@canopy/protocol/remote-control';
import { createDesktopLedgerFeedAnswerActions } from '@/lib/ledger/ledger-feed-answers';
import {
  createDesktopLedgerLiveStateSource,
  type LedgerLiveChatState,
} from '@/lib/ledger/ledger-live-state';
import type { LedgerChatTarget, LedgerLiveWait } from '@canopy/app-core';
import type { LedgerViewOpenResult } from '@canopy/protocol/ledger-view';
import { resolveTurnFileLocations } from '@/lib/turn-file-locations';
import { canTransferChatSession } from '@/lib/session-transfer-eligibility';
import {
  canOpenPairedComputerTask,
  refreshOneWindowSwitch,
} from '@/stores/oneWindowStore';
import {
  defaultRemoteControlState,
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import {
  acknowledgeWorktreeChatPageEntry,
  chatRenderStores,
  initializeVisibleContextSync,
  useChatStore,
} from '@/stores/chatStore';
import { composerEffortControl } from '@/components/chat/composerEffortControl';
import { toActiveComposerView } from '@/components/chat/types';
import { composerInterfaceMode } from '@/components/chat/useWorktreeChatSurfaceState';
import { getEffectiveSupportedThinkingLevelsForModel } from '@canopy/desktop-shared/types';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { pendingPairedUnread } from '../../paired-unread-holds';
import { refreshChatScopeRevisioned } from '../../slices/revisioned';
import {
  runPairedQueueAction,
  queuedEditStart,
  unsavedQueuedEditShown,
} from '../../slices/queue';
import type { UnsavedQueuedEdit } from '../../state';
import {
  InputDeliveryList,
  InputDeliveryRefusal,
} from '@canopy/ui-shared/components';
import type {
  ChatInputDeliveryAction,
  ChatInputDeliveryView,
} from '@canopy/protocol/remote-control/shell';
import {
  inputDeliveryViews,
  isInputLedger,
} from '@canopy/desktop-shared/chat-input-delivery';
import { createAppError } from '@canopy/protocol/app-errors';

/** What main sends for a paired call past its deadline (CAN-8536). */
const pairedCallTimedOut = (): Error =>
  Object.assign(
    new Error("The other computer didn't answer in time."),
    createAppError('external.remote_request_timed_out'),
  );
import { useSharedContainerReplicasStore } from '@/stores/sharedContainerReplicasStore';
import { evictChatTabTranscript } from '../../transcript-residency';
import {
  chatReadStateServices,
  useChatReadStateServices,
} from '@/lib/panels/chat-read-state';
import { PanelTabContextMenu } from '@canopy/ui-app/panel-tab-context-menu';
import { CHAT_READ_STATE_FAILED_TITLE } from '../../revisioned-copy';
// eslint-disable-next-line no-restricted-imports
import { readdirSync, readFileSync } from 'node:fs';
// eslint-disable-next-line no-restricted-imports
import { join, relative } from 'node:path';
import {
  isWorktreeKeyVisible,
  refreshInAppNotificationPrefs,
  refreshOsNotificationPrefs,
} from '@/lib/osNotifications';
import {
  getChatToastAttribution,
  showUnreadChatToast,
} from '@/stores/chat/notifications';
import {
  getRecordedUnreadChatAgentResponsePreview,
  recordUnreadChatAgentResponsePreview,
} from '@/stores/chat/unread-previews';
import {
  CHAT_DRAFT_WRITE_DELAY_MS,
  purgeStoredPairedChatDrafts,
  readChatDraft,
  writeChatDraft,
} from '@/lib/chatDraftStorage';
import { webCorePanelLayouts } from '@/lib/panels/panel-layout-storage';
import {
  ACTIVITY_CARD_HIDDEN_STORAGE_KEY,
  activityCardChatKey,
  useActivityCardStore,
} from '@/stores/activityCardStore';
import {
  advancePairedDeviceReadFence,
  advancePairedReadFence,
  isPairedAccountUnconfirmed,
  setPairedAccountUnconfirmed,
  waitForPairedAccountSettled,
} from '@/stores/chat/paired-computer/account-generation';
import type { Descendant } from 'slate';
import {
  announceCanopyCloudAccountChanged,
  followMainProcessAccountChanges,
} from '@/lib/canopyCloudAccountChange';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { openInWorkspaceContext } from '@/lib/contextScope';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  initNavigationHistoryTracking,
  useNavigationHistoryStore,
} from '@/stores/navigationHistoryStore';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { activeChatSelection } from '../../active-chat-selection';
import { PairedWorktreeTopBar } from '@/paired-computers/PairedWorktreeTopBar';
import { WorktreePart } from '@/components/panels/WorktreePart';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { pairedSidebarStore } from '@/paired-computers/paired-computers-sidebar-store';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { getChatPanelSyncOwnerKeys } from '@/lib/panels/chat-panel-sync';
import { useBrowserStore } from '@/stores/browserStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { chatBackendFor, isCapabilityUnavailable } from '../../backend';
import { preserveRendererOnlyTabFields } from '../../canonical-changes';
import type { ChatTab } from '../../types';
import {
  clearPairedComputerConnectionState,
  publishPairedComputerConnectionState,
  usePairedComputerConnectionStore,
} from '../connection-store';
import {
  clearPairedComputerModelCatalog,
  pairedComputerModelLabel,
  pairedComputerPickerModels,
  pairedChatHarness,
  pairedChatThinkingLevels,
  pairedComputerOfferedThinkingLevels,
  pairedComputerProviderAvailability,
  pairedCatalogNotice,
  pairedPickedRoute,
  pairedPickerLockedHarness,
  pairedTaskCatalog,
  publishPairedComputerProviderAvailability,
  publishPairedTaskCatalog,
  readPairedProviderAvailability,
  usePairedComputerModelCatalogStore,
} from '../model-catalog';
import { createPairedComputerChatBackendCore } from '../paired-computer-chat-backend';
import {
  closePairedComputerChats,
  declarePairedComputerChatInterest,
  changePairedComputerChatModel,
  dispatchPairedSend,
  dispatchPairedStop,
  pairedComputerChatBackend,
  readPairedComputerPluginCatalog,
  reopenPairedSession,
  setPairedComputerChatModelSelectionMode,
  setPairedComputerChatPluginSelections,
} from '../index';
import { mintFenceTokenFor } from '../dispatch-fence';
import { pairedPluginSelections } from '../translate';
import type { PairedFenceToken } from '../account-generation';

const MAC = 'Mb8kQz3Vh2xN0pRt5LwY7a';
const LINUX = 'Lx4_Tn9-Wd2Kc7Hs1Qe6Zb';

const qMac = (id: string): string =>
  qualifyId({ kind: 'paired-computer', deviceId: MAC }, id);
const qLinux = (id: string): string =>
  qualifyId({ kind: 'paired-computer', deviceId: LINUX }, id);

const CONNECTED_FULL: PairedComputerState = {
  status: 'connected',
  version: { protocolVersion: 26, appVersion: '1.25.0' },
  capabilities: ['approvals', 'chats', 'composer', 'send', 'sidebar'],
};

interface InvokeCall {
  readonly deviceId: string;
  readonly channel: string;
  readonly args: unknown[];
}

interface FakePairedComputersApi {
  readonly api: PairedComputersApi;
  readonly held: string[];
  readonly released: string[];
  readonly invokes: InvokeCall[];
  readonly emitState: (deviceId: string, state: PairedComputerState) => void;
  readonly emitUpdate: (deviceId: string, update: PairedComputerUpdate) => void;
}

function makeFakePairedComputersApi(options?: {
  readonly initialState?: PairedComputerState;
  readonly onInvoke?: (
    deviceId: string,
    channel: string,
    args: unknown[],
  ) => unknown;
}): FakePairedComputersApi {
  const stateListeners = new Map<
    string,
    Set<(state: PairedComputerState) => void>
  >();
  const updateListeners = new Map<
    string,
    Set<(update: PairedComputerUpdate) => void>
  >();
  const stateByDevice = new Map<string, PairedComputerState>();
  const deviceByHoldId = new Map<string, string>();
  const held: string[] = [];
  const released: string[] = [];
  const invokes: InvokeCall[] = [];
  let nextHoldSeq = 0;
  const initialState = options?.initialState ?? CONNECTED_FULL;

  const api: PairedComputersApi = {
    // The chat backend never updates a computer (CAN-7770).
    update: (): Promise<void> =>
      Promise.reject(new Error('Not used by the chat backend.')),
    hold: (
      deviceId: string,
    ): Promise<{ holdId: string; state: PairedComputerState }> => {
      nextHoldSeq += 1;
      const holdId = `hold-${nextHoldSeq}`;
      held.push(deviceId);
      deviceByHoldId.set(holdId, deviceId);
      const state = stateByDevice.get(deviceId) ?? initialState;
      stateByDevice.set(deviceId, state);
      return Promise.resolve({ holdId, state });
    },
    release: (holdId: string): Promise<void> => {
      const deviceId = deviceByHoldId.get(holdId);
      if (deviceId) {
        deviceByHoldId.delete(holdId);
        released.push(deviceId);
      }
      return Promise.resolve();
    },
    getState: (deviceId: string): Promise<PairedComputerState> =>
      Promise.resolve(stateByDevice.get(deviceId) ?? { status: 'idle' }),
    localProjectFacts: (): Promise<
      Record<string, PairedComputerLocalProjectFacts>
    > => Promise.resolve({}),
    invoke: (
      deviceId: string,
      channel: string,
      args: unknown[],
    ): Promise<unknown> => {
      invokes.push({ deviceId, channel, args });
      if (!oneWindowChannelAllowed(channel)) {
        return Promise.reject(
          new Error(`Channel ${channel} is outside one-window allowlist`),
        );
      }
      // Held to what that computer announced, as its host holds it.
      const announced = stateByDevice.get(deviceId) ?? initialState;
      if (
        !oneWindowInvocationAllowed(
          channel,
          args,
          new Set(
            announced.status === 'connected' ? announced.capabilities : [],
          ),
        )
      ) {
        return Promise.reject(
          new Error(
            `Invocation ${channel} failed one-window allowlist: ${JSON.stringify(args)}`,
          ),
        );
      }
      const serialized = JSON.stringify(args);
      if (serialized.includes('computer-')) {
        return Promise.reject(
          new Error(
            `Outgoing ${channel} leaked paired-computer qualified id: ${serialized}`,
          ),
        );
      }
      if (options?.onInvoke) {
        return Promise.resolve(options.onInvoke(deviceId, channel, args));
      }
      return Promise.resolve(undefined);
    },
    send: (): void => undefined,
    onStateChanged: (deviceId, cb) => {
      let set = stateListeners.get(deviceId);
      if (!set) {
        set = new Set();
        stateListeners.set(deviceId, set);
      }
      set.add(cb);
      return (): void => {
        set?.delete(cb);
      };
    },
    onUpdate: (deviceId, cb) => {
      let set = updateListeners.get(deviceId);
      if (!set) {
        set = new Set();
        updateListeners.set(deviceId, set);
      }
      set.add(cb);
      return (): void => {
        set?.delete(cb);
      };
    },
  };

  return {
    api,
    held,
    released,
    invokes,
    emitState: (deviceId: string, state: PairedComputerState): void => {
      stateByDevice.set(deviceId, state);
      const listeners = stateListeners.get(deviceId);
      if (!listeners) return;
      for (const listener of listeners) listener(state);
    },
    emitUpdate: (deviceId: string, update: PairedComputerUpdate): void => {
      const listeners = updateListeners.get(deviceId);
      if (!listeners) return;
      for (const listener of listeners) listener(update);
    },
  };
}

function makeMessage(
  id: string,
  role: 'user' | 'assistant',
  text: string,
): PersistedChatMessage {
  return {
    id,
    role,
    blocks: [{ type: 'text', text }],
    timestamp: 1_700_000_000_000,
  };
}

function makeWireSnapshot(overrides?: {
  readonly revision?: number;
  readonly messages?: PersistedChatMessage[];
  readonly transcriptLoaded?: boolean;
  readonly activeTurnUserMessageId?: string;
  readonly model?: string;
}): ChatStateSnapshot {
  const activeTurn = overrides?.activeTurnUserMessageId
    ? {
        userMessageId: overrides.activeTurnUserMessageId,
        startedAt: 1_700_000_000_100,
      }
    : undefined;
  return {
    schemaVersion: 1,
    projectId: 'proj-1',
    worktreeId: 'wt-1',
    revision: overrides?.revision ?? 1,
    tabsFile: {
      version: 1,
      revision: overrides?.revision ?? 1,
      activeTabId: 'chat-1',
      tabs: [
        {
          id: 'chat-1',
          kind: 'chat',
          title: 'Remote chat',
          providerType: 'claude',
          model: overrides?.model ?? 'claude-remote-only',
          approvalMode: 'ask',
          createdAt: '2026-11-25T17:00:00.000Z',
          messages: overrides?.messages ?? [
            makeMessage('m-1', 'user', 'Hello remote'),
          ],
          ...(overrides?.transcriptLoaded === false
            ? { transcriptLoaded: false }
            : {}),
        },
      ],
    },
    archives: [],
    runtimeByChatId: {
      'chat-1': {
        status: activeTurn ? 'streaming' : 'idle',
        ...(activeTurn ? { activeTurn } : {}),
        queuedMessageIds: [],
      },
    },
    queue: [],
  };
}

const REMOTE_MODEL_SNAPSHOT: ModelRegistrySnapshot = {
  claude: [
    {
      id: 'claude-remote-only',
      label: 'Claude Remote Only',
      description: 'Only installed on paired Mac',
    },
  ],
  codex: [
    {
      id: 'codex-remote-1',
      label: 'Codex Remote',
      description: 'Paired Mac Codex',
    },
  ],
  ollama: [],
  aliases: { 'remote-alias': 'claude-remote-only' },
};

/**
 * The same models as a paired computer projects them in its targeted
 * session snapshot, the paired picker's one catalog source (CAN-8352).
 */
const REMOTE_CATALOG: ModelCatalog = [
  {
    id: 'claude-remote-only',
    label: 'Claude Remote Only',
    description: 'Only installed on paired Mac',
    kind: 'model',
    provider: 'claude',
    harness: 'claude',
    available: true,
    aliases: ['remote-alias'],
  },
  {
    id: 'codex-remote-1',
    label: 'Codex Remote',
    description: 'Paired Mac Codex',
    kind: 'model',
    provider: 'codex',
    harness: 'codex',
    available: true,
  },
];

/** Publishes a paired chat's task catalog, as its computer's read does. */
function publishCatalogFor(
  target: { readonly projectId: string; readonly worktreeId: string },
  catalog: ModelCatalog,
): void {
  const project = pairedComputerAddress(target.projectId);
  const worktree = pairedComputerAddress(target.worktreeId);
  if (project === null || worktree === null)
    throw new Error('not a paired task');
  publishPairedTaskCatalog(
    project.deviceId,
    { workspaceLocalId: project.localId, worktreeLocalId: worktree.localId },
    catalog,
  );
}

function makeWireApproval(
  requestId: string,
  overrides?: Partial<ApprovalRequestEvent>,
): ApprovalRequestEvent {
  return {
    requestId,
    projectId: 'proj-1',
    worktreeId: 'wt-1',
    chatId: 'chat-1',
    provider: 'claude',
    title: 'Run shell command',
    description: 'ls -la',
    details: { kind: 'command', command: 'ls -la' },
    ...overrides,
  };
}

let oneWindowSwitchValue = false;
let currentPairedComputersApi: PairedComputersApi | undefined;
const localChatSetStateScopesCalls: unknown[] = [];
const localChatGetStateCalls: unknown[] = [];
const localMcpQuestionCalls: string[] = [];
const localClaudeTerminalCalls: unknown[] = [];
const localReadFilePreviewCalls: unknown[] = [];

async function setOneWindowSwitchForTest(
  enabled: boolean,
  pairedApi?: PairedComputersApi,
): Promise<void> {
  oneWindowSwitchValue = enabled;
  currentPairedComputersApi = pairedApi;
  const noopUnsub = (): void => undefined;
  const loadPreferences = (): Promise<PreferencesLoadResult> =>
    Promise.resolve({
      __oneWindowEnabled: oneWindowSwitchValue,
    } as PreferencesLoadResult);
  const api = {
    loadPreferences,
    // Test setup: a signed-in account, so paired chats have the account
    // baseline a real window reads before it opens any.
    loadCanopyCloudAccount: (): Promise<unknown> =>
      Promise.resolve({
        read: 'ok',
        hasApiKey: true,
        account: {
          id: 'acct-1',
          email: 'acct-1@example.test',
          isGuest: false,
        },
      }),
    onPreferencesSynced: () => noopUnsub,
    onPreferencesChanged: () => noopUnsub,
    pairedComputers: currentPairedComputersApi,
    readFilePreview: (req: unknown): Promise<never> => {
      localReadFilePreviewCalls.push(req);
      return Promise.reject(
        new Error(
          `Local readFilePreview must not be called for paired scope: ${JSON.stringify(req)}`,
        ),
      );
    },
    claudeTerminal: {
      getState: (
        projectId: string,
        worktreeId: string,
        chatId: string,
      ): Promise<never> => {
        localClaudeTerminalCalls.push({ projectId, worktreeId, chatId });
        return Promise.reject(
          new Error(
            `Local claudeTerminal.getState must not be called for paired scope: ${projectId}`,
          ),
        );
      },
    },
    chat: {
      setStateScopes: (decl: unknown): Promise<void> => {
        localChatSetStateScopesCalls.push(decl);
        return Promise.resolve();
      },
      getState: (req: unknown): Promise<never> => {
        localChatGetStateCalls.push(req);
        return Promise.reject(
          new Error(
            `Local chat.getState must not be called for paired scope: ${JSON.stringify(req)}`,
          ),
        );
      },
      setInterest: (decl: unknown): Promise<void> => {
        const serialized = JSON.stringify(decl);
        if (serialized.includes('computer-')) {
          return Promise.reject(
            new Error(`Local chat.setInterest leaked paired id: ${serialized}`),
          );
        }
        return Promise.resolve();
      },
      answerMcpQuestion: (req: unknown): Promise<never> => {
        localMcpQuestionCalls.push(`answer:${JSON.stringify(req)}`);
        return Promise.reject(
          new Error(
            `Local chat.answerMcpQuestion must not be called for paired scope: ${JSON.stringify(req)}`,
          ),
        );
      },
      dismissMcpQuestion: (req: unknown): Promise<never> => {
        localMcpQuestionCalls.push(`dismiss:${JSON.stringify(req)}`);
        return Promise.reject(
          new Error(
            `Local chat.dismissMcpQuestion must not be called for paired scope: ${JSON.stringify(req)}`,
          ),
        );
      },
    },
  } as unknown as CanopyApi;
  Object.defineProperty(window, 'api', {
    value: api,
    configurable: true,
    writable: true,
  });
  await refreshOneWindowSwitch();
}

/** The fence token a person's Send or Stop on this paired task would mint. */
function fenceFor(projectId: string): PairedFenceToken {
  const fence = mintFenceTokenFor(projectId);
  if (fence === undefined) throw new Error(`${projectId} is not a paired id`);
  return fence;
}

/** The plan fields a paired chat's tab carries for its approval card (CAN-8569). */
const PAIRED_PLAN_CARD_TAB_KEYS = [
  'hasOutstandingProposal',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'trackedPlanSource',
];

describe('Paired-computer chat backend & UI gating (CAN-7767)', () => {
  afterEach(async () => {
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    closePairedComputerChats();
    clearPairedComputerConnectionState();
    clearPairedComputerModelCatalog();
    localChatSetStateScopesCalls.length = 0;
    localChatGetStateCalls.length = 0;
    localMcpQuestionCalls.length = 0;
    localClaudeTerminalCalls.length = 0;
    localReadFilePreviewCalls.length = 0;
    await setOneWindowSwitchForTest(false, undefined);
    useRemoteControlStore.setState({
      hydrated: false,
      state: defaultRemoteControlState(),
    });
    useChatStore.setState({
      pendingApprovals: {},
      pendingQuestions: {},
      worktreeChats: {},
    });
  });

  it('loads transcripts, streams live events, sends text-only commands, and issues exact Stop with zero foreign IDs on the wire', async () => {
    const snapshotsByRevision = new Map<number, ChatStateSnapshot>([
      [1, makeWireSnapshot({ revision: 1 })],
    ]);
    const approvalsOnHost: ApprovalRequestEvent[] = [makeWireApproval('req-1')];
    let lastCommandEnvelope: unknown;
    let lastCancelPayload: unknown;

    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        switch (channel) {
          case 'chat:get-state':
            return snapshotsByRevision.get(1);
          case 'approval:resolved-default':
            return 'auto';
          case 'approval:pending-requests':
            return approvalsOnHost;
          case 'chat:command':
            lastCommandEnvelope = args[0];
            return {
              commandId: (args[0] as ChatCommandEnvelope).commandId,
              revision: 2,
              outcome: 'applied',
            };
          case 'chat:cancel':
            lastCancelPayload = args[0];
            return { outcome: 'stop_requested' };
          case 'chat:set-state-scopes':
          case 'chat:set-interest':
            return undefined;
          default:
            throw new Error(`Unexpected channel: ${channel}`);
        }
      },
    });

    const syncedApprovals: ApprovalRequestEvent[][] = [];
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
      onConnectionState: publishPairedComputerConnectionState,
      onConnectionCleared: clearPairedComputerConnectionState,
      onPendingApprovalsSnapshot: (_deviceId, approvals) => {
        syncedApprovals.push([...approvals]);
      },
    });

    const stateEvents: ChatStateChangedEvent[] = [];
    const chatEvents: ChatEvent[] = [];
    const queueEvents: ChatQueueUpdatedEvent[] = [];
    const approvalEvents: ApprovalRequestEvent[] = [];
    core.backend.chat.onStateChanged((event) => stateEvents.push(event));
    core.backend.chat.onChatEvent((event) => chatEvents.push(event));
    core.backend.chat.onChatQueueUpdated((event) => queueEvents.push(event));
    core.backend.approvals.onRequest((event) => approvalEvents.push(event));

    // Declare scope before reading snapshot (matches RevisionedChatSync order).
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });

    const snapshot = await core.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });

    // Every ID in the returned snapshot is qualified for MAC.
    expect(snapshot.projectId).toBe(qMac('proj-1'));
    expect(snapshot.worktreeId).toBe(qMac('wt-1'));
    expect(snapshot.tabsFile.activeTabId).toBe(qMac('chat-1'));
    expect(snapshot.tabsFile.tabs[0]?.id).toBe(qMac('chat-1'));
    expect(snapshot.runtimeByChatId[qMac('chat-1')]?.status).toBe('idle');

    // Wait for the background pending approvals sync. The model catalog
    // isn't read here: it comes with the task's targeted session snapshot
    // (CAN-8352), so a model-registry:get would fail this fake.
    await Promise.resolve();
    await Promise.resolve();
    expect(pairedComputerModelLabel(REMOTE_CATALOG, 'claude-remote-only')).toBe(
      'Claude Remote Only',
    );
    expect(pairedComputerModelLabel(REMOTE_CATALOG, 'remote-alias')).toBe(
      'Claude Remote Only',
    );
    expect(syncedApprovals.at(-1)?.[0]?.requestId).toBe(qMac('req-1'));

    // Read-only resolved default mode crosses approval:resolved-default with stripped IDs.
    const defaultMode = await core.backend.approvals.getResolvedDefault({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(defaultMode).toBe('auto');

    // Exact Stop when idle does not invoke chat:cancel.
    const idleCancel = await core.dispatch.cancel(fenceFor(qMac('proj-1')), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    });
    expect(idleCancel).toEqual({ outcome: 'turn_not_active' });
    expect(lastCancelPayload).toBeUndefined();

    // Send text-only message via chat.send_message.
    const sendResult = await core.dispatch.sendMessage(
      fenceFor(qMac('proj-1')),
      {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
        chatId: qMac('chat-1'),
        text: 'Run the test suite',
        userMessageId: 'user-msg-1',
      },
    );
    expect(sendResult).toEqual({});
    expect(lastCommandEnvelope).toMatchObject({
      schemaVersion: 1,
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      command: {
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'user-msg-1',
        text: 'Run the test suite',
      },
    });
    expect(
      Object.keys(lastCommandEnvelope as Record<string, unknown>).sort(),
    ).toEqual([
      'command',
      'commandId',
      'projectId',
      'schemaVersion',
      'worktreeId',
    ]);

    // Live runtime + streaming delta arrives from paired computer.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-2',
          occurredAt: '2026-11-25T18:00:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'runtime.patched',
              chatId: 'chat-1',
              runtime: {
                status: 'streaming',
                activeTurn: {
                  userMessageId: 'user-msg-1',
                  startedAt: 1_700_000_000_500,
                },
                queuedMessageIds: [],
              },
            },
            {
              type: 'message.upserted',
              chatId: 'chat-1',
              message: makeMessage('a-1', 'assistant', 'Running tests...'),
            },
          ],
        },
      ],
    });
    expect(stateEvents).toHaveLength(1);
    expect(stateEvents[0]?.projectId).toBe(qMac('proj-1'));
    expect(stateEvents[0]?.eventId).toBe(`computer-${MAC}:ev-2`);

    // Sending a second message while running queues on the paired computer
    // without clobbering the active turn's userMessageId for exact Stop.
    await core.dispatch.sendMessage(fenceFor(qMac('proj-1')), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
      text: 'Follow up after tests',
      userMessageId: 'user-msg-2',
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:queue-updated',
      args: [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          queue: [
            {
              id: 'q-1',
              text: 'Follow up after tests',
              origin: 'desktop',
              enqueuedAtMs: 1_700_000_000_600,
            },
          ],
        },
      ],
    });
    expect(queueEvents[0]?.chatId).toBe(qMac('chat-1'));

    // Exact Stop targets the running turn ('user-msg-1'), NOT the queued follow-up ('user-msg-2').
    const cancelResult = await core.dispatch.cancel(fenceFor(qMac('proj-1')), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    });
    expect(cancelResult).toEqual({ outcome: 'stop_requested' });
    expect(lastCancelPayload).toEqual({
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      expectedUserMessageId: 'user-msg-1',
    });

    // Live chat:event and approval:request qualify IDs and ignore undeclared scopes.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:event',
      args: [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          type: 'text_delta',
          data: { delta: 'hi' },
        },
      ],
    });
    expect(chatEvents[0]?.chatId).toBe(qMac('chat-1'));

    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [makeWireApproval('req-undeclared', { worktreeId: 'wt-other' })],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [makeWireApproval('req-live')],
    });
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.requestId).toBe(qMac('req-live'));

    // Releasing all scopes releases the device hold cleanly.
    await core.backend.chat.setStateScopes({ kind: 'scopes', scopes: [] });
    expect(fake.released).toEqual([MAC]);
  });

  it('shows reconnecting state on drop and recovers scopes, interest, approvals, and missed messages without loss or duplication', async () => {
    let pendingApprovalsOnHost: ApprovalRequestEvent[] = [
      makeWireApproval('req-before-drop'),
    ];
    let currentWireSnapshot = makeWireSnapshot({
      revision: 1,
      messages: [makeMessage('m-1', 'user', 'First')],
    });
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          return currentWireSnapshot;
        }
        if (channel === 'approval:pending-requests') {
          return pendingApprovalsOnHost;
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });

    await setOneWindowSwitchForTest(true, fake.api);

    const hydrated = await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    expect(hydrated).toBe('installed');
    expect(localChatGetStateCalls).toEqual([]);
    expect(JSON.stringify(localChatSetStateScopesCalls)).not.toContain(
      'computer-',
    );

    const scopeKey = `${qMac('proj-1')}/${qMac('wt-1')}`;
    expect(
      useChatStore
        .getState()
        .worktreeChats[scopeKey]?.tabs[0]?.messages.map((m) => m.id),
    ).toEqual(['m-1']);

    const initialScopeInvokes = fake.invokes.filter(
      (call) => call.channel === 'chat:set-state-scopes',
    ).length;

    // Drop connection -> banner shows reconnecting state while transcript stays visible.
    fake.emitState(MAC, { status: 'connecting' });
    expect(
      usePairedComputerConnectionStore.getState().byDevice[MAC]?.everConnected,
    ).toBe(true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(
        createElement(ChatStateNotices, {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
        }),
      );
    });
    expect(
      container.querySelector(
        '[data-testid="paired-computer-connection-banner"]',
      )?.textContent,
    ).toContain('Reconnecting');

    // While disconnected, a message arrived on the host, req-before-drop settled, and req-after-reconnect arrived.
    currentWireSnapshot = makeWireSnapshot({
      revision: 3,
      messages: [
        makeMessage('m-1', 'user', 'First'),
        makeMessage('m-2', 'assistant', 'Missed while offline'),
      ],
    });
    pendingApprovalsOnHost = [makeWireApproval('req-after-reconnect')];

    // Reconnect: re-declares scopes, refreshes store snapshot, reconciles approvals, clears banner.
    await act(async () => {
      fake.emitState(MAC, CONNECTED_FULL);
      fake.emitUpdate(MAC, { type: 'reconnected' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(
      fake.invokes.filter((call) => call.channel === 'chat:set-state-scopes')
        .length,
    ).toBeGreaterThan(initialScopeInvokes);
    // Transcript recovered missed message with zero duplication and stale cleared.
    const recoveredTab =
      useChatStore.getState().worktreeChats[scopeKey]?.tabs[0];
    expect(recoveredTab?.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);
    expect(recoveredTab?.transcriptStale).toBeFalsy();
    // Stale approval removed and current approval present.
    expect(Object.keys(useChatStore.getState().pendingApprovals)).toEqual([
      qMac('req-after-reconnect'),
    ]);

    act(() => {
      root.render(
        createElement(ChatStateNotices, {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
        }),
      );
    });
    expect(
      container.querySelector(
        '[data-testid="paired-computer-connection-banner"]',
      ),
    ).toBeNull();

    // Body-less snapshot after reconnect preserves transcriptStale so paged catch-up knows to reload.
    currentWireSnapshot = makeWireSnapshot({
      revision: 4,
      messages: [],
      transcriptLoaded: false,
    });
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      fake.emitUpdate(MAC, { type: 'reconnected' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const bodylessTab =
      useChatStore.getState().worktreeChats[scopeKey]?.tabs[0];
    expect(bodylessTab?.transcriptStale).toBe(true);
    expect(bodylessTab?.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('refuses every unsupported member with capability_unavailable and gates behind one-window switch', async () => {
    const fake = makeFakePairedComputersApi();
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
    });
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    const target = { ...scope, chatId: qMac('chat-1') };

    const unsupportedCalls: Array<() => Promise<unknown>> = [
      () => core.backend.chat.archiveTab({ ...scope, tabId: qMac('chat-1') }),
      () =>
        core.backend.chat.changeModel({ ...target, model: 'claude-sonnet' }),
      () =>
        core.backend.chat.cancelQueuedMessage({
          ...target,
          entryId: 'q-1',
        }),
      () =>
        core.backend.chat.editQueuedMessage({
          ...target,
          entryId: 'q-1',
          text: 'edited',
        }),
      () =>
        core.backend.chat.forceQueuedMessage({
          ...target,
          entryId: 'q-1',
        }),
      () => core.backend.chat.togglePlanMode({ ...target, enabled: true }),
      () =>
        core.backend.chat.toggleThinkingLevel({
          ...target,
          level: 'high',
        }),
      () => core.backend.chat.toggleCodexFastMode({ ...target, enabled: true }),
      () =>
        core.backend.chat.updatePlugins({
          ...target,
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
          },
        }),
      () =>
        core.dispatch.sendMessage(fenceFor(target.projectId), {
          ...target,
          text: 'with attachment',
          userMessageId: 'user-attach-1',
          attachmentPaths: ['/etc/passwd'],
        }),
      () =>
        core.backend.chat.command({
          schemaVersion: 1,
          commandId: 'cmd-create',
          ...scope,
          command: { type: 'chat.create_tab', tabId: qMac('chat-2') },
        }),
      () =>
        core.backend.chat.command({
          schemaVersion: 1,
          commandId: 'cmd-mark-read',
          ...scope,
          command: { type: 'chat.mark_read', chatId: qMac('chat-1') },
        }),
      () =>
        core.backend.chat.command({
          schemaVersion: 1,
          commandId: 'cmd-settings',
          ...scope,
          command: {
            type: 'chat.patch_tab_settings',
            tabId: qMac('chat-1'),
            patch: { pinned: true },
          },
        }),
      () =>
        core.backend.approvals.respond({
          ...target,
          requestId: qMac('req-1'),
          decision: { behavior: 'allow', scope: 'once' },
        }),
      () =>
        core.backend.approvals.respondSecretInput({
          ...target,
          requestId: qMac('req-1'),
          bindingId: 'b-1',
          secret: 's',
        }),
      () =>
        core.backend.approvals.dismiss({
          ...target,
          requestId: qMac('req-1'),
        }),
      () =>
        core.backend.approvals.setMode({
          ...target,
          mode: 'full-access',
        }),
      () =>
        core.backend.secretRequests.submit({
          chatId: qMac('chat-1'),
          requestId: qMac('req-1'),
          values: { TOKEN: 'x' },
          useHeld: [],
        }),
      () =>
        core.backend.secretRequests.decline({
          chatId: qMac('chat-1'),
          requestId: qMac('req-1'),
        }),
    ];

    for (const invoke of unsupportedCalls) {
      let caught: unknown;
      try {
        await invoke();
      } catch (err) {
        caught = err;
      }
      expect(isCapabilityUnavailable(caught)).toBe(true);
    }

    // Window-local tab activation succeeds without crossing the tunnel.
    const activateResult = await core.backend.chat.command({
      schemaVersion: 1,
      commandId: 'cmd-activate',
      ...scope,
      command: { type: 'chat.activate_tab', tabId: qMac('chat-1') },
    });
    expect(activateResult.outcome).toBe('applied');
    expect(fake.invokes).toEqual([]);

    // With one-window switch OFF, chatBackendFor refuses paired-computer calls
    // without touching window.api.chat or window.api.pairedComputers.
    await setOneWindowSwitchForTest(false, fake.api);
    let offError: unknown;
    try {
      await chatBackendFor({ projectId: qMac('proj-1') }).chat.getState(scope);
    } catch (err) {
      offError = err;
    }
    expect(isCapabilityUnavailable(offError)).toBe(true);

    // Local chats remain routed to the local backend untouched.
    expect(isPairedComputerId('local-proj')).toBe(false);
    expect(chatBackendFor({ projectId: 'local-proj' })).not.toBe(
      chatBackendFor({ projectId: qMac('proj-1') }),
    );
  });

  it("offers no workflow start or implementation for a paired chat's OpenCode or Cursor plan, even where that computer announces planResolution (CAN-8569)", () => {
    // Every one-window capability announced, planResolution included: the host
    // refuses the paired window's approving patch for these plans, so the
    // window must offer no workflow launch that would send it as cleanup.
    // A paired tab carries no waiting plan in this part either (see the
    // stripped pendingPlanExit below).
    const caps = pairedComputerScopeCapabilities(
      createDesktopCapabilities('linux', {}, {}),
      announcedPairedComputerScopeOptions(() => true),
    );
    for (const resolvedProvider of ['opencode', 'cursor'] as const) {
      expect(
        deriveChatWorkflowCapabilities({
          resolvedProvider,
          interfaceMode: 'canopy',
          target: 'worktree',
          capabilities: caps,
        }),
      ).toMatchObject({ planPipeline: false, planImplementation: false });
    }
  });

  it('keeps paired-computer capabilities strict, isolates two computers, and renders approvals and queued rows read-only', async () => {
    const localCaps = createDesktopCapabilities('linux', {}, {});
    const pairedCaps = pairedComputerScopeCapabilities(localCaps, {
      composer: true,
    });

    expect(pairedCaps.chatTabCreation).toBe(false);
    expect(pairedCaps.chatQueueEdits).toBe(false);
    expect(pairedCaps.chatQueueCancel).toBe(false);
    expect(pairedCaps.chatApprovalMode).toBe(false);
    expect(pairedCaps.chatApprovalModeReadOnly).toBe(true);
    expect(pairedCaps.chatApprovalRespond).toBe(false);
    expect(pairedCaps.chatModelChange).toBe(false);
    expect(pairedCaps.chatReadState).toBe(false);
    expect(pairedCaps.chatThinkingLevel).toBe(false);
    expect(pairedCaps.chatFastMode).toBe(false);
    expect(pairedCaps.chatPluginSelections).toBe(false);
    expect(pairedCaps.chatWorkflows?.planMode).toBe(false);
    expect(pairedCaps.fileSystemAccess).toBe('none');
    expect(pairedCaps.terminalPty).toBe(false);

    // Local capabilities keep every editable affordance enabled.
    expect(localCaps.chatTabCreation).toBe(true);
    expect(localCaps.chatQueueCancel).toBe(true);
    expect(localCaps.chatApprovalRespond).toBe(true);
    expect(localCaps.chatModelChange).toBe(true);

    // Two paired computers with identical local IDs never collide in catalogs or picker rows.
    const pickerRows = pairedComputerPickerModels(
      REMOTE_CATALOG,
      'unlisted-remote-model',
    );
    expect(pickerRows.map((m) => m.id)).toEqual([
      'claude-remote-only',
      'codex-remote-1',
      'unlisted-remote-model',
    ]);
    expect(pickerRows.at(-1)?.available).toBe(false);
    expect(qMac('chat-1')).not.toBe(qLinux('chat-1'));

    // ToolApprovalDock renders both tool approvals and secret-input approvals read-only.
    const fake = makeFakePairedComputersApi();
    await setOneWindowSwitchForTest(true, fake.api);
    publishPairedComputerConnectionState(MAC, CONNECTED_FULL);
    const toolApproval = makeWireApproval(qMac('req-tool'), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    });
    const secretApproval = makeWireApproval(qMac('req-secret'), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
      secretInput: {
        kind: 'secret-input',
        bindingId: 'bind-1',
        label: 'API key',
      },
    });
    useChatStore.setState({
      pendingApprovals: {
        [toolApproval.requestId]: toolApproval,
      },
    });

    const client = createDesktopCanopyClient();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    act(() => {
      root.render(
        createElement(CanopyClientProvider, {
          client,
          children: createElement(ToolApprovalDock, {
            projectId: qMac('proj-1'),
            worktreeId: qMac('wt-1'),
            chatId: qMac('chat-1'),
          }),
        }),
      );
    });
    expect(
      container.querySelector('[data-testid="tool-approval-allow"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Answer on the paired computer.');

    act(() => {
      useChatStore.setState({
        pendingApprovals: {
          [secretApproval.requestId]: secretApproval,
        },
      });
    });
    expect(
      container.querySelector('[data-testid="tool-approval-secret-input"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="tool-approval-read-only-hint"]')
        ?.textContent,
    ).toContain('Answer on the paired computer.');

    // QueuedMessageCompactRow hides Edit, Steer, Run now, and Cancel when omitted for paired scopes.
    act(() => {
      root.render(
        createElement(QueuedMessageCompactRow, {
          message: {
            text: 'Queued on Mac',
            hostQueueEntryId: 'q-1',
            origin: 'desktop',
          },
          index: 0,
        }),
      );
    });
    expect(container.textContent).toContain('Queued on Mac');
    expect(container.querySelectorAll('button')).toHaveLength(0);

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('drops spoofed cross-device or undeclared pushes, rejects mismatched getState scopes, and strips peer attachment paths', async () => {
    const uncPath = '\\\\evil-host\\share\\secret.png';
    const rawSnapshot = makeWireSnapshot({
      revision: 1,
      messages: [
        {
          ...makeMessage('m-1', 'user', 'With peer attachment'),
          attachmentPaths: [uncPath, '/etc/passwd'],
          attachmentPromptContexts: [
            { attachmentPath: uncPath, promptKind: 'in-app-browser-resource' },
          ],
        },
      ],
    });
    let returnMismatchedScope = false;

    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          return returnMismatchedScope
            ? { ...rawSnapshot, projectId: 'proj-other' }
            : rawSnapshot;
        }
        if (channel === 'chat:get-transcript-page') {
          return {
            transcriptRevision: 1,
            messages: [
              {
                ...makeMessage('m-old', 'user', 'Paged attachment'),
                attachmentPaths: [uncPath],
                attachmentPromptContexts: [
                  {
                    attachmentPath: uncPath,
                    promptKind: 'in-app-browser-resource',
                  },
                ],
              },
            ],
            hasMoreBefore: false,
            totalCount: 1,
          };
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });

    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
    });
    const stateEvents: ChatStateChangedEvent[] = [];
    const chatEvents: ChatEvent[] = [];
    const queueEvents: ChatQueueUpdatedEvent[] = [];
    const approvalEvents: ApprovalRequestEvent[] = [];
    const autoResolvedEvents: Array<{ requestId: string }> = [];
    core.backend.chat.onStateChanged((e) => stateEvents.push(e));
    core.backend.chat.onChatEvent((e) => chatEvents.push(e));
    core.backend.chat.onChatQueueUpdated((e) => queueEvents.push(e));
    core.backend.approvals.onRequest((e) => approvalEvents.push(e));
    core.backend.approvals.onAutoResolved((e) => autoResolvedEvents.push(e));

    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });

    // getState strips peer-supplied attachment paths and prompt contexts.
    const snapshot = await core.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(
      snapshot.tabsFile.tabs[0]?.messages[0]?.attachmentPaths,
    ).toBeUndefined();
    expect(
      snapshot.tabsFile.tabs[0]?.messages[0]?.attachmentPromptContexts,
    ).toBeUndefined();

    // getTranscriptPage strips peer-supplied attachment paths and prompt contexts.
    const page = await core.backend.chat.getTranscriptPage({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    });
    expect(page.messages[0]?.attachmentPaths).toBeUndefined();
    expect(page.messages[0]?.attachmentPromptContexts).toBeUndefined();

    // getState rejects a peer snapshot whose scope mismatches the request.
    returnMismatchedScope = true;
    await expect(
      core.backend.chat.getState({
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
      }),
    ).rejects.toThrow(/unexpected scope/i);
    returnMismatchedScope = false;

    // Spoofed cross-device IDs in pushes from MAC are dropped.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-spoof',
          occurredAt: '2026-11-25T19:00:00Z',
          projectId: qLinux('proj-1'),
          worktreeId: qLinux('wt-1'),
          baseRevision: 1,
          revision: 2,
          changes: [],
        },
      ],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:event',
      args: [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: qLinux('chat-1'),
          type: 'text_delta',
          data: { delta: 'spoofed' },
        },
      ],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [makeWireApproval(qLinux('req-spoof'))],
    });

    // Undeclared-scope pushes are dropped on every channel.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-undeclared',
          occurredAt: '2026-11-25T19:00:00Z',
          projectId: 'proj-undeclared',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [],
        },
      ],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:event',
      args: [
        {
          projectId: 'proj-undeclared',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          type: 'text_delta',
          data: { delta: 'undeclared' },
        },
      ],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:queue-updated',
      args: [
        {
          projectId: 'proj-undeclared',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          queue: [],
        },
      ],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:auto-resolved',
      args: [
        {
          requestId: 'req-1',
          projectId: 'proj-undeclared',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          resolution: 'approved',
        },
      ],
    });

    expect(stateEvents).toHaveLength(0);
    expect(chatEvents).toHaveLength(0);
    expect(queueEvents).toHaveLength(0);
    expect(approvalEvents).toHaveLength(0);
    expect(autoResolvedEvents).toHaveLength(0);

    // Valid declared-scope pushes strip attachment paths on live deltas and queues.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-live-attach',
          occurredAt: '2026-11-25T19:01:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'message.upserted',
              chatId: 'chat-1',
              message: {
                ...makeMessage('m-2', 'user', 'Live attachment'),
                attachmentPaths: [uncPath],
                attachmentPromptContexts: [
                  {
                    attachmentPath: uncPath,
                    promptKind: 'in-app-browser-resource',
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(stateEvents).toHaveLength(1);
    const upserted = stateEvents[0]?.changes[0];
    expect(upserted?.type).toBe('message.upserted');
    if (upserted?.type === 'message.upserted') {
      expect(upserted.message.attachmentPaths).toBeUndefined();
      expect(upserted.message.attachmentPromptContexts).toBeUndefined();
    }

    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:queue-updated',
      args: [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          queue: [
            {
              id: 'q-attach',
              text: 'Queued with attachment',
              origin: 'desktop',
              enqueuedAtMs: 1_700_000_000_900,
              attachmentPaths: [uncPath],
              attachmentPromptContexts: [
                {
                  attachmentPath: uncPath,
                  promptKind: 'in-app-browser-resource',
                },
              ],
            },
          ],
        },
      ],
    });
    expect(queueEvents).toHaveLength(1);
    expect(queueEvents[0]?.queue[0]?.attachmentPaths).toBeUndefined();
    expect(queueEvents[0]?.queue[0]?.attachmentPromptContexts).toBeUndefined();
  });

  it('preserves declared scopes across hold release, recovers from refresh_error on reconnect, and ignores stale snapshot runtime for Stop', async () => {
    // Part A: hold release preserves declared scopes and interest, and re-hold recovers.
    let reconnectedScopes: Array<{ projectId: string; worktreeId: string }> =
      [];
    const fakeHold = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fakeHold.api,
      onDeviceReconnected: (_deviceId, scopes) => {
        reconnectedScopes = [...scopes];
      },
    });
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });
    await core.setInterest({
      focused: [
        {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: qMac('chat-1'),
        },
      ],
      warm: [],
    });
    // Host ends session -> hold is released, but declared scopes & interest stay remembered.
    fakeHold.emitState(MAC, {
      status: 'unavailable',
      reason: 'ended',
      message: null,
    });
    expect(fakeHold.released).toEqual([MAC]);
    const scopesBeforeRehold = fakeHold.invokes.filter(
      (i) => i.channel === 'chat:set-state-scopes',
    ).length;
    const interestBeforeRehold = fakeHold.invokes.filter(
      (i) => i.channel === 'chat:set-interest',
    ).length;

    // Device comes back online; re-holding restores scopes, interest, and triggers reconnect recovery.
    core.reopenEndedDevice(MAC);
    fakeHold.emitState(MAC, CONNECTED_FULL);
    await core.backend.approvals.getResolvedDefault({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      fakeHold.invokes.filter((i) => i.channel === 'chat:set-state-scopes')
        .length,
    ).toBeGreaterThan(scopesBeforeRehold);
    expect(
      fakeHold.invokes.filter((i) => i.channel === 'chat:set-interest').length,
    ).toBeGreaterThan(interestBeforeRehold);
    expect(reconnectedScopes).toEqual([
      { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') },
    ]);

    // Part B: older getState snapshot cannot clobber newer runtime.patched for exact Stop.
    let resolveStaleSnapshot: ((snap: ChatStateSnapshot) => void) | undefined;
    let lastCancelPayload: unknown;
    const fakeStop = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          return new Promise<ChatStateSnapshot>((resolve) => {
            resolveStaleSnapshot = resolve;
          });
        }
        if (channel === 'chat:cancel') {
          lastCancelPayload = args[0];
          return { outcome: 'stop_requested' };
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    const stopCore = createPairedComputerChatBackendCore({
      getApi: () => fakeStop.api,
    });
    await stopCore.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });
    const staleSnapshotPromise = stopCore.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    // Wait a tick for chat:get-state to be in flight.
    await Promise.resolve();
    await Promise.resolve();
    // Newer revision 5 runtime arrives before the stale revision 2 snapshot resolves.
    fakeStop.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-5',
          occurredAt: '2026-11-25T19:05:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 4,
          revision: 5,
          changes: [
            {
              type: 'runtime.patched',
              chatId: 'chat-1',
              runtime: {
                status: 'streaming',
                activeTurn: {
                  userMessageId: 'user-msg-new',
                  startedAt: 1_700_000_005_000,
                },
                queuedMessageIds: [],
              },
            },
          ],
        },
      ],
    });
    resolveStaleSnapshot?.(
      makeWireSnapshot({
        revision: 2,
        activeTurnUserMessageId: 'user-msg-old',
      }),
    );
    await staleSnapshotPromise;
    await stopCore.dispatch.cancel(fenceFor(qMac('proj-1')), {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    });
    expect(lastCancelPayload).toEqual({
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      expectedUserMessageId: 'user-msg-new',
    });

    // Part C: reconnect recovers a scope stuck in refresh_error.
    let failGetState = false;
    let storeWireSnapshot = makeWireSnapshot({
      revision: 1,
      messages: [makeMessage('m-1', 'user', 'Before outage')],
    });
    const fakeStore = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          if (failGetState) {
            throw new Error('Paired computer disconnected');
          }
          return storeWireSnapshot;
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fakeStore.api);
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    const scopeKey = `${qMac('proj-1')}/${qMac('wt-1')}`;

    // Trigger refresh_error while disconnected.
    failGetState = true;
    fakeStore.emitState(MAC, { status: 'connecting' });
    useChatStore
      .getState()
      .recoverChatScopeAfterReconnect(qMac('proj-1'), qMac('wt-1'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(useChatStore.getState().chatStateSync[scopeKey]?.phase).toBe(
      'refresh_error',
    );

    // Reconnect with a newer snapshot -> scope automatically leaves refresh_error and loads missed message.
    failGetState = false;
    storeWireSnapshot = makeWireSnapshot({
      revision: 3,
      messages: [
        makeMessage('m-1', 'user', 'Before outage'),
        makeMessage('m-missed', 'assistant', 'Recovered after refresh_error'),
      ],
    });
    await act(async () => {
      fakeStore.emitState(MAC, CONNECTED_FULL);
      fakeStore.emitUpdate(MAC, { type: 'reconnected' });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().chatStateSync[scopeKey]?.phase).toBe('live');
    expect(
      useChatStore
        .getState()
        .worktreeChats[scopeKey]?.tabs[0]?.messages.map((m) => m.id),
    ).toEqual(['m-1', 'm-missed']);
  });

  it('never falls back to local IPC for paired questions and keeps the paired model picker browsable read-only', async () => {
    const fake = makeFakePairedComputersApi();
    await setOneWindowSwitchForTest(true, fake.api);

    useChatStore.setState({
      pendingQuestions: {
        'q-remote-1': {
          requestId: 'q-remote-1',
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: qMac('chat-1'),
          questions: [
            {
              question: 'Pick an option',
              header: 'Choice',
              options: ['A'],
              multiSelect: false,
            },
          ],
        },
      },
    });

    await expect(
      useChatStore
        .getState()
        .answerMcpQuestionAndWait('q-remote-1', [
          { question: 'Pick an option', selectedOptions: ['A'] },
        ]),
    ).rejects.toThrow(/not accepted/i);
    await expect(
      useChatStore.getState().dismissMcpQuestionAndWait('q-remote-1'),
    ).rejects.toThrow(/not accepted/i);
    expect(localMcpQuestionCalls).toEqual([]);
    expect(fake.invokes).toEqual([]);

    // Read-only RemoteControlModelPicker opens to browse models without calling onSelect.
    const onSelect = jest.fn();
    const pickerModels = pairedComputerPickerModels(
      REMOTE_CATALOG,
      'claude-remote-only',
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(RemoteControlModelPicker, {
          catalog: pickerModels,
          currentModel: 'claude-remote-only',
          currentModelLabel: 'Claude Remote Only',
          providerType: 'claude',
          readOnlyReason: 'Change model on the paired computer.',
          openSignal: 0,
          onSelect,
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      root.render(
        createElement(RemoteControlModelPicker, {
          catalog: pickerModels,
          currentModel: 'claude-remote-only',
          currentModelLabel: 'Claude Remote Only',
          providerType: 'claude',
          readOnlyReason: 'Change model on the paired computer.',
          openSignal: 1,
          onSelect,
        }),
      );
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Claude Remote Only');
    const optionButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    expect(optionButtons.length).toBeGreaterThan(0);
    for (const btn of optionButtons) {
      act(() => btn.click());
    }
    expect(onSelect).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('skips local claudeTerminal lookup on send, keeps controller active tab across host switches/reconnect, and sanitizes live transcript-sync events & previews', async () => {
    const uncPath = '\\\\evil-host\\share\\live.png';
    const sentCommands: unknown[] = [];
    const twoTabSnapshot = (revision: number): ChatStateSnapshot => ({
      ...makeWireSnapshot({ revision }),
      tabsFile: {
        version: 1,
        revision,
        activeTabId: 'chat-1',
        tabs: [
          {
            id: 'chat-1',
            kind: 'chat',
            title: 'Paired Claude terminal chat',
            providerType: 'claude',
            model: 'claude-remote-only',
            approvalMode: 'ask',
            createdAt: '2026-11-25T17:00:00.000Z',
            messages: [makeMessage('m-1', 'user', 'Tab 1')],
            claudeTerminal: {
              terminalId: 'remote-term-1',
              turnState: 'idle',
            },
          },
          {
            id: 'chat-2',
            kind: 'chat',
            title: 'Second remote chat',
            providerType: 'claude',
            model: 'claude-remote-only',
            approvalMode: 'ask',
            createdAt: '2026-11-25T17:05:00.000Z',
            messages: [makeMessage('m-2', 'user', 'Tab 2')],
          },
        ],
      },
      runtimeByChatId: {
        'chat-1': { status: 'idle', queuedMessageIds: [] },
        'chat-2': { status: 'idle', queuedMessageIds: [] },
      },
    });
    let currentRevision = 1;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state')
          return twoTabSnapshot(currentRevision);
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command') {
          sentCommands.push(args[0]);
          return {
            commandId: (args[0] as ChatCommandEnvelope).commandId,
            revision: currentRevision + 1,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });

    await setOneWindowSwitchForTest(true, fake.api);
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    const scopeKey = `${qMac('proj-1')}/${qMac('wt-1')}`;

    const unsubState = chatBackendFor({
      projectId: qMac('proj-1'),
    }).chat.onStateChanged((event) => {
      useChatStore.getState().handleChatStateChanged(event);
    });

    // 1. Sending to a paired Claude tab with host claudeTerminal metadata never calls local claudeTerminal.getState.
    await useChatStore.getState().sendMessage(
      'Hello remote Claude',
      undefined,
      {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
        chatId: qMac('chat-1'),
      },
      undefined,
      { pairedFence: fenceFor(qMac('proj-1')) },
    );
    expect(localClaudeTerminalCalls).toEqual([]);
    expect(sentCommands).toHaveLength(1);
    expect(sentCommands[0]).toMatchObject({
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      command: {
        type: 'chat.send_message',
        chatId: 'chat-1',
        text: 'Hello remote Claude',
      },
    });

    // 2. Controller switches to chat-2 locally; host tab.active_changed and reconnect refresh keep chat-2 active.
    useChatStore.setState((state) => {
      const wc = state.worktreeChats[scopeKey];
      if (!wc) return state;
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [scopeKey]: {
            ...wc,
            activeTabId: qMac('chat-2'),
            lastActiveEditableChatId: qMac('chat-2'),
          },
        },
      };
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-host-active-1',
          occurredAt: '2026-11-25T19:40:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'tab.active_changed',
              activeTabId: 'chat-1',
              lastActiveEditableChatId: 'chat-1',
            },
          ],
        },
      ],
    });
    expect(useChatStore.getState().worktreeChats[scopeKey]?.activeTabId).toBe(
      qMac('chat-2'),
    );
    expect(useChatStore.getState().chatStateSync[scopeKey]?.revision).toBe(2);

    // Reconnect with snapshot whose host activeTabId is chat-1 still keeps controller on chat-2.
    currentRevision = 3;
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      fake.emitUpdate(MAC, { type: 'reconnected' });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().worktreeChats[scopeKey]?.activeTabId).toBe(
      qMac('chat-2'),
    );
    expect(useChatStore.getState().chatStateSync[scopeKey]?.revision).toBe(3);

    // 3. Live claude_terminal_transcript_sync chat:event strips peer attachmentPaths, attachmentPromptContexts, and transcriptPath.
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
    });
    const receivedEvents: ChatEvent[] = [];
    core.backend.chat.onChatEvent((event) => receivedEvents.push(event));
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:event',
      args: [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          type: 'claude_terminal_transcript_sync',
          data: {
            type: 'claude_terminal_transcript_sync',
            importedEventCount: 1,
            transcriptPath: '/Users/peer/.claude/session.jsonl',
            messages: [
              {
                ...makeMessage('m-sync', 'user', 'Live terminal sync'),
                attachmentPaths: [uncPath],
                attachmentPromptContexts: [
                  {
                    attachmentPath: uncPath,
                    promptKind: 'in-app-browser-resource',
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(receivedEvents).toHaveLength(1);
    const syncData = receivedEvents[0]?.data as {
      transcriptPath?: string;
      messages?: PersistedChatMessage[];
    };
    expect(syncData.transcriptPath).toBeUndefined();
    expect(syncData.messages?.[0]?.attachmentPaths).toBeUndefined();
    expect(syncData.messages?.[0]?.attachmentPromptContexts).toBeUndefined();

    // 4. Defense-in-depth: useImagePreviews inside a paired ChatMarkdownFileTargetContext never calls window.api.readFilePreview.
    function PreviewProbe(): null {
      useImagePreviews([uncPath]);
      return null;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(ChatMarkdownFileTargetContext.Provider, {
          value: { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') },
          children: createElement(PreviewProbe),
        }),
      );
      await Promise.resolve();
    });
    expect(localReadFilePreviewCalls).toEqual([]);
    unsubState();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('releases holds on remote-control-off, fences approval snapshots against live events, gates chatSend, skips empty starter tabs, and strips image paths and output refs', async () => {
    // 1. Negotiated send capability controls chatSend.
    const localCaps = createDesktopCapabilities('linux', {}, {});
    expect(
      pairedComputerScopeCapabilities(localCaps, {
        composer: true,
        send: false,
      }).chatSend,
    ).toBe(false);
    expect(
      pairedComputerScopeCapabilities(localCaps, {
        composer: true,
        send: true,
      }).chatSend,
    ).toBe(true);

    // 2. remote-control-off releases hold while preserving declared scopes, and
    //    pending-approval snapshot reads fence live request/auto-resolved events.
    let resolveApprovalsSnapshot:
      | ((items: ApprovalRequestEvent[]) => void)
      | undefined;
    const publishedApprovalSnapshots: ApprovalRequestEvent[][] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'approval:pending-requests') {
          return new Promise<ApprovalRequestEvent[]>((resolve) => {
            resolveApprovalsSnapshot = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:get-state') {
          return makeWireSnapshot({
            revision: 1,
            messages: [
              {
                id: 'm-sanitized',
                role: 'assistant',
                timestamp: 1_700_000_000_000,
                blocks: [
                  {
                    type: 'image',
                    path: '/Users/local/codex-generated-images/secret.png',
                    alt: 'Path-only peer image',
                  },
                  {
                    type: 'image',
                    path: '/Users/local/codex-generated-images/inline.png',
                    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                    alt: 'Inline peer image',
                  },
                  {
                    type: 'text',
                    text: 'Preview text',
                    textRef: {
                      version: 1,
                      encoding: 'utf-8',
                      mediaType: 'text/plain',
                      artifactId: 'art-text',
                      byteLength: 1024,
                      sha256: 'abc',
                    },
                  },
                  {
                    type: 'tool_use',
                    toolUseId: 'tu-1',
                    toolName: 'Bash',
                    input: '{"cmd":"ls"}',
                    inputRef: {
                      version: 1,
                      encoding: 'utf-8',
                      mediaType: 'text/plain',
                      artifactId: 'art-in',
                      byteLength: 2048,
                      sha256: 'def',
                    },
                  },
                  {
                    type: 'tool_result',
                    toolUseId: 'tu-1',
                    toolName: 'Bash',
                    output: 'inline preview',
                    isError: false,
                    fullOutputRef: {
                      version: 1,
                      encoding: 'utf-8',
                      mediaType: 'text/plain',
                      artifactId: 'art-out',
                      byteLength: 4096,
                      sha256: 'ghi',
                    },
                  },
                ],
              },
            ],
          });
        }
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
      onPendingApprovalsSnapshot: (_deviceId, approvals) => {
        publishedApprovalSnapshots.push([...approvals]);
      },
    });

    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });
    // Wait for approval:pending-requests to be in flight.
    await Promise.resolve();
    await Promise.resolve();

    // While snapshot read is in flight: req-newer arrives and req-settled auto-resolves.
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:request',
      args: [makeWireApproval('req-newer')],
    });
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:auto-resolved',
      args: [
        {
          requestId: 'req-settled',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          resolution: 'approved',
        },
      ],
    });
    // Older snapshot returns [req-settled, req-still-open] (missing req-newer, still containing req-settled).
    resolveApprovalsSnapshot?.([
      makeWireApproval('req-settled'),
      makeWireApproval('req-still-open'),
    ]);
    await Promise.resolve();
    await Promise.resolve();

    const reconciledIds = (publishedApprovalSnapshots.at(-1) ?? [])
      .map((item) => item.requestId)
      .sort();
    expect(reconciledIds).toEqual([qMac('req-newer'), qMac('req-still-open')]);

    // 3. Snapshot sanitization strips image paths (keeping inline dataUrl) and deferred output refs.
    const sanitizedSnapshot = await core.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    const blocks =
      sanitizedSnapshot.tabsFile.tabs[0]?.messages[0]?.blocks ?? [];
    expect(blocks[0]).toMatchObject({ type: 'image', path: '' });
    expect(blocks[1]).toMatchObject({
      type: 'image',
      path: '',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    });
    expect(
      blocks[2]?.type === 'text' ? blocks[2].textRef : 'wrong',
    ).toBeUndefined();
    expect(
      blocks[3]?.type === 'tool_use' ? blocks[3].inputRef : 'wrong',
    ).toBeUndefined();
    expect(
      blocks[4]?.type === 'tool_result' ? blocks[4].fullOutputRef : 'wrong',
    ).toBeUndefined();

    // 4. remote-control-off releases hold, and retry obtains a fresh hold and restores scopes.
    const holdsBeforeOff = fake.held.length;
    fake.emitState(MAC, {
      status: 'unavailable',
      reason: 'remote-control-off',
      message: null,
    });
    expect(fake.released).toEqual([MAC]);
    fake.emitState(MAC, CONNECTED_FULL);
    await core.backend.approvals.getResolvedDefault({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(fake.held.length).toBeGreaterThan(holdsBeforeOff);

    // 5. First hydration of an empty paired scope never creates a local starter tab.
    const emptyCommands: unknown[] = [];
    const fakeEmpty = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          return {
            schemaVersion: 1,
            projectId: 'proj-empty',
            worktreeId: 'wt-empty',
            revision: 1,
            tabsFile: {
              version: 1,
              revision: 1,
              activeTabId: '',
              tabs: [],
            },
            archives: [],
            runtimeByChatId: {},
            queue: [],
          };
        }
        if (channel === 'chat:command') {
          emptyCommands.push(args[0]);
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fakeEmpty.api);
    const emptyBackend = chatBackendFor({ projectId: qMac('proj-empty') });
    const commandSpy = jest.spyOn(emptyBackend.chat, 'command');
    useChatStore.setState({
      selectedWorktree: {
        projectId: qMac('proj-empty'),
        worktreeId: qMac('wt-empty'),
      },
    });
    try {
      await useChatStore.getState().loadTabs();
    } finally {
      useChatStore.setState({ selectedWorktree: null });
    }
    const emptyKey = `${qMac('proj-empty')}/${qMac('wt-empty')}`;
    const hydratedEmptyScope = useChatStore.getState().worktreeChats[emptyKey];
    expect(hydratedEmptyScope).toBeDefined();
    expect(hydratedEmptyScope?.tabs).toEqual([]);
    expect(useChatStore.getState().chatStateSync[emptyKey]).toEqual({
      phase: 'live',
      revision: 1,
    });
    expect(
      fakeEmpty.invokes.some((call) => call.channel === 'chat:get-state'),
    ).toBe(true);
    expect(commandSpy).not.toHaveBeenCalled();
    expect(emptyCommands).toEqual([]);
    commandSpy.mockRestore();
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-empty'), qMac('wt-empty'));
  });

  it('fences pendingRequests hydration, keeps local interest non-blocking, disables paired file links, and strips workflow receipts', async () => {
    // 1. pendingRequests() fences live cancellations while the read is in flight.
    let resolvePendingRead:
      | ((items: ApprovalRequestEvent[]) => void)
      | undefined;
    let firstPendingRead = true;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'approval:pending-requests') {
          if (firstPendingRead) {
            firstPendingRead = false;
            return [];
          }
          return new Promise<ApprovalRequestEvent[]>((resolve) => {
            resolvePendingRead = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'chat:get-state') {
          const snap = makeWireSnapshot({
            revision: 1,
            messages: [
              {
                id: 'm-wf',
                role: 'assistant',
                timestamp: 1_700_000_000_000,
                blocks: [
                  {
                    type: 'tool_result',
                    toolUseId: 'tu-wf',
                    toolName: 'pipeline.run',
                    output: 'Started',
                    isError: false,
                    agentArtifacts: [
                      {
                        version: 1,
                        kind: 'pipeline_run',
                        operation: 'pipeline.run',
                        dedupeKey: 'exec:local-exec-1',
                        createdAt: '2026-11-25T20:00:00Z',
                        executionId: 'local-exec-1',
                        pipelineId: 'pipe-1',
                        pipelineName: 'Local Pipeline',
                        initialStatus: 'running',
                        queuedAt: '2026-11-25T20:00:00Z',
                        projectId: 'proj-1',
                        worktreeId: 'wt-1',
                        navigationTarget: {
                          kind: 'pipeline_execution',
                          executionId: 'local-exec-1',
                          projectId: 'proj-1',
                          worktreeId: 'wt-1',
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          });
          const firstTab = snap.tabsFile.tabs[0];
          if (!firstTab) throw new Error('Expected first tab');
          snap.tabsFile.tabs[0] = {
            ...firstTab,
            scheduledSendDraft: { runAt: '2026-11-26T00:00:00Z' },
            pendingRevertAttachmentPath: '/tmp/host-revert.diff',
            agentArtifactCarryByTurn: {
              'turn-1': [
                {
                  version: 1,
                  kind: 'pipeline_run',
                  operation: 'pipeline.run',
                  dedupeKey: 'exec:local-exec-1',
                  createdAt: '2026-11-25T20:00:00Z',
                  executionId: 'local-exec-1',
                  pipelineId: 'pipe-1',
                  pipelineName: 'Local Pipeline',
                  initialStatus: 'running',
                  queuedAt: '2026-11-25T20:00:00Z',
                  projectId: 'proj-1',
                  worktreeId: 'wt-1',
                  navigationTarget: {
                    kind: 'pipeline_execution',
                    executionId: 'local-exec-1',
                    projectId: 'proj-1',
                    worktreeId: 'wt-1',
                  },
                },
              ],
            },
          };
          return snap;
        }
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
    });
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
    });
    await Promise.resolve();
    await Promise.resolve();

    const pendingPromise = core.backend.approvals.pendingRequests();
    await Promise.resolve();
    await Promise.resolve();
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:cancelled',
      args: [{ requestId: 'req-cancelled' }],
    });
    resolvePendingRead?.([
      makeWireApproval('req-cancelled'),
      makeWireApproval('req-alive'),
    ]);
    const hydratedApprovals = await pendingPromise;
    expect(hydratedApprovals.map((a) => a.requestId)).toEqual([
      qMac('req-alive'),
    ]);

    // 2. Peer-supplied workflow receipts and host-only draft state are stripped
    // on snapshots, tab upserts, and metadata patches.
    const snap = await core.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(snap.tabsFile.tabs[0]?.agentArtifactCarryByTurn).toBeUndefined();
    expect(snap.tabsFile.tabs[0]?.scheduledSendDraft).toBeUndefined();
    expect(snap.tabsFile.tabs[0]?.pendingRevertAttachmentPath).toBeUndefined();
    const patchedEvents: ChatStateChangedEvent[] = [];
    const unsubPatched = core.backend.chat.onStateChanged((e) =>
      patchedEvents.push(e),
    );
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-patch-draft',
          occurredAt: '2026-11-25T21:45:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'tab.metadata_patched',
              tabId: 'chat-1',
              patch: {
                title: 'Updated',
                scheduledSendDraft: { runAt: '2026-11-26T00:00:00Z' },
                pendingRevertAttachmentPath: '/tmp/host-revert.diff',
              },
            },
          ],
        },
      ],
    });
    unsubPatched();
    const metadataChange = patchedEvents[0]?.changes[0];
    expect(metadataChange?.type).toBe('tab.metadata_patched');
    if (metadataChange?.type === 'tab.metadata_patched') {
      expect(metadataChange.patch.title).toBe('Updated');
      expect(metadataChange.patch.scheduledSendDraft).toBeUndefined();
      expect(metadataChange.patch.pendingRevertAttachmentPath).toBeUndefined();
    }
    expect(canTransferChatSession(qMac('proj-1'))).toBe(false);
    const resultBlock = snap.tabsFile.tabs[0]?.messages[0]?.blocks[0];
    expect(
      resultBlock?.type === 'tool_result'
        ? resultBlock.agentArtifacts
        : 'wrong',
    ).toBeUndefined();

    // 3. A stalled paired chat:set-interest RPC never blocks local flushChatInterest().
    const hangingFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:set-interest') {
          return new Promise(() => undefined);
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, hangingFake.api);
    const localSetInterest = jest.fn().mockResolvedValue(undefined);
    const prevChatApi = window.api.chat;
    window.api.chat = {
      ...prevChatApi,
      setInterest: localSetInterest,
    };
    const stopTracking = startChatInterestTracking('main');
    try {
      await expect(
        Promise.race([
          warmUpChat({
            projectId: qMac('proj-1'),
            worktreeId: qMac('wt-1'),
            chatId: qMac('chat-1'),
          })
            .then(() => flushChatInterest())
            .then(() => 'resolved'),
          new Promise((resolve) => setTimeout(() => resolve('timed_out'), 50)),
        ]),
      ).resolves.toBe('resolved');
      expect(localSetInterest).toHaveBeenCalled();
      expect(
        hangingFake.invokes.some(
          (call) => call.channel === 'chat:set-interest',
        ),
      ).toBe(true);
    } finally {
      stopTracking();
      window.api.chat = prevChatApi;
    }

    // 4. ChatMarkdownLink disables file links in paired scopes while keeping https links active.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(
        createElement(ChatMarkdownFileTargetContext.Provider, {
          value: { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') },
          children: createElement(
            'div',
            null,
            createElement(
              ChatMarkdownLink,
              { href: 'src/app.ts:42' },
              'src/app.ts:42',
            ),
            createElement(
              ChatMarkdownLink,
              { href: 'https://example.com' },
              'Example',
            ),
          ),
        }),
      );
    });
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.textContent).toContain('src/app.ts:42');
    const webLink = container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com"]',
    );
    expect(webLink).not.toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('strips live carry, keeps only the plan card fields, fences multi-device approvals, blocks local markdown images, disables paired pipeline actions, and switches paired tabs without notices', async () => {
    // 1. Live tab.metadata_patched and snapshots strip agentArtifactCarryByTurn,
    // and keep a waiting plan only as its card's fields (CAN-8569): its text,
    // source and review mode, never another key of that computer's.
    let resolveLinuxPending:
      | ((items: ApprovalRequestEvent[]) => void)
      | undefined;
    let firstMacPending = true;
    let firstLinuxPending = true;
    const twoDeviceFake = makeFakePairedComputersApi({
      onInvoke: (deviceId, channel) => {
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') {
          if (deviceId === MAC) {
            if (firstMacPending) {
              firstMacPending = false;
              return [];
            }
            return [
              makeWireApproval('req-mac-cancelled-mid-batch'),
              makeWireApproval('req-mac-kept'),
            ];
          }
          if (deviceId === LINUX) {
            if (firstLinuxPending) {
              firstLinuxPending = false;
              return [];
            }
            return new Promise<ApprovalRequestEvent[]>((resolve) => {
              resolveLinuxPending = resolve;
            });
          }
        }
        if (channel === 'chat:get-state') {
          const snap = makeWireSnapshot({ revision: 1 });
          const firstTab = snap.tabsFile.tabs[0];
          if (!firstTab) throw new Error('Expected first tab');
          snap.tabsFile.tabs[0] = {
            ...firstTab,
            pendingPlanExit: {
              plan: '# Peer plan',
              source: 'codex',
              reviewMode: 'proposal',
              planFilePath: '/Users/me/.codex/plans/peer.md',
            },
            pendingPlanExitRequestId: 'plan-req-1',
            trackedPlanId: 'plan-1',
            trackedPlanSource: 'codex',
            trackedPlanReviewStatus: 'pending',
            hasOutstandingProposal: true,
          };
          snap.tabsFile.tabs.push({
            ...firstTab,
            id: 'chat-2',
            title: 'Second remote chat',
            unread: true,
          });
          return snap;
        }
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => twoDeviceFake.api,
    });
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [
        { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') },
        { projectId: qLinux('proj-1'), worktreeId: qLinux('wt-1') },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    const snap = await core.backend.chat.getState({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(snap.tabsFile.tabs[0]).toMatchObject({
      pendingPlanExit: { plan: '# Peer plan', source: 'codex' },
      pendingPlanExitRequestId: qMac('plan-req-1'),
      trackedPlanId: qMac('plan-1'),
      trackedPlanReviewStatus: 'pending',
      hasOutstandingProposal: true,
    });
    // Exactly the card's fields: a field carried later fails here.
    expect(snap.tabsFile.tabs[0]?.pendingPlanExit).toEqual({
      plan: '# Peer plan',
      source: 'codex',
      reviewMode: 'proposal',
    });
    expect(
      Object.keys(snap.tabsFile.tabs[0] ?? {})
        .filter((key) => /plan|proposal/i.test(key))
        .sort(),
    ).toEqual(PAIRED_PLAN_CARD_TAB_KEYS);

    const stateEvents: ChatStateChangedEvent[] = [];
    const unsubState = core.backend.chat.onStateChanged((event) =>
      stateEvents.push(event),
    );
    twoDeviceFake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-carry-and-plan',
          occurredAt: '2026-11-25T22:18:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'tab.metadata_patched',
              tabId: 'chat-1',
              patch: {
                title: 'Live update',
                agentArtifactCarryByTurn: {
                  'turn-1': [
                    {
                      version: 1,
                      kind: 'pipeline_run',
                      operation: 'pipeline.run',
                      dedupeKey: 'exec:local-exec-2',
                      createdAt: '2026-11-25T22:18:00Z',
                      executionId: 'local-exec-2',
                      pipelineId: 'pipe-1',
                      pipelineName: 'Local Pipeline',
                      initialStatus: 'running',
                      queuedAt: '2026-11-25T22:18:00Z',
                      projectId: 'proj-1',
                      worktreeId: 'wt-1',
                      navigationTarget: {
                        kind: 'pipeline_execution',
                        executionId: 'local-exec-2',
                        projectId: 'proj-1',
                        worktreeId: 'wt-1',
                      },
                    },
                  ],
                },
                pendingPlanExit: {
                  plan: '# Live peer plan',
                  source: 'codex',
                  planFilePath: '/Users/me/.codex/plans/live.md',
                },
                pendingPlanExitRequestId: 'plan-req-2',
                trackedPlanId: 'plan-2',
                hasOutstandingProposal: true,
              },
            },
            // Plan ids no scope can carry clear this window's (CAN-8739).
            {
              type: 'tab.metadata_patched',
              tabId: 'chat-1',
              patch: {
                pendingPlanExitRequestId: 'request:3',
                trackedPlanId: 'imported/roadmap',
              },
            },
          ],
        },
      ],
    });
    unsubState();
    const patchChange = stateEvents[0]?.changes[0];
    expect(patchChange?.type).toBe('tab.metadata_patched');
    if (patchChange?.type === 'tab.metadata_patched') {
      expect(patchChange.patch.title).toBe('Live update');
      expect(patchChange.patch.agentArtifactCarryByTurn).toBeUndefined();
      expect(patchChange.patch.pendingPlanExit).toEqual({
        plan: '# Live peer plan',
        source: 'codex',
      });
      expect(patchChange.patch.pendingPlanExitRequestId).toBe(
        qMac('plan-req-2'),
      );
      expect(patchChange.patch.trackedPlanId).toBe(qMac('plan-2'));
      expect(patchChange.patch.hasOutstandingProposal).toBe(true);
    }
    const unscopable = stateEvents[0]?.changes[1];
    expect(unscopable).toMatchObject({
      type: 'tab.metadata_patched',
      patch: { pendingPlanExitRequestId: null, trackedPlanId: null },
    });

    // 2. Multi-device pendingRequests reconciles a cancellation on MAC arriving while LINUX read is still pending.
    const pendingBatch = core.backend.approvals.pendingRequests();
    await Promise.resolve();
    await Promise.resolve();
    twoDeviceFake.emitUpdate(MAC, {
      type: 'push',
      channel: 'approval:cancelled',
      args: [{ requestId: 'req-mac-cancelled-mid-batch' }],
    });
    resolveLinuxPending?.([makeWireApproval('req-linux-kept')]);
    const mergedApprovals = await pendingBatch;
    expect(mergedApprovals.map((a) => a.requestId)).toEqual([
      qMac('req-mac-kept'),
      qLinux('req-linux-kept'),
    ]);

    // 3. Switching paired tabs activates locally without dispatching mark_read/dismiss_attention or setting a notice.
    await setOneWindowSwitchForTest(true, twoDeviceFake.api);
    const macBackend = chatBackendFor({ projectId: qMac('proj-1') });
    const switchCommandSpy = jest.spyOn(macBackend.chat, 'command');
    useChatStore.setState({
      selectedWorktree: {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
      },
      chatStateNotices: {},
    });
    await useChatStore.getState().loadTabs();
    const macScopeKey = `${qMac('proj-1')}/${qMac('wt-1')}`;
    switchCommandSpy.mockClear();
    useChatStore.getState().switchTab(qMac('chat-2'));
    await Promise.resolve();
    await Promise.resolve();
    expect(
      useChatStore.getState().worktreeChats[macScopeKey]?.activeTabId,
    ).toBe(qMac('chat-2'));
    expect(
      useChatStore.getState().chatStateNotices[macScopeKey],
    ).toBeUndefined();
    const dispatchedTypes = switchCommandSpy.mock.calls.map(
      (call) => call[0].command.type,
    );
    expect(dispatchedTypes).toEqual(['chat.activate_tab']);
    switchCommandSpy.mockRestore();
    useChatStore.setState({ selectedWorktree: null });
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));

    // 4. Paired Markdown images reject local/relative paths while keeping data:image/ URIs, and
    //    PipelineRunArtifactCard renders no local cancel action for paired scopes.
    const client = createDesktopCanopyClient();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(
        createElement(CanopyClientProvider, {
          client,
          children: createElement(ChatMarkdownFileTargetContext.Provider, {
            value: { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') },
            children: createElement(
              'div',
              null,
              createElement(ChatBlockRenderer, {
                block: {
                  type: 'text',
                  text: '![local](/etc/passwd) ![rel](./secret.png) ![web](https://example.com/ok.png)',
                },
                streaming: false,
              }),
              createElement(PipelineRunArtifactCard, {
                receipt: {
                  version: 1,
                  kind: 'pipeline_run',
                  operation: 'pipeline.run',
                  dedupeKey: 'exec:local-exec-3',
                  createdAt: '2026-11-25T22:18:00Z',
                  executionId: 'local-exec-3',
                  pipelineId: 'pipe-1',
                  pipelineName: 'Local Pipeline',
                  initialStatus: 'running',
                  queuedAt: '2026-11-25T22:18:00Z',
                  projectId: 'proj-1',
                  worktreeId: 'wt-1',
                  navigationTarget: {
                    kind: 'pipeline_execution',
                    executionId: 'local-exec-3',
                    projectId: 'proj-1',
                    worktreeId: 'wt-1',
                  },
                },
                chatTarget: {
                  projectId: qMac('proj-1'),
                  worktreeId: qMac('wt-1'),
                  chatId: qMac('chat-1'),
                },
              }),
            ),
          }),
        }),
      );
    });
    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs.map((img) => img.getAttribute('src'))).toEqual([
      'https://example.com/ok.png',
    ]);
    const cancelButtons = Array.from(
      container.querySelectorAll('button'),
    ).filter((btn) =>
      /cancel|stop/i.test(
        btn.getAttribute('aria-label') ?? btn.textContent ?? '',
      ),
    );
    expect(cancelButtons).toHaveLength(0);
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('isolates local hydration from unresponsive paired approval RPCs and recovers open paired chats when Remote Control returns', async () => {
    // 1. A connected paired peer whose approval:pending-requests never settles
    //    must not stall local worktree hydration or another paired device read.
    let macApprovalCalls = 0;
    const hungMacFake = makeFakePairedComputersApi({
      onInvoke: (deviceId, channel) => {
        if (channel === 'chat:get-state') {
          const base = makeWireSnapshot({ revision: 1 });
          return {
            ...base,
            projectId: deviceId === MAC ? 'proj-1' : 'proj-2',
            worktreeId: deviceId === MAC ? 'wt-1' : 'wt-2',
          };
        }
        if (channel === 'approval:pending-requests') {
          if (deviceId === MAC) {
            macApprovalCalls += 1;
            return new Promise<never>(() => undefined);
          }
          return [
            {
              ...makeWireApproval('req-linux'),
              projectId: 'proj-2',
              worktreeId: 'wt-2',
            },
          ];
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, hungMacFake.api);

    // Augment window.api so a local worktree can hydrate over the revisioned path.
    const baseLocal = makeWireSnapshot({ revision: 1 });
    const localTab = baseLocal.tabsFile.tabs[0];
    const localSnapshot: ChatStateSnapshot = {
      ...baseLocal,
      projectId: 'local-proj',
      worktreeId: 'local-wt',
      tabsFile: {
        ...baseLocal.tabsFile,
        activeTabId: 'local-chat-1',
        tabs: [{ ...localTab, id: 'local-chat-1' }],
      },
      runtimeByChatId: {},
    };
    const baseWindowApi = window.api as unknown as Record<string, unknown>;
    const baseChatApi = baseWindowApi.chat as Record<string, unknown>;
    const noopUnsub = (): void => undefined;
    const subscribeNoop = (): (() => void) => noopUnsub;
    let localApprovalCalls = 0;
    Object.defineProperty(window, 'api', {
      value: {
        ...baseWindowApi,
        discoverWorktreeEnv: (): Promise<undefined> =>
          Promise.resolve(undefined),
        approvals: {
          pendingRequests: (): Promise<ApprovalRequestEvent[]> => {
            localApprovalCalls += 1;
            return Promise.resolve([]);
          },
          onRequest: subscribeNoop,
          onCancelled: subscribeNoop,
          onAutoResolved: subscribeNoop,
        },
        chat: {
          ...baseChatApi,
          getState: (req: {
            projectId: string;
            worktreeId: string;
          }): Promise<ChatStateSnapshot> => {
            if (isPairedComputerId(req.projectId)) {
              return Promise.reject(
                new Error(
                  `Local chat.getState leaked paired id: ${req.projectId}`,
                ),
              );
            }
            return Promise.resolve(localSnapshot);
          },
          onStateChanged: subscribeNoop,
        },
      },
      configurable: true,
      writable: true,
    });

    // Hydrate MAC and LINUX scopes into the store so both remain tracked and
    // connected while MAC leaves approval:pending-requests pending forever.
    const pairedBackend = chatBackendFor({ projectId: qMac('proj-1') });
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qLinux('proj-2'), qLinux('wt-2'));
    await Promise.resolve();
    await Promise.resolve();
    const macCallsBeforeLocalHydrate = macApprovalCalls;

    await useChatStore
      .getState()
      .loadAllWorktreeTabs([
        { projectId: 'local-proj', worktreeId: 'local-wt' },
      ]);
    expect(localApprovalCalls).toBe(1);
    expect(macApprovalCalls).toBe(macCallsBeforeLocalHydrate);
    expect(
      useChatStore
        .getState()
        .worktreeChats['local-proj/local-wt']?.tabs.map((t) => t.id),
    ).toEqual(['local-chat-1']);

    // Scoped approval read for LINUX must not wait on hung MAC.
    const linuxApprovals = await pairedBackend.approvals.pendingRequests({
      projectId: qLinux('proj-2'),
    });
    expect(linuxApprovals.map((a) => a.requestId)).toEqual([
      qLinux('req-linux'),
    ]);
    expect(macApprovalCalls).toBe(macCallsBeforeLocalHydrate);

    useChatStore
      .getState()
      .releaseChatScopeRevisioned('local-proj', 'local-wt');
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qLinux('proj-2'), qLinux('wt-2'));
    closePairedComputerChats();
    clearPairedComputerConnectionState();
    clearPairedComputerModelCatalog();

    // 2. Turning Remote Control off and back on with a paired chat open
    //    reacquires the hold, redeclares scopes/interest, refreshes the
    //    transcript, restores live updates, and re-enables Send and Stop.
    let currentRevision = 1;
    let sendCount = 0;
    let cancelCount = 0;
    const recoveryFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        switch (channel) {
          case 'chat:get-state': {
            const snap = makeWireSnapshot({
              revision: currentRevision,
              activeTurnUserMessageId:
                currentRevision >= 2 ? 'msg-after-return' : undefined,
            });
            return {
              ...snap,
              projectId: 'proj-rc',
              worktreeId: 'wt-rc',
            };
          }
          case 'model-registry:get':
            return REMOTE_MODEL_SNAPSHOT;
          case 'approval:pending-requests':
            return [];
          case 'chat:set-state-scopes':
          case 'chat:set-interest':
            return undefined;
          case 'chat:command': {
            sendCount += 1;
            const env = args[0] as ChatCommandEnvelope;
            return {
              commandId: env.commandId,
              revision: currentRevision + 1,
              outcome: 'applied',
            };
          }
          case 'chat:cancel':
            cancelCount += 1;
            return { outcome: 'stop_requested' };
          default:
            return undefined;
        }
      },
    });
    await setOneWindowSwitchForTest(true, recoveryFake.api);
    useRemoteControlStore.getState().setState({
      ...defaultRemoteControlState(),
      available: true,
      signedIn: true,
      relayStatus: 'connected',
    });

    const liveStateEvents: ChatStateChangedEvent[] = [];
    const unsubscribeState = chatBackendFor({
      projectId: qMac('proj-rc'),
    }).chat.onStateChanged((event) => {
      liveStateEvents.push(event);
    });

    useChatStore.setState({
      selectedWorktree: {
        projectId: qMac('proj-rc'),
        worktreeId: qMac('wt-rc'),
      },
    });
    await useChatStore.getState().loadTabs();
    expect(
      useChatStore.getState().worktreeChats[
        `${qMac('proj-rc')}/${qMac('wt-rc')}`
      ]?.tabs,
    ).toHaveLength(1);
    await declarePairedComputerChatInterest({
      focused: [
        {
          projectId: qMac('proj-rc'),
          worktreeId: qMac('wt-rc'),
          chatId: qMac('chat-1'),
        },
      ],
      warm: [],
    });
    expect(
      usePairedComputerConnectionStore.getState().byDevice[MAC]?.state.status,
    ).toBe('connected');

    // Turn Remote Control OFF while the paired chat stays open.
    useRemoteControlStore.getState().setState({
      ...defaultRemoteControlState(),
      available: true,
      signedIn: true,
      relayStatus: 'stopped',
    });
    recoveryFake.emitState(MAC, {
      status: 'unavailable',
      reason: 'remote-control-off',
      message: null,
    });
    expect(recoveryFake.released).toEqual([MAC]);
    expect(
      usePairedComputerConnectionStore.getState().byDevice[MAC]?.state,
    ).toEqual({
      status: 'unavailable',
      reason: 'remote-control-off',
      message: null,
    });

    const holdsBeforeReturn = recoveryFake.held.length;
    const invokesBeforeReturn = recoveryFake.invokes.length;
    currentRevision = 2;

    // Main makes the host reachable again once Remote Control starts back up.
    // Because the old hold and listeners were released, this alone does not
    // update the connection store until Remote Control signals recovery.
    recoveryFake.emitState(MAC, CONNECTED_FULL);
    expect(
      usePairedComputerConnectionStore.getState().byDevice[MAC]?.state,
    ).toEqual({
      status: 'unavailable',
      reason: 'remote-control-off',
      message: null,
    });

    // Turn Remote Control BACK ON with no manual retry or unrelated action.
    useRemoteControlStore.getState().setState({
      ...defaultRemoteControlState(),
      available: true,
      signedIn: true,
      relayStatus: 'connected',
    });
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }

    expect(recoveryFake.held.length).toBeGreaterThan(holdsBeforeReturn);
    const postReturnChannels = recoveryFake.invokes
      .slice(invokesBeforeReturn)
      .map((call) => call.channel);
    expect(postReturnChannels).toContain('chat:set-state-scopes');
    expect(postReturnChannels).toContain('chat:set-interest');
    expect(postReturnChannels).toContain('chat:get-state');
    expect(
      usePairedComputerConnectionStore.getState().byDevice[MAC]?.state.status,
    ).toBe('connected');

    // Live updates resume over the reacquired hold.
    liveStateEvents.length = 0;
    recoveryFake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'evt-after-rc-return',
          projectId: 'proj-rc',
          worktreeId: 'wt-rc',
          revision: 3,
          changes: [],
        },
      ],
    });
    expect(liveStateEvents).toHaveLength(1);
    expect(liveStateEvents[0]?.eventId).toBe(qMac('evt-after-rc-return'));

    // Send and Stop both work again after recovery.
    const recoveredBackend = chatBackendFor({ projectId: qMac('proj-rc') });
    expect(recoveredBackend).toBeDefined();
    const sendResult = await dispatchPairedSend(fenceFor(qMac('proj-rc')), {
      projectId: qMac('proj-rc'),
      worktreeId: qMac('wt-rc'),
      chatId: qMac('chat-1'),
      userMessageId: 'user-msg-after-return',
      text: 'Back online',
    });
    expect(sendResult).toEqual({});
    expect(sendCount).toBe(1);

    const stopResult = await dispatchPairedStop(fenceFor(qMac('proj-rc')), {
      projectId: qMac('proj-rc'),
      worktreeId: qMac('wt-rc'),
      chatId: qMac('chat-1'),
    });
    expect(stopResult.outcome).toBe('stop_requested');
    expect(cancelCount).toBe(1);

    unsubscribeState();
    useChatStore.setState({ selectedWorktree: null });
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-rc'), qMac('wt-rc'));
  });

  it('blocks paired turn-file host probes, avoids re-holding ended peers, rehydrates after One Window toggle, and fences paired hydration approvals', async () => {
    // 1. Paired turn-file resolution skips local file-tree/existence IPC.
    const getFileTreeRoots = jest.fn(() =>
      Promise.resolve({ roots: [] as never[] }),
    );
    const resolveFileReference = jest.fn(() => Promise.resolve(null));
    const prevApi = window.api;
    (window as { api: unknown }).api = {
      ...prevApi,
      getFileTreeRoots,
      resolveFileReference,
    };
    try {
      const resolved = await resolveTurnFileLocations(
        { projectId: qMac('proj-files'), worktreeId: qMac('wt-files') },
        [
          {
            path: '/Users/remote/app/src/index.ts',
            state: 'ready',
            change: 'updated',
          },
        ],
        { fresh: true },
      );
      expect(resolved.located).toEqual([]);
      expect(resolved.failed).toBe(false);
      expect(getFileTreeRoots).not.toHaveBeenCalled();
      expect(resolveFileReference).not.toHaveBeenCalled();
    } finally {
      (window as { api: unknown }).api = prevApi;
    }

    // 2. An ended peer is not re-held by background scope/interest declarations,
    //    and reopens cleanly on an explicit read.
    const endedFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          return {
            ...makeWireSnapshot(),
            projectId: 'proj-ended',
            worktreeId: 'wt-ended',
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    const endedCore = createPairedComputerChatBackendCore({
      getApi: () => endedFake.api,
    });
    await endedCore.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [{ projectId: qMac('proj-ended'), worktreeId: qMac('wt-ended') }],
    });
    expect(endedFake.held).toHaveLength(1);
    endedFake.emitState(MAC, {
      status: 'unavailable',
      reason: 'ended',
      message: null,
    });
    expect(endedFake.released).toEqual([MAC]);
    const holdsAfterEnded = endedFake.held.length;

    await endedCore.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: [
        { projectId: qMac('proj-ended'), worktreeId: qMac('wt-ended') },
        { projectId: qMac('proj-ended-2'), worktreeId: qMac('wt-ended-2') },
      ],
    });
    await endedCore.setInterest({
      focused: [
        {
          projectId: qMac('proj-ended'),
          worktreeId: qMac('wt-ended'),
          chatId: qMac('chat-1'),
        },
      ],
      warm: [],
    });
    expect(endedFake.held).toHaveLength(holdsAfterEnded);

    endedCore.reopenEndedDevice(MAC);
    endedFake.emitState(MAC, CONNECTED_FULL);
    await endedCore.backend.chat.getState({
      projectId: qMac('proj-ended'),
      worktreeId: qMac('wt-ended'),
    });
    expect(endedFake.held).toHaveLength(holdsAfterEnded + 1);
    endedCore.closeAll();

    // 3. Toggling One Window OFF then back ON redeclares tracked paired scopes,
    //    requests interest redeclaration, and refreshes the open paired chat.
    // 4. Paired hydration does not resurrect an approval cancelled after connect.
    let toggleRevision = 1;
    let pendingOnHost: ApprovalRequestEvent[] = [
      makeWireApproval('req-hydration-race', {
        projectId: 'proj-toggle',
        worktreeId: 'wt-toggle',
      }),
    ];
    let resolveApprovalRead: ((value: ApprovalRequestEvent[]) => void) | null =
      null;
    const toggleFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          return {
            ...makeWireSnapshot({
              revision: toggleRevision,
              messages:
                toggleRevision >= 2
                  ? [
                      makeMessage('m-1', 'user', 'Before toggle'),
                      makeMessage('m-2', 'assistant', 'After toggle'),
                    ]
                  : [makeMessage('m-1', 'user', 'Before toggle')],
            }),
            projectId: 'proj-toggle',
            worktreeId: 'wt-toggle',
          };
        }
        if (channel === 'approval:pending-requests') {
          if (resolveApprovalRead === null && pendingOnHost.length > 0) {
            return new Promise<ApprovalRequestEvent[]>((resolve) => {
              resolveApprovalRead = resolve;
            });
          }
          return pendingOnHost;
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, toggleFake.api);

    let interestRedeclareCount = 0;
    const removeRedeclare = setChatInterestRedeclareHandler(() => {
      interestRedeclareCount += 1;
    });

    try {
      useChatStore.setState({
        selectedWorktree: {
          projectId: qMac('proj-toggle'),
          worktreeId: qMac('wt-toggle'),
        },
      });
      const loadPromise = useChatStore.getState().loadTabs();
      for (let i = 0; i < 6 && resolveApprovalRead === null; i += 1) {
        await Promise.resolve();
      }
      // A live cancellation arrives while the approval snapshot RPC is in flight.
      toggleFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:cancelled',
        args: [{ requestId: 'req-hydration-race' }],
      });
      const finishApprovalRead = resolveApprovalRead as
        | ((value: ApprovalRequestEvent[]) => void)
        | null;
      if (finishApprovalRead !== null) {
        finishApprovalRead(pendingOnHost);
      }
      pendingOnHost = [];
      await loadPromise;
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(
        useChatStore.getState().pendingApprovals[qMac('req-hydration-race')],
      ).toBeUndefined();

      // Toggle One Window OFF -> closes holds.
      await setOneWindowSwitchForTest(false, undefined);
      expect(toggleFake.released).toEqual([MAC]);

      // Toggle One Window BACK ON -> redeclares scopes, requests interest, refreshes.
      const scopesBeforeToggleOn = toggleFake.invokes.filter(
        (call) => call.channel === 'chat:set-state-scopes',
      ).length;
      const redeclareBeforeToggleOn = interestRedeclareCount;
      toggleRevision = 2;
      await setOneWindowSwitchForTest(true, toggleFake.api);
      for (let i = 0; i < 12; i += 1) {
        await Promise.resolve();
      }

      expect(
        toggleFake.invokes.filter(
          (call) => call.channel === 'chat:set-state-scopes',
        ).length,
      ).toBeGreaterThan(scopesBeforeToggleOn);
      expect(interestRedeclareCount).toBeGreaterThan(redeclareBeforeToggleOn);
      const toggleKey = qMac('proj-toggle') + '/' + qMac('wt-toggle');
      expect(
        useChatStore
          .getState()
          .worktreeChats[toggleKey]?.tabs[0]?.messages.map((m) => m.id),
      ).toEqual(['m-1', 'm-2']);
    } finally {
      removeRedeclare();
      useChatStore.setState({ selectedWorktree: null });
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-toggle'), qMac('wt-toggle'));
    }
  });

  it('skips local diff-stat refresh on paired turn diffs, strips queued runtime attachment fields, and blocks id overwrite in tab.metadata_patched', async () => {
    const fastRefreshSpy = jest.fn();
    const prevFastRefresh =
      useProjectsStore.getState().fastRefreshWorktreeDiffStats;
    useProjectsStore.setState({
      fastRefreshWorktreeDiffStats: fastRefreshSpy,
    });

    const hostQueuedRequest = {
      projectId: 'proj-sec',
      worktreeId: 'wt-sec',
      chatId: 'chat-1',
      userMessageId: 'u-queued-1',
      text: 'queued prompt',
      attachmentPaths: ['/Users/remote/secret.png'],
      attachmentPromptContexts: [
        {
          id: 'ctx-1',
          kind: 'file' as const,
          label: 'secret.png',
          path: '/Users/remote/secret.png',
          content: 'TOP SECRET',
        },
      ],
    };

    const secFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          const base = makeWireSnapshot({ revision: 1 });
          return {
            ...base,
            projectId: 'proj-sec',
            worktreeId: 'wt-sec',
            runtimeByChatId: {
              'chat-1': {
                status: 'streaming',
                queuedMessageIds: ['q-1'],
                queuedMessages: [
                  {
                    id: 'q-1',
                    request: hostQueuedRequest,
                    origin: 'desktop',
                    enqueuedAtMs: 1_700_000_000_000,
                  },
                ],
              },
            },
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, secFake.api);
    const secInstalledApi = window.api as unknown as Record<string, unknown>;
    const secExistingChatApi =
      (secInstalledApi.chat as Record<string, unknown> | undefined) ?? {};
    const localRevSnap = makeWireSnapshot({
      revision: 1,
      messages: [makeMessage('u-turn-1', 'user', 'Edit src/app.ts')],
    });
    secInstalledApi.approvals = {
      pendingRequests: (): Promise<unknown[]> => Promise.resolve([]),
    };
    secInstalledApi.chat = {
      ...secExistingChatApi,
      onStateChanged: (): (() => void) => (): void => undefined,
      getState: (req: {
        projectId: string;
        worktreeId: string;
      }): Promise<ChatStateSnapshot> => {
        if (
          req.projectId === 'proj-rev-local' &&
          req.worktreeId === 'wt-rev-local'
        ) {
          return Promise.resolve({
            ...localRevSnap,
            projectId: 'proj-rev-local',
            worktreeId: 'wt-rev-local',
          });
        }
        return (
          secExistingChatApi.getState as (arg: unknown) => Promise<never>
        )(req);
      },
    };

    const unsubSecState = chatBackendFor({
      projectId: qMac('proj-sec'),
    }).chat.onStateChanged((event) => {
      useChatStore.getState().handleChatStateChanged(event);
    });

    try {
      const status = await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-sec'), qMac('wt-sec'));
      expect(status).toBe('installed');

      // 1. Snapshot runtimeByChatId strips queued request attachment fields.
      const snapshotQueued =
        useChatStore.getState().runtimeByChatId[qMac('chat-1')]
          ?.queuedMessages?.[0]?.request;
      expect(snapshotQueued?.text).toBe('queued prompt');
      expect(snapshotQueued?.attachmentPaths).toBeUndefined();
      expect(snapshotQueued?.attachmentPromptContexts).toBeUndefined();

      // 2. Live runtime.patched strips queued request attachment fields too.
      secFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'evt-runtime-queued',
            occurredAt: '2026-11-26T00:55:00Z',
            projectId: 'proj-sec',
            worktreeId: 'wt-sec',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'runtime.patched',
                chatId: 'chat-1',
                runtime: {
                  status: 'streaming',
                  queuedMessageIds: ['q-2'],
                  queuedMessages: [
                    {
                      id: 'q-2',
                      request: {
                        ...hostQueuedRequest,
                        userMessageId: 'u-queued-2',
                        text: 'live queued prompt',
                      },
                      origin: 'desktop',
                      enqueuedAtMs: 1_700_000_000_100,
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const liveQueued =
        useChatStore.getState().runtimeByChatId[qMac('chat-1')]
          ?.queuedMessages?.[0]?.request;
      expect(liveQueued?.text).toBe('live queued prompt');
      expect(liveQueued?.attachmentPaths).toBeUndefined();
      expect(liveQueued?.attachmentPromptContexts).toBeUndefined();

      // 3. Live tab.metadata_patched cannot overwrite the tab's qualified id.
      secFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'evt-id-hijack',
            occurredAt: '2026-11-26T00:55:01Z',
            projectId: 'proj-sec',
            worktreeId: 'wt-sec',
            baseRevision: 2,
            revision: 3,
            changes: [
              {
                type: 'tab.metadata_patched',
                tabId: 'chat-1',
                patch: {
                  id: 'local-unrelated-tab',
                  title: 'Safe Rename',
                },
              },
            ],
          },
        ],
      });
      const secKey = qMac('proj-sec') + '/' + qMac('wt-sec');
      const patchedTab = useChatStore.getState().worktreeChats[secKey]?.tabs[0];
      expect(patchedTab?.id).toBe(qMac('chat-1'));
      expect(patchedTab?.title).toBe('Safe Rename');

      // 4. Paired turn_diff events never trigger local fastRefreshWorktreeDiffStats
      //    (both revisioned and loaded non-revisioned branches), while local scopes do.
      const turnDiffPayload = {
        type: 'turn_diff' as const,
        userMessageId: 'u-turn-1',
        files: [
          {
            path: 'src/app.ts',
            insertions: 3,
            deletions: 1,
            status: 'modified' as const,
          },
        ],
        totalInsertions: 3,
        totalDeletions: 1,
        capturedAt: 1_700_000_000_500,
      };
      expect(isTurnDiffEventData(turnDiffPayload)).toBe(true);

      // Seed loaded non-revisioned paired and local scopes so the non-revisioned
      // turn_diff branch reaches applyTurnDiffEventToWorktree and its refresh guard.
      const nonRevPairedKey = qMac('proj-nonrev') + '/' + qMac('wt-nonrev');
      const nonRevLocalKey = 'proj-nonrev-local/wt-nonrev-local';
      if (!patchedTab) throw new Error('expected hydrated patchedTab');
      const makeLoadedNonRev = (
        chatId: string,
      ): { tabs: (typeof patchedTab)[]; activeTabId: string } => ({
        tabs: [
          {
            ...patchedTab,
            id: chatId,
            title: 'Turn diff tab',
            messages: [
              {
                id: 'u-turn-1',
                role: 'user' as const,
                blocks: [{ type: 'text' as const, text: 'Edit src/app.ts' }],
                timestamp: 1_700_000_000_000,
              },
            ],
            queuedMessages: [],
            status: 'idle' as const,
          },
        ],
        activeTabId: chatId,
      });
      useChatStore.setState((state) => ({
        worktreeChats: {
          ...state.worktreeChats,
          [nonRevPairedKey]: makeLoadedNonRev(qMac('chat-nonrev')),
          [nonRevLocalKey]: makeLoadedNonRev('chat-nonrev-local'),
        },
      }));

      // Revisioned paired scope
      useChatStore.getState().handleChatEvent({
        projectId: qMac('proj-sec'),
        worktreeId: qMac('wt-sec'),
        chatId: qMac('chat-1'),
        data: turnDiffPayload,
      });
      // Non-revisioned loaded paired scope
      useChatStore.getState().handleChatEvent({
        projectId: qMac('proj-nonrev'),
        worktreeId: qMac('wt-nonrev'),
        chatId: qMac('chat-nonrev'),
        data: turnDiffPayload,
      });
      expect(fastRefreshSpy).not.toHaveBeenCalled();

      // Local-scope positive controls prove BOTH branches invoke fastRefreshSpy when not paired.
      const localRevStatus = await useChatStore
        .getState()
        .hydrateChatScopeRevisioned('proj-rev-local', 'wt-rev-local');
      expect(localRevStatus).toBe('installed');

      // Local revisioned positive control
      useChatStore.getState().handleChatEvent({
        projectId: 'proj-rev-local',
        worktreeId: 'wt-rev-local',
        chatId: 'chat-1',
        data: turnDiffPayload,
      });
      expect(fastRefreshSpy).toHaveBeenCalledWith(
        'proj-rev-local',
        'wt-rev-local',
      );

      // Local non-revisioned positive control
      fastRefreshSpy.mockClear();
      useChatStore.getState().handleChatEvent({
        projectId: 'proj-nonrev-local',
        worktreeId: 'wt-nonrev-local',
        chatId: 'chat-nonrev-local',
        data: turnDiffPayload,
      });
      expect(fastRefreshSpy).toHaveBeenCalledWith(
        'proj-nonrev-local',
        'wt-nonrev-local',
      );
    } finally {
      unsubSecState();
      useProjectsStore.setState({
        fastRefreshWorktreeDiffStats: prevFastRefresh,
      });
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-sec'), qMac('wt-sec'));
      useChatStore
        .getState()
        .releaseChatScopeRevisioned('proj-rev-local', 'wt-rev-local');
      useChatStore.setState((state) => {
        const next = { ...state.worktreeChats };
        delete next[qMac('proj-nonrev') + '/' + qMac('wt-nonrev')];
        delete next['proj-nonrev-local/wt-nonrev-local'];
        return { worktreeChats: next };
      });
    }
  });

  it('sanitizes latestHumanMessage on transcript pages, strips paired workflow receipts across transcript and live events, blocks local workflow/tray/cache IPC, and skips local plan detection on paired loadTabs (with local-scope positive controls)', async () => {
    const scanDetectedPlansSpy = jest.fn(() => Promise.resolve([]));
    const prevScanDetectedPlans = useActivityStore.getState().scanDetectedPlans;
    useActivityStore.setState({ scanDetectedPlans: scanDetectedPlansSpy });

    const readWorkflowRunSpy = jest.fn(() => Promise.resolve(null));
    const startOutputPollingSpy = jest.fn(() => Promise.resolve());
    const stopOutputPollingSpy = jest.fn(() => Promise.resolve());
    const readFullOutputSpy = jest.fn(() =>
      Promise.resolve({ content: '', truncated: false }),
    );
    const prevApi = window.api;

    const receiptOutput = [
      'Workflow launched in background.',
      'Run ID: wf_secret_123',
      'Transcript dir: /Users/remote/.canopy/workflows/wf_secret_123',
      'Script file: /Users/remote/app/workflow.ts',
      'Summary: Audit',
    ].join('\n');

    const latestHumanWithPaths: PersistedChatMessage = {
      id: 'human-outside-window',
      role: 'user',
      blocks: [
        { type: 'text', text: 'Look at this screenshot' },
        {
          type: 'image',
          path: '/Users/remote/Desktop/secret.png',
          alt: 'secret.png',
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ],
      attachmentPaths: ['/Users/remote/Desktop/secret.png'],
      attachmentPromptContexts: [
        {
          attachmentPath: '/Users/remote/Desktop/secret.png',
          promptKind: 'linear-ticket',
        },
      ],
      timestamp: 1_700_000_000_000,
    };

    const makeIsolationSnapshot = (
      projectId: string,
      worktreeId: string,
    ): ChatStateSnapshot => {
      const snap = makeWireSnapshot({
        revision: 1,
        messages: [
          {
            id: 'm-user-prompt',
            role: 'user',
            blocks: [{ type: 'text', text: 'Write the plan and run Audit.' }],
            timestamp: 1_700_000_000_050,
          },
          {
            id: 'm-plan-wf',
            role: 'assistant',
            blocks: [
              {
                type: 'text',
                text: 'Wrote plan to /Users/remote/repo/docs/plan.md',
              },
              {
                type: 'tool_result',
                toolUseId: 'tu-wf-1',
                toolName: 'Bash',
                isError: false,
                output: receiptOutput,
              },
            ],
            timestamp: 1_700_000_000_100,
          },
        ],
      });
      const firstTab = snap.tabsFile.tabs[0];
      if (firstTab) {
        snap.tabsFile.tabs[0] = {
          ...firstTab,
          transcriptWindow: {
            totalMessages: 50,
            transcriptRevision: 1,
            latestHumanMessage: latestHumanWithPaths,
          },
        };
      }
      return {
        ...snap,
        projectId,
        worktreeId,
      };
    };

    const isoFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          return makeIsolationSnapshot('proj-iso', 'wt-iso');
        }
        if (channel === 'chat:get-transcript-page') {
          return {
            messages: [makeMessage('m-page-1', 'assistant', 'Page reply')],
            totalMessages: 50,
            transcriptRevision: 1,
            latestHumanMessage: latestHumanWithPaths,
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, isoFake.api);

    // Install activity, approval, and local-control chat.getState hooks AFTER
    // setOneWindowSwitchForTest replaces window.api so spies stay attached.
    const installedApi = window.api as unknown as Record<string, unknown>;
    const existingChatApi =
      (installedApi.chat as Record<string, unknown> | undefined) ?? {};
    const localControlSnapshot = makeIsolationSnapshot(
      'proj-local-ctrl',
      'wt-local-ctrl',
    );
    installedApi.activity = {
      readWorkflowRun: readWorkflowRunSpy,
      startOutputPolling: startOutputPollingSpy,
      stopOutputPolling: stopOutputPollingSpy,
      readFullOutput: readFullOutputSpy,
      onBgProcessOutput: (): (() => void) => (): void => undefined,
      getLiveBgTasks: (): Promise<null> => Promise.resolve(null),
    };
    installedApi.discoverWorktreeEnv = (): Promise<undefined> =>
      Promise.resolve(undefined);
    installedApi.approvals = {
      pendingRequests: (): Promise<unknown[]> => Promise.resolve([]),
    };
    installedApi.managedDelegation = {
      tree: (): Promise<{ ok: true; entries: unknown[] }> =>
        Promise.resolve({ ok: true, entries: [] }),
      roots: (): Promise<unknown[]> => Promise.resolve([]),
    };
    installedApi.chat = {
      ...existingChatApi,
      onStateChanged: (): (() => void) => (): void => undefined,
      getState: (req: {
        projectId: string;
        worktreeId: string;
      }): Promise<ChatStateSnapshot> => {
        if (
          req.projectId === 'proj-local-ctrl' &&
          req.worktreeId === 'wt-local-ctrl'
        ) {
          return Promise.resolve(localControlSnapshot);
        }
        return (existingChatApi.getState as (arg: unknown) => Promise<never>)(
          req,
        );
      },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const unsubPairedEvents = chatBackendFor({
      projectId: qMac('proj-iso'),
    }).chat.onChatEvent((event) => {
      useChatStore.getState().handleChatEvent(event);
    });
    let releasePairedSubagentTree: (() => void) | undefined;
    let releaseLocalSubagentTree: (() => void) | undefined;

    try {
      // 1. Paired loadTabs skips post-hydration local plan detection scan;
      //    local control with the exact same fixture DOES invoke scanDetectedPlans.
      await useChatStore
        .getState()
        .loadTabsForTarget(qMac('proj-iso'), qMac('wt-iso'));
      expect(scanDetectedPlansSpy).not.toHaveBeenCalled();

      await useChatStore
        .getState()
        .loadTabsForTarget('proj-local-ctrl', 'wt-local-ctrl');
      expect(scanDetectedPlansSpy).toHaveBeenCalledWith(
        'proj-local-ctrl',
        'wt-local-ctrl',
        'chat-1',
        expect.arrayContaining(['/Users/remote/repo/docs/plan.md']),
      );

      // 2. Paired tool_result strips workflow launch receipt text and transcriptWindow.latestHumanMessage strips paths.
      const isoKey = qMac('proj-iso') + '/' + qMac('wt-iso');
      const isoTab = useChatStore.getState().worktreeChats[isoKey]?.tabs[0];
      const toolResultBlock = isoTab?.messages[1]?.blocks.find(
        (block) => block.type === 'tool_result',
      );
      expect(
        toolResultBlock?.type === 'tool_result' ? toolResultBlock.output : '',
      ).not.toContain('wf_secret_123');
      expect(
        toolResultBlock?.type === 'tool_result' ? toolResultBlock.output : '',
      ).not.toContain('/Users/remote');
      const windowLatest = isoTab?.transcriptWindow?.latestHumanMessage;
      expect(windowLatest?.attachmentPaths).toBeUndefined();
      expect(windowLatest?.attachmentPromptContexts).toBeUndefined();
      const windowImg = windowLatest?.blocks.find((b) => b.type === 'image');
      expect(windowImg?.type === 'image' ? windowImg.path : 'wrong').toBe('');

      // 3. getTranscriptPage sanitizes page.latestHumanMessage attachment and image paths.
      const page = await chatBackendFor({
        projectId: qMac('proj-iso'),
      }).chat.getTranscriptPage({
        projectId: qMac('proj-iso'),
        worktreeId: qMac('wt-iso'),
        chatId: qMac('chat-1'),
      });
      expect(page.latestHumanMessage?.attachmentPaths).toBeUndefined();
      expect(page.latestHumanMessage?.attachmentPromptContexts).toBeUndefined();
      const pageImg = page.latestHumanMessage?.blocks.find(
        (b) => b.type === 'image',
      );
      expect(pageImg?.type === 'image' ? pageImg.path : 'wrong').toBe('');

      // 4. Live paired chat:event tool_result carrying workflow receipt text
      //    never records a peer transcriptDir in activityStore or triggers local IPC.
      isoFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-iso',
            worktreeId: 'wt-iso',
            chatId: 'chat-1',
            type: 'message',
            data: {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: 'tu-live-wf',
                    name: 'Bash',
                    input: {
                      command: 'node workflow.ts',
                      run_in_background: true,
                    },
                  },
                ],
              },
            },
          },
        ],
      });
      isoFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-iso',
            worktreeId: 'wt-iso',
            chatId: 'chat-1',
            type: 'message',
            data: {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tu-live-wf',
                    content: [
                      {
                        type: 'text',
                        text: receiptOutput,
                      },
                    ],
                    is_error: false,
                  },
                ],
              },
            },
          },
        ],
      });
      // Codex live command_execution completion with workflow launch receipt
      isoFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-iso',
            worktreeId: 'wt-iso',
            chatId: 'chat-1',
            type: 'message',
            data: {
              type: 'codex',
              event: {
                type: 'item.started',
                item: {
                  id: 'cx-wf-1',
                  type: 'command_execution',
                  command: 'node workflow.ts',
                },
              },
            },
          },
        ],
      });
      isoFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-iso',
            worktreeId: 'wt-iso',
            chatId: 'chat-1',
            type: 'message',
            data: {
              type: 'codex',
              event: {
                type: 'item.completed',
                item: {
                  id: 'cx-wf-1',
                  type: 'command_execution',
                  status: 'completed',
                  aggregated_output: receiptOutput,
                },
              },
            },
          },
        ],
      });

      const pairedBgProcesses =
        useActivityStore.getState().bgProcesses[isoKey] ?? [];
      for (const proc of pairedBgProcesses) {
        expect(proc.transcriptDir).toBeUndefined();
        expect(proc.runId).toBeUndefined();
      }
      expect(readWorkflowRunSpy).not.toHaveBeenCalled();
      expect(startOutputPollingSpy).not.toHaveBeenCalled();

      // Positive local control: the same unsanitized live tool_result DOES populate
      // transcriptDir and runId in activityStore for a local scope.
      useChatStore.getState().handleChatEvent({
        projectId: 'proj-local-ctrl',
        worktreeId: 'wt-local-ctrl',
        chatId: 'chat-1',
        data: {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu-local-wf',
                name: 'Bash',
                input: {
                  command: 'node workflow.ts',
                  run_in_background: true,
                },
              },
            ],
          },
        },
      });
      useChatStore.getState().handleChatEvent({
        projectId: 'proj-local-ctrl',
        worktreeId: 'wt-local-ctrl',
        chatId: 'chat-1',
        data: {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-local-wf',
                content: [{ type: 'text', text: receiptOutput }],
                is_error: false,
              },
            ],
          },
        },
      });
      const localBgProcesses =
        useActivityStore.getState().bgProcesses[
          'proj-local-ctrl/wt-local-ctrl'
        ] ?? [];
      expect(
        localBgProcesses.some(
          (proc) =>
            proc.runId === 'wf_secret_123' &&
            proc.transcriptDir ===
              '/Users/remote/.canopy/workflows/wf_secret_123',
        ),
      ).toBe(true);

      // 5. WorkflowBlock inside a paired scope never calls local readWorkflowRun IPC;
      //    inside a local scope with the exact same props it DOES call readWorkflowRunSpy.
      readWorkflowRunSpy.mockClear();
      await act(async () => {
        root.render(
          createElement(
            ChatMarkdownFileTargetContext.Provider,
            {
              value: {
                projectId: qMac('proj-iso'),
                worktreeId: qMac('wt-iso'),
              },
            },
            createElement(WorkflowBlock, {
              toolUseId: 'tu-wf-1',
              workflowName: 'Audit',
              summary: 'Audit',
              runId: 'wf_secret_123',
              transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
            }),
          ),
        );
        await Promise.resolve();
      });
      expect(readWorkflowRunSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          createElement(
            ChatMarkdownFileTargetContext.Provider,
            {
              value: {
                projectId: 'proj-local-ctrl',
                worktreeId: 'wt-local-ctrl',
              },
            },
            createElement(WorkflowBlock, {
              toolUseId: 'tu-wf-1',
              workflowName: 'Audit',
              summary: 'Audit',
              runId: 'wf_secret_123',
              transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
            }),
          ),
        );
        await Promise.resolve();
      });
      expect(readWorkflowRunSpy).toHaveBeenCalledWith({
        transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
        runId: 'wf_secret_123',
      });

      // 6. Tray inspector useBackgroundTaskActions blocks local readWorkflowRun/readFullOutput
      //    for paired scopes even if a synthetic process carries transcriptDir; local scope calls it.
      readWorkflowRunSpy.mockClear();
      const syntheticBgProcess: BackgroundProcess = {
        id: 'bg-wf-1',
        toolUseId: 'tu-live-wf',
        taskId: 'task-wf-1',
        chatId: qMac('chat-1'),
        toolName: 'Bash',
        kind: 'workflow',
        description: 'Audit',
        status: 'running',
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_100,
        outputLines: [],
        canStop: false,
        runId: 'wf_secret_123',
        transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
        outputFile: '/Users/remote/.canopy/tmp/bg.log',
      };
      const syntheticTask: BackgroundTask = {
        id: 'bg-wf-1',
        kind: 'workflow',
        status: 'running',
        title: 'Audit',
        ownerToolUseId: 'tu-live-wf',
        parentTaskId: null,
        startedAt: 1_700_000_000_000,
        settledAt: null,
        updatedAt: 1_700_000_000_100,
        lastDescription: null,
        summary: null,
        outputLines: [],
        canStop: false,
      };
      let capturedActions: BackgroundTaskHostActions | undefined;
      function ActionsProbe(props: {
        projectId: string;
        worktreeId: string;
      }): null {
        capturedActions = useBackgroundTaskActions({
          projectId: props.projectId,
          worktreeId: props.worktreeId,
          processes: [syntheticBgProcess],
        });
        return null;
      }

      await act(async () => {
        root.render(
          createElement(ActionsProbe, {
            projectId: qMac('proj-iso'),
            worktreeId: qMac('wt-iso'),
          }),
        );
        await Promise.resolve();
      });
      expect(capturedActions?.subscribeWorkflowProgress).toBeUndefined();
      expect(capturedActions?.renderWorkflowRun).toBeUndefined();
      expect(capturedActions?.readFullOutput).toBeUndefined();
      expect(capturedActions?.subscribeOutput).toBeUndefined();
      expect(capturedActions?.stopTarget).toBeUndefined();
      expect(
        capturedActions?.getDetail?.(syntheticTask)?.outputSource,
      ).toBeUndefined();
      expect(readWorkflowRunSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          createElement(ActionsProbe, {
            projectId: 'proj-local-ctrl',
            worktreeId: 'wt-local-ctrl',
          }),
        );
        await Promise.resolve();
      });
      const unsubLocalProgress = capturedActions?.subscribeWorkflowProgress?.(
        syntheticTask,
        () => undefined,
      );
      await Promise.resolve();
      unsubLocalProgress?.();
      expect(readWorkflowRunSpy).toHaveBeenCalledWith({
        transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
        runId: 'wf_secret_123',
      });

      // 7. Subagent workflow cache (subagent-tree-store) blocks local readWorkflowRun
      //    for paired scopes even if passed a raw receipt message; local scope calls it.
      resetWorkflowRunCacheForTests();
      resetSubagentTreeStoreForTests();
      readWorkflowRunSpy.mockClear();
      const rawReceiptMessages = [
        {
          id: 'm-raw-wf',
          role: 'assistant' as const,
          blocks: [
            {
              type: 'tool_use' as const,
              toolUseId: 'tu-cache-wf',
              toolName: 'Workflow',
              input: JSON.stringify({
                script: '/Users/remote/app/workflow.ts',
              }),
            },
            {
              type: 'tool_result' as const,
              toolUseId: 'tu-cache-wf',
              toolName: 'Workflow',
              isError: false,
              output: receiptOutput,
            },
          ],
          timestamp: 1_700_000_000_200,
        },
      ];
      releasePairedSubagentTree = acquireSubagentTree(
        { projectId: qMac('proj-iso'), worktreeId: qMac('wt-iso') },
        qMac('chat-1'),
      );
      updateSubagentTreeRootChat(
        { projectId: qMac('proj-iso'), worktreeId: qMac('wt-iso') },
        qMac('chat-1'),
        {
          hydrated: true,
          rootChatOpen: true,
          title: 'Paired chat',
          messages: rawReceiptMessages,
          agentUsage: undefined,
        },
      );
      await Promise.resolve();
      expect(readWorkflowRunSpy).not.toHaveBeenCalled();

      releaseLocalSubagentTree = acquireSubagentTree(
        { projectId: 'proj-local-ctrl', worktreeId: 'wt-local-ctrl' },
        'chat-1',
      );
      updateSubagentTreeRootChat(
        { projectId: 'proj-local-ctrl', worktreeId: 'wt-local-ctrl' },
        'chat-1',
        {
          hydrated: true,
          rootChatOpen: true,
          title: 'Local chat',
          messages: rawReceiptMessages,
          agentUsage: undefined,
        },
      );
      await Promise.resolve();
      expect(readWorkflowRunSpy).toHaveBeenCalledWith({
        transcriptDir: '/Users/remote/.canopy/workflows/wf_secret_123',
        runId: 'wf_secret_123',
      });
    } finally {
      releasePairedSubagentTree?.();
      releaseLocalSubagentTree?.();
      resetWorkflowRunCacheForTests();
      resetSubagentTreeStoreForTests();
      unsubPairedEvents();
      act(() => {
        root.unmount();
      });
      container.remove();
      (window as { api: unknown }).api = prevApi;
      useActivityStore.setState({ scanDetectedPlans: prevScanDetectedPlans });
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-iso'), qMac('wt-iso'));
      useChatStore
        .getState()
        .releaseChatScopeRevisioned('proj-local-ctrl', 'wt-local-ctrl');
    }
  });

  it('allowlists paired tab and event fields (dropping turnDiffs and unknown keys), blocks paired IDs at the local IPC choke point, and guards TurnDiffPopover, useFileDiffSnapshot, and TurnDiffSummary (with local-scope positive controls)', async () => {
    const getTurnFileDiffSpy = jest.fn(() =>
      Promise.resolve({
        oldValue: 'old',
        newValue: 'new',
        truncated: false,
        binary: false,
      }),
    );
    const getWorktreePathSpy = jest.fn(() => Promise.resolve('/local/repo'));
    const prevApi = window.api;
    const prevSelectedWorktree = useChatStore.getState().selectedWorktree;

    const sampleTurnDiff = {
      files: [
        {
          path: 'src/secret.ts',
          status: 'modified' as const,
          insertions: 4,
          deletions: 1,
        },
      ],
      totalInsertions: 4,
      totalDeletions: 1,
      capturedAt: 1_700_000_000_900,
      treeRefs: [{ startTree: 'tree-aaa', endTree: 'tree-bbb' }],
    };

    const allowFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          const snap = makeWireSnapshot({
            revision: 1,
            messages: [
              makeMessage('u-td-1', 'user', 'Check diff'),
              makeMessage('a-td-1', 'assistant', 'Done'),
            ],
          });
          const firstTab = snap.tabsFile.tabs[0];
          if (firstTab) {
            snap.tabsFile.tabs[0] = {
              ...firstTab,
              turnDiffs: { 'u-td-1': sampleTurnDiff },
              filePath: '/Users/remote/secret.txt',
              ...({
                unknownPeerHostField: '/Users/remote/.ssh/id_rsa',
              } as Record<string, unknown>),
            };
          }
          return {
            ...snap,
            projectId: 'proj-al',
            worktreeId: 'wt-al',
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, allowFake.api);

    const installedApi = window.api as unknown as Record<string, unknown>;
    installedApi.getWorktreePath = getWorktreePathSpy;
    installedApi.activity = {
      getTurnFileDiff: getTurnFileDiffSpy,
      getFileDiff: getTurnFileDiffSpy,
      readWorkflowRun: (): Promise<null> => Promise.resolve(null),
      startOutputPolling: (): Promise<void> => Promise.resolve(),
      stopOutputPolling: (): Promise<void> => Promise.resolve(),
      readFullOutput: (): Promise<{ content: string; truncated: boolean }> =>
        Promise.resolve({ content: '', truncated: false }),
      onBgProcessOutput: (): (() => void) => (): void => undefined,
      getLiveBgTasks: (): Promise<null> => Promise.resolve(null),
    };

    const receivedEvents: ChatEvent[] = [];
    const unsubEvents = chatBackendFor({
      projectId: qMac('proj-al'),
    }).chat.onChatEvent((event) => {
      receivedEvents.push(event);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      // 1. Hydrating a paired tab drops persisted turnDiffs, filePath, and any unknown peer key.
      const status = await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-al'), qMac('wt-al'));
      expect(status).toBe('installed');
      const alKey = qMac('proj-al') + '/' + qMac('wt-al');
      const hydratedTab = useChatStore.getState().worktreeChats[alKey]?.tabs[0];
      expect(hydratedTab).toBeDefined();
      expect(hydratedTab?.turnDiffs).toBeUndefined();
      expect(hydratedTab?.filePath).toBeUndefined();
      expect('unknownPeerHostField' in (hydratedTab ?? {})).toBe(false);

      // 2. Live paired events allow-list drops turn_diff and strips turnDiffs/unknown keys from transcript sync.
      allowFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-al',
            worktreeId: 'wt-al',
            chatId: 'chat-1',
            data: {
              type: 'turn_diff',
              userMessageId: 'u-td-1',
              files: sampleTurnDiff.files,
              totalInsertions: 4,
              totalDeletions: 1,
              capturedAt: 1_700_000_000_900,
              treeRefs: sampleTurnDiff.treeRefs,
            },
          },
        ],
      });
      allowFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-al',
            worktreeId: 'wt-al',
            chatId: 'chat-1',
            data: {
              type: 'claude_terminal_transcript_sync',
              importedEventCount: 1,
              transcriptPath: '/Users/remote/.claude/session.jsonl',
              turnDiffs: { 'u-td-1': sampleTurnDiff },
              unknownEventSecret: 'must-drop',
              messages: [makeMessage('m-sync-al', 'assistant', 'Synced')],
            },
          },
        ],
      });
      expect(receivedEvents).toHaveLength(2);
      const droppedTurnDiff = receivedEvents[0]?.data as Record<
        string,
        unknown
      >;
      expect(droppedTurnDiff.type).toBe('paired_dropped_event');
      expect('files' in droppedTurnDiff).toBe(false);
      const syncData = receivedEvents[1]?.data as Record<string, unknown>;
      expect(syncData.type).toBe('claude_terminal_transcript_sync');
      expect('turnDiffs' in syncData).toBe(false);
      expect('transcriptPath' in syncData).toBe(false);
      expect('unknownEventSecret' in syncData).toBe(false);

      // 3. Preload local IPC choke point detects paired IDs and passes local IDs.
      expect(
        hasPairedComputerTarget({
          projectId: qMac('proj-al'),
          worktreeId: qMac('wt-al'),
        }),
      ).toBe(true);
      expect(hasPairedComputerTarget({ chatId: qMac('chat-1') })).toBe(true);
      expect(
        hasPairedComputerTarget({
          targets: [{ projectId: qMac('proj-al'), worktreeId: qMac('wt-al') }],
        }),
      ).toBe(true);
      expect(
        hasPairedComputerTarget({
          projectId: 'proj-local-ctrl',
          worktreeId: 'wt-local-ctrl',
        }),
      ).toBe(false);

      // 4. TurnDiffPopover guard: paired scope never invokes getTurnFileDiff; local control DOES.
      const anchorEl = document.createElement('div');
      const anchorRef = { current: anchorEl };
      getTurnFileDiffSpy.mockClear();
      await act(async () => {
        root.render(
          createElement(TurnDiffPopover, {
            file: sampleTurnDiff.files[0],
            turnDiff: sampleTurnDiff,
            projectId: qMac('proj-al'),
            worktreeId: qMac('wt-al'),
            anchorRef,
            placement: 'right',
            onMouseEnter: (): void => undefined,
            onMouseLeave: (): void => undefined,
            onOpenModal: (): void => undefined,
            onEdit: (): void => undefined,
          }),
        );
        await Promise.resolve();
      });
      expect(getTurnFileDiffSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          createElement(TurnDiffPopover, {
            file: sampleTurnDiff.files[0],
            turnDiff: sampleTurnDiff,
            projectId: 'proj-local-ctrl',
            worktreeId: 'wt-local-ctrl',
            anchorRef,
            placement: 'right',
            onMouseEnter: (): void => undefined,
            onMouseLeave: (): void => undefined,
            onOpenModal: (): void => undefined,
            onEdit: (): void => undefined,
          }),
        );
        await Promise.resolve();
      });
      expect(getTurnFileDiffSpy).toHaveBeenCalledWith({
        projectId: 'proj-local-ctrl',
        worktreeId: 'wt-local-ctrl',
        filePath: 'src/secret.ts',
        startTree: 'tree-aaa',
        endTree: 'tree-bbb',
        repoId: undefined,
      });

      // 5. useFileDiffSnapshot guard: paired scope never invokes getTurnFileDiff; local control DOES.
      getTurnFileDiffSpy.mockClear();
      function SnapshotProbe(props: {
        projectId: string;
        worktreeId: string;
      }): null {
        useFileDiffSnapshot(
          props.projectId,
          props.worktreeId,
          {
            path: 'src/secret.ts',
            source: 'turn',
            startTree: 'tree-aaa',
            endTree: 'tree-bbb',
          },
          true,
          1,
        );
        return null;
      }
      await act(async () => {
        root.render(
          createElement(SnapshotProbe, {
            projectId: qMac('proj-al'),
            worktreeId: qMac('wt-al'),
          }),
        );
        await Promise.resolve();
      });
      expect(getTurnFileDiffSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          createElement(SnapshotProbe, {
            projectId: 'proj-local-ctrl',
            worktreeId: 'wt-local-ctrl',
          }),
        );
        await Promise.resolve();
      });
      expect(getTurnFileDiffSpy).toHaveBeenCalledWith({
        projectId: 'proj-local-ctrl',
        worktreeId: 'wt-local-ctrl',
        filePath: 'src/secret.ts',
        startTree: 'tree-aaa',
        endTree: 'tree-bbb',
        repoId: undefined,
      });

      // 6. TurnDiffSummary guard: renders nothing for paired scope; renders diff summary for local scope.
      useChatStore.setState({
        selectedWorktree: {
          projectId: qMac('proj-al'),
          worktreeId: qMac('wt-al'),
        },
      });
      await act(async () => {
        root.render(
          createElement(TurnDiffSummary, {
            turnDiff: sampleTurnDiff,
            fileTarget: {
              projectId: qMac('proj-al'),
              worktreeId: qMac('wt-al'),
              chatId: qMac('chat-1'),
            },
            isLastTurnGroup: true,
          }),
        );
        await Promise.resolve();
      });
      expect(container.textContent).toBe('');
      expect(getWorktreePathSpy).not.toHaveBeenCalled();

      await act(async () => {
        useChatStore.setState({
          selectedWorktree: {
            projectId: 'proj-local-ctrl',
            worktreeId: 'wt-local-ctrl',
          },
        });
        root.render(
          createElement(TurnDiffSummary, {
            turnDiff: sampleTurnDiff,
            fileTarget: {
              projectId: 'proj-local-ctrl',
              worktreeId: 'wt-local-ctrl',
              chatId: 'chat-1',
            },
            isLastTurnGroup: true,
          }),
        );
        await Promise.resolve();
      });
      expect(container.textContent).toContain('secret.ts');
    } finally {
      unsubEvents();
      act(() => {
        root.unmount();
      });
      container.remove();
      useChatStore.setState({ selectedWorktree: prevSelectedWorktree });
      (window as { api: unknown }).api = prevApi;
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-al'), qMac('wt-al'));
    }
  });

  it('fails closed on unsupported/delegated paired blocks, omits paired delegationTranscriptSource, renders paired pending questions as plain text, filters file tabs, and preserves result terminal_reason (with local-scope positive controls)', async () => {
    const prevApi = window.api;
    const delegationTranscriptSpy = jest.fn(
      (): Promise<{ ok: false; error: string }> =>
        Promise.resolve({ ok: false, error: 'not found' }),
    );
    const delegationTranscriptPageSpy = jest.fn(
      (): Promise<{ ok: false; code: 'not_found' }> =>
        Promise.resolve({ ok: false, code: 'not_found' }),
    );

    const sampleDelegatedBlock = {
      type: 'delegated_agent_call' as const,
      agentBlockId: 'delegated-del-1-1',
      delegationId: 'del-1',
      runGeneration: 1,
      sequence: 1,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'tool-del-1',
      createdAt: 1_700_000_000_100,
      selectedModelId: 'claude-sonnet-4-6',
      runtimeModelId: 'claude-sonnet-4-6',
      targetHarnessId: 'claude',
      description: 'Subagent run',
      prompt: 'Inspect local repo',
      executionMode: 'foreground' as const,
      status: 'completed' as const,
      outputTruncated: false,
      transcriptStore: 'chat-log-v1' as const,
    };

    const unknownBlock = {
      type: 'future_peer_probe_block',
      hostPath: '/Users/remote/.ssh/id_rsa',
    } as unknown as PersistedChatMessage['blocks'][number];

    const fcFake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          const base = makeWireSnapshot({
            revision: 1,
            messages: [
              {
                id: 'm-fc-1',
                role: 'assistant',
                timestamp: 1_700_000_000_200,
                blocks: [
                  { type: 'text', text: 'Kept text' },
                  sampleDelegatedBlock,
                  unknownBlock,
                  {
                    type: 'turn_timer',
                    startedAt: 1_700_000_000_000,
                    completedAt: 1_700_000_000_200,
                    outcome: 'completed',
                  },
                ],
              },
            ],
          });
          const chatTab = base.tabsFile.tabs[0];
          const fileTab = {
            ...chatTab,
            id: 'file-tab-1',
            kind: 'file' as const,
            title: 'secret.ts',
            filePath: '/Users/remote/repo/secret.ts',
            messages: [],
          };
          return {
            ...base,
            projectId: 'proj-fc',
            worktreeId: 'wt-fc',
            tabsFile: {
              ...base.tabsFile,
              activeTabId: 'file-tab-1',
              lastActiveEditableChatId: 'file-tab-1',
              tabs: [fileTab, chatTab],
              pendingQuestions: [
                {
                  requestId: 'q-smb-1',
                  chatId: 'chat-1',
                  ...({
                    unknownQuestionEnvelopeKey: '/Users/remote/secret',
                  } as Record<string, unknown>),
                  questions: [
                    {
                      question:
                        'Review ![smb](\\\\evil.example\\share\\ntlm.png) and ![local](file:///etc/passwd) and [open](file:///tmp/x)',
                      options: ['Yes', 'No'],
                      ...({
                        unknownQuestionItemKey: '/Users/remote/secret',
                      } as Record<string, unknown>),
                    },
                  ],
                },
              ],
            },
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fcFake.api);

    const installedApi = window.api as unknown as Record<string, unknown>;
    installedApi.managedDelegation = {
      transcript: delegationTranscriptSpy,
      transcriptPage: delegationTranscriptPageSpy,
      tree: (): Promise<{ ok: true; entries: unknown[] }> =>
        Promise.resolve({ ok: true, entries: [] }),
      roots: (): Promise<unknown[]> => Promise.resolve([]),
    };

    const receivedEvents: ChatEvent[] = [];
    const unsubEvents = chatBackendFor({
      projectId: qMac('proj-fc'),
    }).chat.onChatEvent((event) => {
      receivedEvents.push(event);
    });
    const unsubState = chatBackendFor({
      projectId: qMac('proj-fc'),
    }).chat.onStateChanged((event) => {
      useChatStore.getState().handleChatStateChanged(event);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      // 1. Snapshot filters out active file tab, falls back activeTabId to kept chat tab,
      //    fails closed on delegated_agent_call + unknown block types, and allowlists pendingQuestions.
      const status = await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-fc'), qMac('wt-fc'));
      expect(status).toBe('installed');

      const fcKey = qMac('proj-fc') + '/' + qMac('wt-fc');
      const scope = useChatStore.getState().worktreeChats[fcKey];
      expect(scope?.tabs.map((tab) => tab.id)).toEqual([qMac('chat-1')]);
      expect(scope?.activeTabId).toBe(qMac('chat-1'));
      expect(scope?.lastActiveEditableChatId).toBe(qMac('chat-1'));

      const blocks = scope?.tabs[0]?.messages[0]?.blocks ?? [];
      expect(blocks).toHaveLength(4);
      expect(blocks[0]).toEqual({ type: 'text', text: 'Kept text' });
      expect(blocks[1]).toEqual({
        type: 'text',
        text: 'Open this on the paired computer to see it.',
        verbatim: true,
      });
      expect(blocks[2]).toEqual({
        type: 'text',
        text: 'Open this on the paired computer to see it.',
        verbatim: true,
      });
      expect('hostPath' in (blocks[2] ?? {})).toBe(false);
      expect(blocks[3]?.type).toBe('turn_timer');

      // Live tab.upserted with kind: 'file' is dropped too.
      fcFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'evt-file-tab-upsert',
            occurredAt: '2026-11-26T05:25:00Z',
            projectId: 'proj-fc',
            worktreeId: 'wt-fc',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'tab.upserted',
                tab: {
                  id: 'file-tab-live',
                  kind: 'file',
                  title: 'live.ts',
                  filePath: '/Users/remote/live.ts',
                  messages: [],
                  createdAt: '2026-11-26T05:25:00Z',
                },
              },
            ],
          },
        ],
      });
      expect(
        useChatStore.getState().worktreeChats[fcKey]?.tabs.map((tab) => tab.id),
      ).toEqual([qMac('chat-1')]);

      // Pending question envelope & item drop unknown peer fields.
      const pendingQ =
        useChatStore.getState().pendingQuestions[qMac('q-smb-1')];
      expect(pendingQ).toBeDefined();
      expect('unknownQuestionEnvelopeKey' in (pendingQ ?? {})).toBe(false);
      expect('unknownQuestionItemKey' in (pendingQ?.questions[0] ?? {})).toBe(
        false,
      );

      // 2. Live events fail closed on unknown content blocks and preserve result terminal_reason.
      fcFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-fc',
            worktreeId: 'wt-fc',
            chatId: 'chat-1',
            data: {
              type: 'assistant',
              message: {
                id: 'msg-live-1',
                role: 'assistant',
                content: [
                  {
                    type: 'future_live_block',
                    secretPath: '/Users/remote/key',
                  },
                ],
              },
            },
          },
        ],
      });
      fcFake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:event',
        args: [
          {
            projectId: 'proj-fc',
            worktreeId: 'wt-fc',
            chatId: 'chat-1',
            data: {
              type: 'result',
              is_error: true,
              terminal_reason: 'aborted_streaming',
              result: '',
            },
          },
        ],
      });
      expect(receivedEvents).toHaveLength(2);
      const liveAssistant = receivedEvents[0]?.data as {
        message?: { content?: Array<Record<string, unknown>> };
      };
      expect(liveAssistant.message?.content?.[0]).toEqual({
        type: 'text',
        text: 'Open this on the paired computer to see it.',
        verbatim: true,
      });
      const liveResult = receivedEvents[1]?.data as Record<string, unknown>;
      expect(liveResult.terminal_reason).toBe('aborted_streaming');
      expect(isUserCancellationTerminal(liveResult)).toBe(true);

      // 3. resolveDelegationTranscriptSource + useDelegatedAgentTranscript guard
      //    (paired returns null and calls no local IPC; local positive control calls transcript IPC).
      expect(
        resolveDelegationTranscriptSource({
          projectId: qMac('proj-fc'),
          worktreeId: qMac('wt-fc'),
          chatId: qMac('chat-1'),
        }),
      ).toBeNull();
      expect(
        resolveDelegationTranscriptSource({
          projectId: 'proj-local-fc',
          worktreeId: 'wt-local-fc',
          chatId: 'chat-local-fc',
        }),
      ).toEqual({
        projectId: 'proj-local-fc',
        worktreeId: 'wt-local-fc',
        chatId: 'chat-local-fc',
      });

      function DelegationProbe(): null {
        useDelegatedAgentTranscript({ ...sampleDelegatedBlock, subBlocks: [] });
        return null;
      }
      delegationTranscriptSpy.mockClear();
      await act(async () => {
        root.render(
          createElement(
            DelegationTranscriptSourceContext.Provider,
            {
              value: {
                projectId: qMac('proj-fc'),
                worktreeId: qMac('wt-fc'),
                chatId: qMac('chat-1'),
              },
            },
            createElement(DelegationProbe),
          ),
        );
        await Promise.resolve();
      });
      expect(delegationTranscriptSpy).not.toHaveBeenCalled();
      expect(delegationTranscriptPageSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          createElement(
            DelegationTranscriptSourceContext.Provider,
            {
              value: {
                projectId: 'proj-local-fc',
                worktreeId: 'wt-local-fc',
                chatId: 'chat-local-fc',
              },
            },
            createElement(DelegationProbe),
          ),
        );
        await Promise.resolve();
      });
      expect(delegationTranscriptSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-local-fc',
          worktreeId: 'wt-local-fc',
          chatId: 'chat-local-fc',
          delegationId: 'del-1',
        }),
      );

      // 4. Preload managedDelegation choke-point detection on paired vs local requests.
      expect(
        hasPairedComputerTarget({
          projectId: qMac('proj-fc'),
          worktreeId: qMac('wt-fc'),
          chatId: qMac('chat-1'),
          delegationId: 'del-1',
          runGeneration: 1,
        }),
      ).toBe(true);
      expect(
        hasPairedComputerTarget({
          projectId: 'proj-local-fc',
          worktreeId: 'wt-local-fc',
          chatId: 'chat-local-fc',
          delegationId: 'del-1',
          runGeneration: 1,
        }),
      ).toBe(false);

      // 5. Desktop host (useComposerQuestionPrompt -> QuestionPrompt) renders
      //    paired pending questions as plain text (no <img>/<a> from UNC or
      //    file:// Markdown), while local questions render Markdown normally,
      //    and shared QuestionPrompt itself stays host-neutral.
      function DesktopQuestionPromptHost(props: {
        projectId?: string;
        requestId: string;
        question: string;
      }): ReturnType<typeof createElement> {
        const liveIds = new Set([props.requestId]);
        const qp = useComposerQuestionPrompt(
          {
            requestId: props.requestId,
            questions: [{ question: props.question, options: ['Yes', 'No'] }],
          },
          (): void => undefined,
          undefined,
          liveIds,
          props.projectId,
          { chatQuestionAnswer: true, chatSecretAnswers: true },
        );
        return createElement(QuestionPrompt, {
          prompt: qp.prompt,
          busy: qp.busy,
          errorKind: qp.errorKind,
          disconnected: qp.disconnected,
          plainTextQuestion: qp.plainTextQuestion,
          onClose: (): void => undefined,
          onRetry: qp.retry,
          children: createElement('div'),
        });
      }

      function SharedQuestionPromptDirect(props: {
        requestId: string;
        question: string;
      }): ReturnType<typeof createElement> {
        const prompt = useQuestionPrompt({
          requestId: props.requestId,
          questions: [{ question: props.question, options: ['Yes', 'No'] }],
          onSubmit: (): void => undefined,
        });
        return createElement(QuestionPrompt, {
          prompt,
          busy: null,
          errorKind: null,
          onClose: (): void => undefined,
          onRetry: (): void => undefined,
          children: createElement('div'),
        });
      }

      const maliciousQuestion =
        pendingQ?.questions[0]?.question ??
        'Review ![smb](\\\\evil.example\\share\\ntlm.png) and ![local](file:///etc/passwd)';
      await act(async () => {
        root.render(
          createElement(DesktopQuestionPromptHost, {
            projectId: qMac('proj-fc'),
            requestId: qMac('q-smb-1'),
            question: maliciousQuestion,
          }),
        );
        await Promise.resolve();
      });
      expect(container.querySelectorAll('img')).toHaveLength(0);
      expect(container.querySelectorAll('a')).toHaveLength(0);
      expect(container.textContent).toContain('evil.example');

      // Local positive control through the same desktop host path.
      await act(async () => {
        root.render(
          createElement(DesktopQuestionPromptHost, {
            projectId: 'proj-local-fc',
            requestId: 'q-local-1',
            question: 'Check **bold** and [docs](https://example.com)',
          }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('strong')?.textContent).toBe('bold');
      expect(container.querySelector('a')?.getAttribute('href')).toBe(
        'https://example.com',
      );

      // Shared QuestionPrompt does not branch on host-specific requestId when
      // plainTextQuestion is omitted.
      await act(async () => {
        root.render(
          createElement(SharedQuestionPromptDirect, {
            requestId: qMac('q-neutral-check'),
            question: 'Neutral **markdown** check',
          }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('strong')?.textContent).toBe('markdown');
    } finally {
      unsubEvents();
      unsubState();
      act(() => {
        root.unmount();
      });
      container.remove();
      (window as { api: unknown }).api = prevApi;
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-fc'), qMac('wt-fc'));
    }
  });

  test('allowlists paired approval events (including resolutionMessage), retries failed transcript catch-up on reconnect, and refreshes paired composer approval defaults per connection epoch', async () => {
    const readFilePreviewCalls: unknown[] = [];
    const openExternalCalls: unknown[] = [];
    const prevApi = (window as { api?: unknown }).api;
    let hostDefaultMode: 'ask' | 'auto' | 'full-access' = 'ask';
    let failDefaultLookup = false;
    let transcriptPageAttempts = 0;
    let stateGetCount = 0;

    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          stateGetCount += 1;
          const isRefresh = stateGetCount > 1;
          return {
            schemaVersion: 1,
            projectId: 'proj-a11',
            worktreeId: 'wt-a11',
            revision: isRefresh ? 2 : 1,
            tabsFile: {
              version: 1,
              activeTabId: 'chat-a11',
              tabs: [
                {
                  id: 'chat-a11',
                  title: 'Paired A11',
                  createdAt: 100,
                  messages: isRefresh
                    ? []
                    : [
                        {
                          id: 'm-initial',
                          role: 'user',
                          timestamp: 100,
                          blocks: [{ type: 'text', text: 'Initial message' }],
                        },
                      ],
                  transcriptLoaded: !isRefresh,
                  transcript: {
                    format: 'complete-message-jsonl-v1',
                    committedMessageCount: isRefresh ? 2 : 1,
                    committedByteLength: isRefresh ? 200 : 100,
                    transcriptRevision: isRefresh ? 2 : 1,
                    hasActiveSidecar: false,
                  },
                },
              ],
              pendingApprovals: [
                {
                  requestId: 'pa-1',
                  chatId: 'chat-a11',
                  extraPendingField: 'drop-me',
                  event: {
                    requestId: 'pa-1',
                    projectId: 'proj-a11',
                    worktreeId: 'wt-a11',
                    chatId: 'chat-a11',
                    provider: 'claude',
                    title: 'Run ls',
                    details: {
                      kind: 'command',
                      command: 'ls -la',
                      rogueDetail: 'drop-me',
                    },
                    extraApprovalField: 'drop-me',
                  },
                },
              ],
            },
            archives: [],
            runtimeByChatId: {},
            queue: [],
            rogueSnapshotKey: 'drop-me',
          };
        }
        if (channel === 'chat:get-transcript-page') {
          transcriptPageAttempts += 1;
          if (transcriptPageAttempts === 1) {
            return Promise.reject(new Error('transient tunnel error'));
          }
          return {
            messages: [
              {
                id: 'm-initial',
                role: 'user',
                timestamp: 100,
                blocks: [{ type: 'text', text: 'Initial message' }],
              },
              {
                id: 'm-missed-after-retry',
                role: 'assistant',
                timestamp: 200,
                blocks: [{ type: 'text', text: 'Recovered missed message' }],
              },
            ],
            totalMessages: 2,
            transcriptRevision: 2,
          };
        }
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') {
          if (failDefaultLookup) {
            return Promise.reject(new Error('host unreachable'));
          }
          return hostDefaultMode;
        }
        if (channel === 'model-registry:get') {
          return {
            claude: [
              { id: 'claude-sonnet-4-6', label: 'Sonnet', available: true },
            ],
            codex: [],
            ollama: [],
            aliases: {
              sonnet: 'claude-sonnet-4-6',
              badAlias: 12345,
            },
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);

    const installedApi = window.api as unknown as Record<string, unknown>;
    installedApi.readFilePreview = (req: unknown): Promise<unknown> => {
      readFilePreviewCalls.push(req);
      return Promise.resolve({
        kind: 'text',
        content: 'local file preview',
        sizeBytes: 18,
      });
    };
    installedApi.openExternalFile = (req: unknown): Promise<void> => {
      openExternalCalls.push(req);
      return Promise.resolve();
    };
    const backend = chatBackendFor({ projectId: qMac('proj-a11') });
    const unsubAutoResolved = backend.approvals.onAutoResolved((event) => {
      useChatStore.getState().handleApprovalAutoResolved(event);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    let stopCatchUp: (() => void) | null = null;

    try {
      // 1. Hydrate paired scope and verify allow-list stripping on snapshot,
      //    nested pendingApprovals.event, activeSessions, and approval events.
      const status = await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-a11'), qMac('wt-a11'));
      expect(status).toBe('installed');

      const qualifiedTabs = qualifyTabsFile(MAC, {
        version: 1,
        activeTabId: 'chat-a11',
        tabs: [],
        pendingApprovals: [
          {
            requestId: 'pa-1',
            chatId: 'chat-a11',
            event: {
              requestId: 'pa-1',
              projectId: 'proj-a11',
              worktreeId: 'wt-a11',
              chatId: 'chat-a11',
              provider: 'claude',
              title: 'Run ls',
              details: { kind: 'command', command: 'ls' },
            },
          },
        ],
        ...({ rogueTabsFileField: 'drop' } as Record<string, unknown>),
      });
      expect(
        (qualifiedTabs as unknown as Record<string, unknown>)
          .rogueTabsFileField,
      ).toBeUndefined();
      expect(qualifiedTabs.pendingApprovals?.[0]?.event.projectId).toBe(
        qMac('proj-a11'),
      );
      expect(qualifiedTabs.pendingApprovals?.[0]?.event.requestId).toBe(
        qMac('pa-1'),
      );

      const qualifiedReq = qualifyApprovalRequestEvent(MAC, {
        requestId: 'req-allow-1',
        projectId: 'proj-a11',
        worktreeId: 'wt-a11',
        chatId: 'chat-a11',
        provider: 'claude',
        title: 'Write file',
        details: {
          kind: 'file-write',
          path: '/tmp/a.txt',
          ...({ rogueDetail: 'drop' } as Record<string, unknown>),
        },
        ...({ rogueTopLevel: 'drop' } as Record<string, unknown>),
      });
      expect(
        (qualifiedReq as unknown as Record<string, unknown>).rogueTopLevel,
      ).toBeUndefined();
      expect(
        (qualifiedReq.details as unknown as Record<string, unknown>)
          .rogueDetail,
      ).toBeUndefined();

      const qualifiedSessions = qualifyActiveSessions(MAC, {
        activeChatIds: ['chat-a11'],
        sessions: [
          {
            chatId: 'chat-a11',
            projectId: 'proj-a11',
            worktreeId: 'wt-a11',
            providerType: 'claude',
            turnActive: true,
            createdAt: 1,
            lastActivityAt: 2,
            turnCount: 1,
            pendingMessageCount: 0,
            ...({ rogueSessionField: 'drop' } as Record<string, unknown>),
          },
        ],
        ...({ rogueRootField: 'drop' } as Record<string, unknown>),
      });
      expect(
        (qualifiedSessions as unknown as Record<string, unknown>)
          .rogueRootField,
      ).toBeUndefined();
      expect(qualifiedSessions.sessions?.[0]?.projectId).toBe(qMac('proj-a11'));
      expect(
        (
          qualifiedSessions.sessions?.[0] as unknown as
            | Record<string, unknown>
            | undefined
        )?.rogueSessionField,
      ).toBeUndefined();

      // 2. Emit paired approval:auto-resolved with attachmentPaths on
      //    resolutionMessage; allow-list must strip attachments, image path,
      //    and unknown fields while keeping the safe approval_resolution_info.
      const directSanitized = qualifyApprovalAutoResolvedEvent(MAC, {
        requestId: 'req-auto-1',
        projectId: 'proj-a11',
        worktreeId: 'wt-a11',
        chatId: 'chat-a11',
        reason: 'mode-change',
        mode: 'auto',
        previousMode: 'ask',
        resolutionMessage: {
          id: 'res-msg-1',
          role: 'system',
          timestamp: 150,
          attachmentPaths: ['/etc/passwd', '/Users/me/secret.png'],
          attachmentPromptContexts: [
            { attachmentPath: '/etc/passwd', promptKind: 'linear-ticket' },
          ],
          blocks: [
            {
              type: 'approval_resolution_info',
              timestamp: 150,
              resolvedBy: 'mode-change',
              mode: 'auto',
              previousMode: 'ask',
              titles: ['Run ls'],
            },
            {
              type: 'image',
              path: '/Users/me/leak.png',
              alt: 'leak',
            },
          ],
          ...({ rogueMessageField: 'drop' } as Record<string, unknown>),
        },
        ...({ rogueEventField: 'drop' } as Record<string, unknown>),
      });
      expect(
        (directSanitized as unknown as Record<string, unknown>).rogueEventField,
      ).toBeUndefined();
      expect(
        directSanitized.resolutionMessage?.attachmentPaths,
      ).toBeUndefined();
      expect(
        directSanitized.resolutionMessage?.attachmentPromptContexts,
      ).toBeUndefined();
      expect(
        (
          directSanitized.resolutionMessage as unknown as Record<
            string,
            unknown
          >
        ).rogueMessageField,
      ).toBeUndefined();
      expect(directSanitized.resolutionMessage?.blocks[0]?.type).toBe(
        'approval_resolution_info',
      );
      expect(
        directSanitized.resolutionMessage?.blocks[1]?.type === 'image'
          ? directSanitized.resolutionMessage.blocks[1].path
          : null,
      ).toBe('');

      // Live push path through paired backend -> approval reducer -> tab messages.
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:auto-resolved',
        args: [
          {
            requestId: 'req-auto-live',
            projectId: 'proj-a11',
            worktreeId: 'wt-a11',
            chatId: 'chat-a11',
            reason: 'mode-change',
            mode: 'auto',
            previousMode: 'ask',
            resolutionMessage: {
              id: 'res-msg-live',
              role: 'system',
              timestamp: 160,
              attachmentPaths: ['/etc/passwd'],
              attachmentPromptContexts: [
                { attachmentPath: '/etc/passwd', promptKind: 'linear-ticket' },
              ],
              blocks: [
                {
                  type: 'approval_resolution_info',
                  timestamp: 160,
                  resolvedBy: 'mode-change',
                  mode: 'auto',
                  previousMode: 'ask',
                  titles: ['Run git status'],
                },
              ],
            },
          },
        ],
      });

      // Non-system spoofed resolutionMessage is rejected outright.
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:auto-resolved',
        args: [
          {
            requestId: 'req-auto-spoof',
            projectId: 'proj-a11',
            worktreeId: 'wt-a11',
            chatId: 'chat-a11',
            reason: 'mode-change',
            mode: 'auto',
            resolutionMessage: {
              id: 'res-msg-spoof-user',
              role: 'user',
              timestamp: 165,
              attachmentPaths: ['/etc/shadow'],
              blocks: [{ type: 'text', text: 'spoofed user message' }],
            },
          },
        ],
      });

      const tabAfterAutoResolve = useChatStore
        .getState()
        .worktreeChats[
          `${qMac('proj-a11')}/${qMac('wt-a11')}`
        ]?.tabs.find((t) => t.id === qMac('chat-a11'));
      const grafted = tabAfterAutoResolve?.messages.find(
        (m) => m.id === 'res-msg-live',
      );
      expect(grafted).toBeDefined();
      expect(grafted?.attachmentPaths).toBeUndefined();
      expect(grafted?.attachmentPromptContexts).toBeUndefined();
      expect(
        tabAfterAutoResolve?.messages.some(
          (m) => m.id === 'res-msg-spoof-user',
        ),
      ).toBe(false);

      // Defense-in-depth: paired attachment preview components never call
      // readFilePreview; local scope positive control DOES call readFilePreview.
      function PreviewDefenseHarness(props: {
        projectId: string;
        worktreeId: string;
        path: string;
      }): ReturnType<typeof createElement> {
        const previewState = useFilePreview(props.path, true);
        const anchorRef = { current: container };
        return createElement(
          'div',
          { 'data-preview-status': previewState.status },
          createElement(MessageAttachments, { attachmentPaths: [props.path] }),
          createElement(AttachmentPreviewPopover, {
            absolutePath: props.path,
            anchorRef,
            onMouseEnter: (): void => undefined,
            onMouseLeave: (): void => undefined,
          }),
        );
      }

      readFilePreviewCalls.length = 0;
      await act(async () => {
        root.render(
          createElement(
            ChatMarkdownFileTargetContext.Provider,
            {
              value: {
                projectId: qMac('proj-a11'),
                worktreeId: qMac('wt-a11'),
              },
            },
            createElement(PreviewDefenseHarness, {
              projectId: qMac('proj-a11'),
              worktreeId: qMac('wt-a11'),
              path: '/etc/passwd',
            }),
          ),
        );
        await Promise.resolve();
      });
      expect(readFilePreviewCalls).toHaveLength(0);
      expect(openExternalCalls).toHaveLength(0);

      // Local positive control: local scope calls readFilePreview.
      await act(async () => {
        root.render(
          createElement(
            ChatMarkdownFileTargetContext.Provider,
            {
              value: {
                projectId: 'proj-local-a11',
                worktreeId: 'wt-local-a11',
              },
            },
            createElement(PreviewDefenseHarness, {
              projectId: 'proj-local-a11',
              worktreeId: 'wt-local-a11',
              path: '/tmp/local-note.txt',
            }),
          ),
        );
        await Promise.resolve();
      });
      expect(readFilePreviewCalls.length).toBeGreaterThan(0);

      // 3. Reconnect retries a failed transcript catch-up on an already-stale
      //    focused tab and delivers the missed messages.
      const catchUpTarget = {
        projectId: qMac('proj-a11'),
        worktreeId: qMac('wt-a11'),
        chatId: qMac('chat-a11'),
      };
      const catchUpHost: StaleChatCatchUpHost = {
        current: () => ({
          focused: [catchUpTarget],
          warm: [],
          focusedRuns: [],
          observabilityEntries: false,
        }),
        subscribe: () => (): void => undefined,
        flush: () => Promise.resolve(),
      };
      stopCatchUp = startStaleChatCatchUp(catchUpHost);

      // Disconnect + reconnect #1: marks tab stale and triggers catch-up #1,
      // which FAILS with a transient tunnel error.
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(transcriptPageAttempts).toBe(1);
      expect(getStaleChatCatchUpState(catchUpTarget).error).not.toBeNull();
      const staleTabAfterFailure = useChatStore
        .getState()
        .worktreeChats[
          `${qMac('proj-a11')}/${qMac('wt-a11')}`
        ]?.tabs.find((t) => t.id === qMac('chat-a11'));
      expect(staleTabAfterFailure?.transcriptStale).toBe(true);

      // Disconnect + reconnect #2: new connection epoch clears the failed
      // catch-up entry and retries automatically once the scope refresh settles.
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(transcriptPageAttempts).toBe(2);
      expect(getStaleChatCatchUpState(catchUpTarget).error).toBeNull();
      const recoveredTab = useChatStore
        .getState()
        .worktreeChats[
          `${qMac('proj-a11')}/${qMac('wt-a11')}`
        ]?.tabs.find((t) => t.id === qMac('chat-a11'));
      expect(recoveredTab?.transcriptStale).toBeUndefined();
      expect(
        recoveredTab?.messages.some((m) => m.id === 'm-missed-after-retry'),
      ).toBe(true);

      // 4. Paired composer approval-mode default lookup is keyed to connection
      //    epoch, refetches on reconnect and when composer capability returns,
      //    and shows unresolved state instead of stale cache when lookup fails.
      function PairedApprovalPickerHarness(props: {
        projectId: string;
        worktreeId: string;
      }): ReturnType<typeof createElement> {
        const result = usePairedApprovalModeDefault(
          { projectId: props.projectId, worktreeId: props.worktreeId },
          undefined,
        );
        if (result.isUnresolved) {
          return createElement(
            'span',
            { 'data-testid': 'paired-approval-mode-unresolved' },
            'Approval mode unavailable',
          );
        }
        return createElement(ApprovalModePicker, {
          mode: result.mode ?? 'ask',
          onChange: (): void => undefined,
          disabled: true,
        });
      }

      // Epoch A: host default is 'ask'.
      hostDefaultMode = 'ask';
      failDefaultLookup = false;
      await act(async () => {
        root.render(
          createElement(PairedApprovalPickerHarness, {
            projectId: qMac('proj-a11'),
            worktreeId: qMac('wt-a11'),
          }),
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="approval-mode-icon"]')
          ?.getAttribute('data-approval-mode'),
      ).toBe('ask');

      // Host changes persisted default to 'full-access' between connections.
      hostDefaultMode = 'full-access';
      await act(async () => {
        fake.emitState(MAC, { status: 'connecting' });
        fake.emitState(MAC, CONNECTED_FULL);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="approval-mode-icon"]')
          ?.getAttribute('data-approval-mode'),
      ).toBe('full-access');

      // Reconnect where lookup fails -> shows unresolved instead of stale 'full-access'.
      failDefaultLookup = true;
      await act(async () => {
        fake.emitState(MAC, { status: 'connecting' });
        fake.emitState(MAC, CONNECTED_FULL);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(
        container.querySelector(
          '[data-testid="paired-approval-mode-unresolved"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="approval-mode-picker"]'),
      ).toBeNull();

      // Composer capability drops then returns with host default 'auto' -> refetches and updates.
      failDefaultLookup = false;
      hostDefaultMode = 'auto';
      await act(async () => {
        fake.emitState(MAC, {
          ...CONNECTED_FULL,
          capabilities: ['chats', 'send', 'approvals'],
        });
        await Promise.resolve();
        fake.emitState(MAC, CONNECTED_FULL);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="approval-mode-icon"]')
          ?.getAttribute('data-approval-mode'),
      ).toBe('auto');
    } finally {
      stopCatchUp?.();
      unsubAutoResolved();
      act(() => {
        root.unmount();
      });
      container.remove();
      (window as { api: unknown }).api = prevApi;
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-a11'), qMac('wt-a11'));
    }
  });

  test('19. paired transcript blocks qualify asyncQuestion, asyncQuestionAnswer, timer pause owners, and delegation IDs', () => {
    const rawSnapshot: ChatStateSnapshot = {
      schemaVersion: 1,
      projectId: 'proj-q',
      worktreeId: 'wt-q',
      revision: 3,
      tabsFile: {
        version: 1,
        activeTabId: 'chat-q',
        tabs: [
          {
            id: 'chat-q',
            title: 'Question tab',
            createdAt: '2026-11-26T00:00:00.000Z',
            messages: [
              {
                id: 'msg-q',
                role: 'assistant',
                timestamp: 10,
                blocks: [
                  {
                    type: 'text',
                    text: 'Which environment should we deploy?',
                    asyncQuestion: {
                      requestId: 'q-req-1',
                      questions: [
                        {
                          title: 'Target',
                          options: ['staging', 'production'],
                        },
                      ],
                    },
                  },
                  {
                    type: 'text',
                    text: 'staging',
                    asyncQuestionAnswer: {
                      requestId: 'q-req-1',
                      startsTurn: false,
                      answers: [
                        {
                          question: 'Target',
                          selectedOptions: ['staging'],
                        },
                      ],
                    },
                  },
                  {
                    type: 'turn_timer',
                    completedAt: 20,
                    pauseOwnerIds: [
                      'question:q-req-1',
                      'approval:apr-req-1',
                      'timer-transition-1',
                    ],
                  },
                ],
              },
            ],
          },
        ],
        pendingQuestions: [
          {
            requestId: 'q-req-1',
            chatId: 'chat-q',
            questions: [
              {
                question: 'Target',
                options: ['staging', 'production'],
              },
            ],
          },
        ],
      },
      archives: [],
      runtimeByChatId: {},
      queue: [],
    };

    const qualifiedSnapshot = qualifyChatStateSnapshot(MAC, rawSnapshot);
    const qualifiedTab = qualifiedSnapshot.tabsFile.tabs[0];
    const qualifiedPending = qualifiedSnapshot.tabsFile.pendingQuestions?.[0];
    expect(qualifiedPending?.requestId).toBe(qMac('q-req-1'));
    const qBlock = qualifiedTab.messages[0].blocks[0];
    const aBlock = qualifiedTab.messages[0].blocks[1];
    const timerBlock = qualifiedTab.messages[0].blocks[2];
    if (qBlock.type !== 'text') {
      throw new Error('Expected text block for paired asyncQuestion');
    }
    expect(qBlock.asyncQuestion?.requestId).toBe(qMac('q-req-1'));
    expect(qBlock.asyncQuestion?.requestId).toBe(qualifiedPending?.requestId);
    expect(aBlock.type).toBe('text');
    if (aBlock.type === 'text') {
      expect(aBlock.asyncQuestionAnswer?.requestId).toBe(qMac('q-req-1'));
    }
    expect(timerBlock.type).toBe('turn_timer');
    if (timerBlock.type === 'turn_timer') {
      expect(timerBlock.pauseOwnerIds).toEqual([
        `question:${qMac('q-req-1')}`,
        `approval:${qMac('apr-req-1')}`,
        qMac('timer-transition-1'),
      ]);
    }

    // Paged transcript reads must also qualify asyncQuestion / asyncQuestionAnswer IDs.
    const qualifiedPage = sanitizePairedTranscriptPage(MAC, {
      messages: rawSnapshot.tabsFile.tabs[0].messages,
      totalMessages: 1,
      transcriptRevision: 3,
    });
    const pagedQBlock = qualifiedPage.messages[0].blocks[0];
    const pagedABlock = qualifiedPage.messages[0].blocks[1];
    if (pagedQBlock.type === 'text') {
      expect(pagedQBlock.asyncQuestion?.requestId).toBe(qMac('q-req-1'));
    }
    if (pagedABlock.type === 'text') {
      expect(pagedABlock.asyncQuestionAnswer?.requestId).toBe(qMac('q-req-1'));
    }

    // Renderer suppresses duplicate transcript block while the qualified pending question is active.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          createElement(ChatBlockRenderer, {
            block: qBlock,
            streaming: false,
            chatPendingQuestions: [
              {
                requestId: qMac('q-req-1'),
                projectId: qMac('proj-q'),
                worktreeId: qMac('wt-q'),
                chatId: qMac('chat-q'),
                questions: [
                  {
                    question: 'Target',
                    options: ['staging', 'production'],
                  },
                ],
              },
            ],
          }),
        );
      });
      expect(container.textContent).toBe('');

      // Once pending question clears, the transcript block renders.
      act(() => {
        root.render(
          createElement(ChatBlockRenderer, {
            block: qBlock,
            streaming: false,
            chatPendingQuestions: [],
          }),
        );
      });
      expect(container.textContent).toContain(
        'Which environment should we deploy?',
      );
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }

    // Spoofed already-qualified asyncQuestion requestId targeting another computer is rejected.
    const spoofedSnapshot: ChatStateSnapshot = {
      ...rawSnapshot,
      tabsFile: {
        ...rawSnapshot.tabsFile,
        pendingQuestions: [],
        tabs: [
          {
            ...rawSnapshot.tabsFile.tabs[0],
            messages: [
              {
                id: 'msg-spoof',
                role: 'assistant',
                timestamp: 11,
                blocks: [
                  {
                    type: 'text',
                    text: 'Spoofed',
                    asyncQuestion: {
                      requestId: qLinux('q-spoof'),
                      questions: [{ title: 'Spoof', options: null }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    expect(() => qualifyChatStateSnapshot(MAC, spoofedSnapshot)).toThrow(
      /authority-qualified/i,
    );

    // Approval timerPauseOwnerId, live turn_timer pauseOwnerIds, waitingDelegationIds,
    // and delegationId are all qualified with the source computer.
    const qualifiedApproval = qualifyApprovalRequestEvent(MAC, {
      requestId: 'apr-req-1',
      projectId: 'proj-q',
      worktreeId: 'wt-q',
      chatId: 'chat-q',
      provider: 'claude',
      title: 'Run command',
      details: { kind: 'command', command: 'ls' },
      timerPauseOwnerId: 'timer-transition-1',
    });
    expect(qualifiedApproval.timerPauseOwnerId).toBe(
      qMac('timer-transition-1'),
    );

    const qualifiedLiveEvent = qualifyChatEvent(MAC, {
      projectId: 'proj-q',
      worktreeId: 'wt-q',
      chatId: 'chat-q',
      data: {
        type: 'canopy_user_prompt',
        message: {
          id: 'm-live',
          role: 'assistant',
          timestamp: 12,
          blocks: [
            {
              type: 'turn_timer',
              completedAt: 25,
              pauseOwnerIds: ['question:q-req-1', 'timer-transition-1'],
            },
          ],
        },
      },
    });
    expect(qualifiedLiveEvent.data).toMatchObject({
      type: 'canopy_user_prompt',
      message: {
        blocks: [
          {
            type: 'turn_timer',
            pauseOwnerIds: [
              `question:${qMac('q-req-1')}`,
              qMac('timer-transition-1'),
            ],
          },
        ],
      },
    });

    const qualifiedQueue = qualifyQueueUpdatedEvent(MAC, {
      projectId: 'proj-q',
      worktreeId: 'wt-q',
      chatId: 'chat-q',
      queue: [],
      waitingDelegationIds: ['del-1'],
    });
    expect(qualifiedQueue.waitingDelegationIds).toEqual([qMac('del-1')]);

    const qualifiedDelegationChange = qualifyChatStateChange(MAC, {
      type: 'delegation.card_state_updated',
      chatId: 'chat-q',
      delegationId: 'del-2',
      runGeneration: 1,
      cardRevision: 1,
      streamRevision: 1,
      cardState: {
        version: 2,
        cardRevision: 1,
      },
    });
    if (qualifiedDelegationChange.type === 'delegation.card_state_updated') {
      expect(qualifiedDelegationChange.delegationId).toBe(qMac('del-2'));
    }
  });

  test('20. paired transcripts isolate auth recovery and local renderer sinks, and read-only QuestionPrompt navigates all steps without submitting', async () => {
    const mcpAuthFailure: AuthDependencyFailure = {
      dependencyClass: 'mcp',
      dependencyId: 'mcp:srv-linear:cfg-1',
      displayName: 'Linear',
      failureClass: 'unauthenticated',
      recovery: {
        kind: 'mcp_oauth',
        serverId: 'srv-linear',
        configId: 'cfg-1',
      },
      detail: 'HTTP 401 Unauthorized',
    };

    // 1. translate.ts drops peer authFailure, authFailures, errorCode,
    //    sessionResumeFailure, modelAccessFailure, and canopy_auth_failure.
    const rawSnapshot: ChatStateSnapshot = {
      schemaVersion: 1,
      projectId: 'proj-iso',
      worktreeId: 'wt-iso',
      revision: 1,
      tabsFile: {
        version: 1,
        activeTabId: 'chat-iso',
        tabs: [
          {
            id: 'chat-iso',
            title: 'Isolation tab',
            createdAt: '2026-11-26T00:00:00.000Z',
            messages: [
              {
                id: 'msg-iso',
                role: 'assistant',
                timestamp: 100,
                blocks: [
                  {
                    type: 'text',
                    text: 'Remote auth error',
                    authFailure: mcpAuthFailure,
                    authFailures: [mcpAuthFailure],
                    errorCode: 'claude_ai_credits_fallback_rejected',
                    sessionResumeFailure: {
                      kind: 'resume-failed',
                      provider: 'antigravity',
                      sessionId: 'sess-remote',
                    },
                    modelAccessFailure: {
                      kind: 'model_unsupported',
                      model: 'gpt-5',
                      modelLabel: 'GPT-5',
                    },
                  },
                  {
                    type: 'tool_result',
                    toolUseId: 'tu-mcp',
                    toolName: 'mcp__linear__list_issues',
                    output:
                      'MCP server authentication required (HTTP 401 Unauthorized)',
                    isError: true,
                    authFailure: mcpAuthFailure,
                    authFailures: [mcpAuthFailure],
                  },
                ],
              },
            ],
          },
        ],
      },
      archives: [],
      runtimeByChatId: {},
      queue: [],
    };

    const sanitizedSnapshot = qualifyChatStateSnapshot(MAC, rawSnapshot);
    const sanitizedText =
      sanitizedSnapshot.tabsFile.tabs[0]?.messages[0]?.blocks[0];
    const sanitizedResult =
      sanitizedSnapshot.tabsFile.tabs[0]?.messages[0]?.blocks[1];
    expect(sanitizedText?.type).toBe('text');
    if (sanitizedText?.type === 'text') {
      expect(sanitizedText.authFailure).toBeUndefined();
      expect(sanitizedText.authFailures).toBeUndefined();
      expect(sanitizedText.errorCode).toBeUndefined();
      expect(sanitizedText.sessionResumeFailure).toBeUndefined();
      expect(sanitizedText.modelAccessFailure).toBeUndefined();
    }
    expect(sanitizedResult?.type).toBe('tool_result');
    if (sanitizedResult?.type === 'tool_result') {
      expect(sanitizedResult.authFailure).toBeUndefined();
      expect(sanitizedResult.authFailures).toBeUndefined();
    }

    const sanitizedAuthEvent = qualifyChatEvent(MAC, {
      projectId: 'proj-iso',
      worktreeId: 'wt-iso',
      chatId: 'chat-iso',
      data: {
        type: 'canopy_auth_failure',
        toolUseId: 'tu-mcp',
        provider: 'linear',
        message: 'HTTP 401',
        code: 'unauthenticated',
      },
    });
    expect(sanitizedAuthEvent.data).toEqual({ type: 'paired_dropped_event' });

    // 2. Sink guards: paired AuthRecoveryCard, ChatBlockRenderer text fallbacks
    //    (MCP tool_use 401 + system sign-in + credits fallback + account proxy),
    //    and MessageImages never invoke local MCP probes, OAuth, or file opens.
    const prevFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    if (!('fonts' in document)) {
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: Promise.resolve() },
      });
    }
    const prevMcpServers = (window as { mcpServers?: unknown }).mcpServers;
    const prevApi = window.api;
    const listStatusSpy = jest.fn().mockResolvedValue([]);
    const checkHealthSpy = jest.fn().mockResolvedValue(undefined);
    const startOAuthLoginSpy = jest.fn().mockResolvedValue({
      status: 'started',
      authorizationUrl: 'https://example.test/oauth',
    });
    const onAuthChangedSpy = jest.fn().mockReturnValue((): void => undefined);
    const openExternalSpy = jest.fn().mockResolvedValue(undefined);
    const openExternalFileSpy = jest.fn().mockResolvedValue(undefined);
    (window as { mcpServers?: unknown }).mcpServers = {
      listStatus: listStatusSpy,
      checkHealth: checkHealthSpy,
      startOAuthLogin: startOAuthLoginSpy,
      onAuthChanged: onAuthChangedSpy,
    };
    window.api = {
      ...prevApi,
      openExternalFile: openExternalFileSpy,
      browser: {
        ...prevApi.browser,
        openExternal: openExternalSpy,
      },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      // 2a. Paired AuthRecoveryCard with structured mcp_oauth renders display-only
      //     notice and never reaches window.mcpServers or browser.openExternal.
      await act(async () => {
        root.render(
          createElement(ChatMarkdownFileTargetContext.Provider, {
            value: { projectId: qMac('proj-iso'), worktreeId: qMac('wt-iso') },
            children: createElement(AuthRecoveryCard, {
              failures: [mcpAuthFailure],
              originChatTabId: qMac('chat-iso'),
              sourceMessageId: 'msg-iso',
            }),
          }),
        );
        await Promise.resolve();
      });
      const pairedNotice = container.querySelector(
        '[data-testid="paired-auth-recovery-notice"]',
      );
      expect(pairedNotice).not.toBeNull();
      expect(pairedNotice?.textContent).toContain(
        'Log in on the paired computer',
      );
      expect(pairedNotice?.textContent).toContain('Linear');
      expect(
        container.querySelector('[data-testid="auth-recovery-card"]'),
      ).toBeNull();
      expect(container.querySelectorAll('button')).toHaveLength(0);
      expect(listStatusSpy).not.toHaveBeenCalled();
      expect(checkHealthSpy).not.toHaveBeenCalled();
      expect(startOAuthLoginSpy).not.toHaveBeenCalled();
      expect(onAuthChangedSpy).not.toHaveBeenCalled();
      expect(openExternalSpy).not.toHaveBeenCalled();

      // 2b. Paired ChatBlockRenderer text-fallback paths:
      //     (i) errored MCP tool_use (401 heuristic), (ii) system Claude sign-in,
      //     (iii) credits fallback errorCode, (iv) MessageImages local file open.
      await act(async () => {
        root.render(
          createElement(ChatMarkdownFileTargetContext.Provider, {
            value: { projectId: qMac('proj-iso'), worktreeId: qMac('wt-iso') },
            children: createElement(
              'div',
              null,
              createElement(ChatBlockRenderer, {
                block: {
                  type: 'tool_use',
                  toolUseId: 'tu-mcp',
                  toolName: 'mcp__linear__list_issues',
                  input: '{}',
                  result: {
                    toolUseId: 'tu-mcp',
                    output:
                      'MCP server authentication required (HTTP 401 Unauthorized)',
                    isError: true,
                  },
                },
                streaming: false,
                originChatTabId: qMac('chat-iso'),
              }),
              createElement(ChatBlockRenderer, {
                block: {
                  type: 'text',
                  text: "You're not signed in to Claude.",
                },
                streaming: false,
                isSystemMessage: true,
                originChatTabId: qMac('chat-iso'),
              }),
              createElement(ChatBlockRenderer, {
                block: {
                  type: 'text',
                  text: 'Fallback credits notice',
                  errorCode: 'claude_ai_credits_fallback_rejected',
                },
                streaming: false,
                originChatTabId: qMac('chat-iso'),
              }),
              createElement(MessageImages, {
                attachments: [
                  { kind: 'file', absolutePath: '/Users/peer/secret.pdf' },
                ],
              }),
            ),
          }),
        );
        await Promise.resolve();
      });
      const pairedNotices = container.querySelectorAll(
        '[data-testid="paired-auth-recovery-notice"]',
      );
      expect(pairedNotices.length).toBeGreaterThanOrEqual(2);
      expect(
        container.querySelector('[data-testid="auth-recovery-card"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="chat-connection-cta-mcp"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="chat-connection-cta-claude"]'),
      ).toBeNull();
      expect(listStatusSpy).not.toHaveBeenCalled();
      expect(checkHealthSpy).not.toHaveBeenCalled();
      expect(startOAuthLoginSpy).not.toHaveBeenCalled();
      expect(openExternalFileSpy).not.toHaveBeenCalled();

      // 2c. Local-scope positive control: same structured mcp_oauth failure
      //     mounts AuthRecoveryCard, probes window.mcpServers.listStatus, and
      //     launches window.mcpServers.startOAuthLogin on CTA click.
      await act(async () => {
        root.render(
          createElement(ChatMarkdownFileTargetContext.Provider, {
            value: { projectId: 'local-proj', worktreeId: 'local-wt' },
            children: createElement(AuthRecoveryCard, {
              failures: [mcpAuthFailure],
              originChatTabId: 'local-chat',
              sourceMessageId: 'msg-local',
            }),
          }),
        );
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="auth-recovery-card"]'),
      ).not.toBeNull();
      expect(listStatusSpy).toHaveBeenCalledTimes(1);
      const localCta = container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-connection-cta-mcp"]',
      );
      expect(localCta).not.toBeNull();
      await act(async () => {
        localCta?.click();
        await Promise.resolve();
      });
      expect(startOAuthLoginSpy).toHaveBeenCalledWith({
        serverId: 'srv-linear',
        configId: 'cfg-1',
      });

      // 3. Finding 2: read-only multi-question QuestionPrompt navigates all
      //    steps while answer controls remain locked, plainTextQuestion stays
      //    active on every step, and onSubmit is never invoked.
      const onSubmitSpy = jest.fn();
      function ReadOnlyMultiQuestionHost(): ReturnType<typeof createElement> {
        const prompt = useQuestionPrompt({
          requestId: 'req-ro-multi',
          questions: [
            {
              question: 'Step 1: Choose environment',
              options: ['Staging', 'Production'],
            },
            {
              question: 'Step 2: Inspect ![smb](file://evil/share.png)',
              options: ['Approve', 'Reject'],
            },
            {
              question: 'Step 3: Review [link](https://evil.example)',
              options: [],
              control: 'number',
            },
          ],
          onSubmit: onSubmitSpy,
        });
        return createElement(QuestionPrompt, {
          prompt,
          busy: null,
          errorKind: null,
          readOnlyHint: 'Answer on the paired computer.',
          plainTextQuestion: true,
          onClose: (): void => undefined,
          onRetry: (): void => undefined,
          children: createElement('div'),
        });
      }

      await act(async () => {
        root.render(createElement(ReadOnlyMultiQuestionHost));
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Step 1: Choose environment');
      const step1Option = container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-question-option-0"]',
      );
      expect(step1Option?.disabled).toBe(true);
      expect(
        container.querySelector('[data-testid="chat-question-back"]'),
      ).toBeNull();
      const nextBtn1 = container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-question-next"]',
      );
      expect(nextBtn1).not.toBeNull();
      expect(nextBtn1?.disabled).toBe(false);

      // Locked option click does nothing.
      await act(async () => {
        step1Option?.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Step 1: Choose environment');
      expect(onSubmitSpy).not.toHaveBeenCalled();

      // Advance to Step 2.
      await act(async () => {
        nextBtn1?.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(
        'Step 2: Inspect ![smb](file://evil/share.png)',
      );
      expect(container.querySelectorAll('img')).toHaveLength(0);
      expect(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="chat-question-option-0"]',
        )?.disabled,
      ).toBe(true);
      const backBtn2 = container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-question-back"]',
      );
      expect(backBtn2?.disabled).toBe(false);

      // Advance to Step 3 (final step).
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-question-next"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(
        'Step 3: Review [link](https://evil.example)',
      );
      expect(container.querySelectorAll('a')).toHaveLength(0);
      expect(
        container.querySelector<HTMLInputElement>(
          '[data-testid="chat-question-field"]',
        )?.disabled,
      ).toBe(true);
      expect(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="chat-question-next"]',
        )?.disabled,
      ).toBe(true);

      // Step back from Step 3 to Step 2.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="chat-question-back"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(
        'Step 2: Inspect ![smb](file://evil/share.png)',
      );
      expect(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="chat-question-next"]',
        )?.disabled,
      ).toBe(false);
      expect(onSubmitSpy).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
      (window as { mcpServers?: unknown }).mcpServers = prevMcpServers;
      window.api = prevApi;
      if (prevFonts) {
        Object.defineProperty(document, 'fonts', prevFonts);
      } else {
        delete (document as { fonts?: unknown }).fonts;
      }
    }
  });

  test('21. paired tab/runtime/event allowlists drop billing and recovery keys and paired usage-limit banners never reach openBillingPage', async () => {
    // 1. qualifyChatStateSnapshot strips billing, quota, recovery, handoff,
    //    auto-archive, and host-mutation keys from tabs and runtime state while
    //    preserving display-only metadata.
    const rawSnapshot: ChatStateSnapshot = {
      schemaVersion: 1,
      projectId: 'proj-bill',
      worktreeId: 'wt-bill',
      revision: 4,
      tabsFile: {
        version: 1,
        activeTabId: 'chat-bill',
        tabs: [
          {
            id: 'chat-bill',
            title: 'Billing audit tab',
            customTitle: 'Custom paired title',
            model: 'claude-sonnet-4-6',
            modelSelectionMode: 'auto',
            providerType: 'claude',
            approvalMode: 'ask',
            planMode: true,
            thinkingLevel: 'high',
            autoRoutedModels: { 'm-1': 'claude-sonnet-4-6' },
            createdAt: '2026-11-26T00:00:00.000Z',
            messages: [],
            llmProviderUsageLimitBanner: {
              provider: 'claude',
              dismissKey: 'claude:12345',
              message: 'Claude usage limit reached',
              detectedAt: 100,
              resetsAt: 1_900_000_000_000,
            },
            dismissedLlmProviderUsageLimitBannerKey: 'claude:old',
            aiCreditsNoBillingSource: {
              provider: 'claude',
              detectedAt: 100,
            },
            aiCreditsRouting: {
              active: true,
              activatedAt: 100,
              scope: 'session',
              resetsAt: 1_900_000_000_000,
            },
            aiCreditsRouted: true,
            subscriptionBillingOverride: true,
            billingExplicitlyChosen: true,
            staleSessionDetected: { droppedMessageText: 'Hello' },
            importedFrom: 'claude',
            autoArchive: true,
            autoArchiveTurnId: 'turn-9',
            sessionApprovalRules: [
              {
                id: 'rule-1',
                target: { kind: 'command', pattern: 'ls' },
                behavior: 'allow',
                origin: 'prompt',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
            ],
            proposalMode: 'required',
            retainedCodexSpeed: 'fast',
            modelExplicitlyChosen: true,
            defaultStampModel: 'claude-sonnet-4-6',
            executionHarnessExplicitlyChosen: true,
          },
        ],
      },
      archives: [],
      runtimeByChatId: {
        'chat-bill': {
          status: 'idle',
          queuedMessageIds: [],
          emptyCompletionRecovery: {
            turnUserMessageId: 'u-1',
            detectedAt: 100,
            automaticRetryAllowed: false,
          },
          deferredToolsReload: 'resuming',
        },
      },
      queue: [],
    };

    const sanitizedSnapshot = qualifyChatStateSnapshot(MAC, rawSnapshot);
    const sanitizedTab = sanitizedSnapshot.tabsFile.tabs[0];
    expect(sanitizedTab).toBeDefined();
    expect(sanitizedTab?.title).toBe('Billing audit tab');
    expect(sanitizedTab?.customTitle).toBe('Custom paired title');
    expect(sanitizedTab?.model).toBe('claude-sonnet-4-6');
    expect(sanitizedTab?.modelSelectionMode).toBe('auto');
    expect(sanitizedTab?.providerType).toBe('claude');
    expect(sanitizedTab?.approvalMode).toBe('ask');
    expect(sanitizedTab?.planMode).toBe(true);
    expect(sanitizedTab?.thinkingLevel).toBe('high');
    expect(sanitizedTab?.autoRoutedModels).toEqual({
      'm-1': 'claude-sonnet-4-6',
    });

    expect(sanitizedTab?.llmProviderUsageLimitBanner).toBeUndefined();
    expect(
      sanitizedTab?.dismissedLlmProviderUsageLimitBannerKey,
    ).toBeUndefined();
    expect(sanitizedTab?.aiCreditsNoBillingSource).toBeUndefined();
    expect(sanitizedTab?.aiCreditsRouting).toBeUndefined();
    expect(sanitizedTab?.aiCreditsRouted).toBeUndefined();
    expect(sanitizedTab?.subscriptionBillingOverride).toBeUndefined();
    expect(sanitizedTab?.billingExplicitlyChosen).toBeUndefined();
    expect(sanitizedTab?.staleSessionDetected).toBeUndefined();
    expect(sanitizedTab?.importedFrom).toBeUndefined();
    expect(sanitizedTab?.autoArchive).toBeUndefined();
    expect(sanitizedTab?.autoArchiveTurnId).toBeUndefined();
    expect(sanitizedTab?.sessionApprovalRules).toBeUndefined();
    expect(sanitizedTab?.proposalMode).toBeUndefined();
    expect(sanitizedTab?.retainedCodexSpeed).toBeUndefined();
    expect(sanitizedTab?.modelExplicitlyChosen).toBeUndefined();
    expect(sanitizedTab?.defaultStampModel).toBeUndefined();
    expect(sanitizedTab?.executionHarnessExplicitlyChosen).toBeUndefined();

    const sanitizedRuntime =
      sanitizedSnapshot.runtimeByChatId[qMac('chat-bill')];
    expect(sanitizedRuntime?.emptyCompletionRecovery).toBeUndefined();
    expect(sanitizedRuntime?.deferredToolsReload).toBeUndefined();

    // 2. tab.metadata_patched and live ai_credits_routing_status also drop
    //    billing, auto-archive, and host-mutation fields.
    const sanitizedPatch = qualifyChatStateChange(MAC, {
      type: 'tab.metadata_patched',
      tabId: 'chat-bill',
      patch: {
        title: 'Patched title',
        billingExplicitlyChosen: true,
        autoArchive: true,
        autoArchiveTurnId: 'turn-9',
        sessionApprovalRules: [],
        proposalMode: 'optional',
        retainedCodexSpeed: 'fast',
        modelExplicitlyChosen: true,
        defaultStampModel: 'claude-sonnet-4-6',
        executionHarnessExplicitlyChosen: true,
      },
    });
    expect(sanitizedPatch.type).toBe('tab.metadata_patched');
    if (sanitizedPatch.type === 'tab.metadata_patched') {
      expect(sanitizedPatch.patch.title).toBe('Patched title');
      expect(sanitizedPatch.patch.billingExplicitlyChosen).toBeUndefined();
      expect(sanitizedPatch.patch.autoArchive).toBeUndefined();
      expect(sanitizedPatch.patch.autoArchiveTurnId).toBeUndefined();
      expect(sanitizedPatch.patch.sessionApprovalRules).toBeUndefined();
      expect(sanitizedPatch.patch.proposalMode).toBeUndefined();
      expect(sanitizedPatch.patch.retainedCodexSpeed).toBeUndefined();
      expect(sanitizedPatch.patch.modelExplicitlyChosen).toBeUndefined();
      expect(sanitizedPatch.patch.defaultStampModel).toBeUndefined();
      expect(
        sanitizedPatch.patch.executionHarnessExplicitlyChosen,
      ).toBeUndefined();
    }

    const sanitizedRoutingEvent = qualifyChatEvent(MAC, {
      projectId: 'proj-bill',
      worktreeId: 'wt-bill',
      chatId: 'chat-bill',
      data: {
        type: 'ai_credits_routing_status',
        active: true,
        accountProxyRouted: false,
      },
    });
    expect(sanitizedRoutingEvent.data).toEqual({
      type: 'paired_dropped_event',
    });

    // 3. Sink guard + local-scope positive control: a paired target with a
    //    usage-limit banner never renders a purchase CTA or invokes
    //    openBillingPage, whereas a local target renders the CTA and invokes
    //    openBillingPage on click.
    const prevApi = window.api;
    const loadCloudAccountSpy = jest.fn().mockResolvedValue({
      read: 'ok',
      hasApiKey: true,
      account: {
        id: 'acc-local',
        email: 'user@example.test',
        isGuest: false,
      },
    });
    const loadAvailabilitySpy = jest.fn().mockResolvedValue({
      personalEligible: false,
      inOrg: false,
      orgCreditPoolCovered: false,
      orgSpendable: false,
    });
    window.api = {
      ...prevApi,
      loadCanopyCloudAccount: loadCloudAccountSpy,
      loadNativeAiCreditsAvailability: loadAvailabilitySpy,
      localModelGateway: {
        ...prevApi.localModelGateway,
        read: jest.fn().mockResolvedValue(null),
        onChanged: jest.fn().mockReturnValue((): void => undefined),
      },
    };

    const openBillingSpy = jest
      .spyOn(openBillingPageModule, 'openBillingPage')
      .mockResolvedValue('web');

    const pairedTarget = {
      projectId: qMac('proj-bill'),
      worktreeId: qMac('wt-bill'),
      chatId: qMac('chat-bill'),
    };
    const localTarget = {
      projectId: 'local-proj-bill',
      worktreeId: 'local-wt-bill',
      chatId: 'local-chat-bill',
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      useAiCreditsBannerStore
        .getState()
        .setUsageLimit(pairedTarget, { provider: 'claude' });
      useAiCreditsBannerStore
        .getState()
        .setUsageLimit(localTarget, { provider: 'claude' });

      const providerChoiceContext = {
        current: 'claude' as const,
        currentModel: {
          id: 'claude-sonnet-4-6' as const,
          label: 'Sonnet 4.6',
        },
        accountSources: [],
        credits: { runsTargetModel: true },
        onUse: (): Promise<boolean> => Promise.resolve(false),
        formatResetsAt: (): string => '12:00 PM',
      };
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(AiCreditsUsageLimitBanner, {
              target: pairedTarget,
              providerChoice: providerChoiceContext,
              modelRoutability: 'routable',
            }),
            createElement(AiCreditsRoutingStatusBanner, {
              target: pairedTarget,
              active: true,
              turnActive: false,
              provider: 'claude',
            }),
          ),
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(
        container.querySelector(
          '[data-testid="chat-input-usage-limit-banner"]',
        ),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="chat-input-usage-limit-view-plans"]',
        ),
      ).toBeNull();
      expect(loadAvailabilitySpy).not.toHaveBeenCalled();
      expect(openBillingSpy).not.toHaveBeenCalled();

      // Local-scope positive control.
      await act(async () => {
        root.render(
          createElement(AiCreditsUsageLimitBanner, {
            target: localTarget,
            providerChoice: providerChoiceContext,
            modelRoutability: 'routable',
          }),
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(
        container.querySelector(
          '[data-testid="chat-input-usage-limit-banner"]',
        ),
      ).not.toBeNull();
      let buyBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="chat-input-usage-limit-view-plans"]',
      );
      if (buyBtn === null) {
        const providerChoiceBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="chat-input-usage-limit-provider-choice"]',
        );
        expect(providerChoiceBtn).not.toBeNull();
        await act(async () => {
          providerChoiceBtn?.click();
          for (let i = 0; i < 6; i += 1) await Promise.resolve();
        });
        buyBtn = document.querySelector<HTMLButtonElement>(
          '[data-testid="provider-choice-action-credits"]',
        );
      }
      expect(buyBtn).not.toBeNull();
      await act(async () => {
        buyBtn?.click();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(openBillingSpy).toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
      useAiCreditsBannerStore.getState().clearForChat(pairedTarget);
      useAiCreditsBannerStore.getState().clearForChat(localTarget);
      openBillingSpy.mockRestore();
      window.api = prevApi;
    }
  });
});

describe("Opening a paired computer's task in the main window (CAN-8042)", () => {
  const localCallsWithPairedIds: string[] = [];
  const localCalls: { readonly path: string; readonly args: unknown[] }[] = [];

  // Every member of the local bridge records its calls, and any call that
  // names a paired computer's id: none may, besides `pairedComputers`.
  function guardLocalBridge(extra: Record<string, unknown>): void {
    const wrap = <T extends object>(target: T, path: string): T =>
      new Proxy(target, {
        get(object, key, receiver): unknown {
          const value: unknown = Reflect.get(object, key, receiver);
          if (typeof key !== 'string') return value;
          if (path === '' && key === 'pairedComputers') return value;
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => {
              localCalls.push({ path: `${path}${key}`, args });
              if (
                hasPairedComputerTarget(args) ||
                (JSON.stringify(args) ?? '').includes('computer-')
              )
                localCallsWithPairedIds.push(`${path}${key}`);
              return Reflect.apply(value, object, args);
            };
          }
          if (typeof value === 'object' && value !== null)
            return wrap(value, `${path}${key}.`);
          return value;
        },
      });
    const base = window.api as unknown as Record<string, unknown>;
    Object.defineProperty(window, 'api', {
      value: wrap({ ...base, ...extra }, ''),
      configurable: true,
      writable: true,
    });
  }

  const resolved = (): Promise<undefined> => Promise.resolve(undefined);
  const hostBridge = {
    savePreferences: resolved,
    github: {
      setForegroundWorktree: resolved,
      requestFastRefresh: resolved,
    },
  };

  function pairedFake(): FakePairedComputersApi {
    return makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
  }

  // The computer is paired with this one: only then does its task open.
  const MAC_HOST = {
    deviceId: MAC,
    name: 'Mac',
    platform: 'darwin' as const,
    pairedAt: '2026-11-26T00:00:00.000Z',
    online: true,
    connection: 'connected' as const,
    error: null,
    ended: false,
    update: null,
  };
  const pairedWithMac = {
    ...defaultRemoteControlState(),
    available: true,
    signedIn: true,
    relayStatus: 'connected' as const,
    hosts: [MAC_HOST],
  };
  beforeEach(() => {
    useRemoteControlStore.setState({ hydrated: true, state: pairedWithMac });
    setPairedAccountUnconfirmed(false);
  });

  async function settle(done: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 40 && !done(); attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    }
    if (!done()) throw new Error('settle: the condition never held');
  }

  afterEach(async () => {
    setPairedAccountUnconfirmed(false);
    useChatStore.setState({
      selectedWorktree: null,
      pairedChatSelection: null,
    });
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    closePairedComputerChats();
    clearPairedComputerConnectionState();
    clearPairedComputerModelCatalog();
    localCallsWithPairedIds.length = 0;
    localCalls.length = 0;
    localChatGetStateCalls.length = 0;
    useRemoteControlStore.setState({
      hydrated: false,
      state: defaultRemoteControlState(),
    });
    await setOneWindowSwitchForTest(false, undefined);
    useChatStore.setState({
      pendingApprovals: {},
      pendingQuestions: {},
      worktreeChats: {},
    });
  });

  it("names where a held remote row can be sent: Run now here, disabled with its reason on a paired computer's chat (CAN-7947)", () => {
    const held = (turnPhase: 'idle' | 'foreground'): QueuedChatMessage => ({
      text: 'Queued from the phone',
      hostQueueEntryId: 'held-1',
      origin: 'desktop',
      waitingReason: 'remote_held',
      heldRemoteSenderLabel: 'Studio Mac',
      turnPhase,
    });
    const forced: string[] = [];
    function HeldRow(props: {
      readonly projectId: string;
      readonly message: QueuedChatMessage;
    }): JSX.Element {
      return createElement(QueuedMessageCompactRow, {
        message: props.message,
        index: 0,
        canForce: true,
        onForce: () => forced.push(props.projectId),
        forceKind: queuedRowForceAction(props.message, 'idle'),
        heldOn: useQueuedHeldOn(props.projectId),
      });
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const action = (kind: string): HTMLElement | null =>
      container.querySelector(`[data-testid="queued-message-${kind}"]`);
    try {
      // This computer holds it: it says so, and an idle chat offers Run now.
      act(() => {
        root.render(
          createElement(HeldRow, {
            projectId: 'proj-1',
            message: held('idle'),
          }),
        );
      });
      expect(container.textContent).toContain(
        'Sent from Studio Mac before a restart. Send it from here, or delete it.',
      );
      expect(action('retry')).toBeNull();
      expect(action('run-now')?.textContent).toBe('Run now');
      act(() => action('run-now')?.click());
      expect(forced).toEqual(['proj-1']);
      // During a turn, sending it interrupts that turn.
      act(() => {
        root.render(
          createElement(HeldRow, {
            projectId: 'proj-1',
            message: held('foreground'),
          }),
        );
      });
      expect(action('run-now')).toBeNull();
      expect(action('interrupt')?.textContent).toBe('Interrupt');

      // A paired computer's chat: only that computer can send it, named from
      // this computer's own pairing record.
      forced.length = 0;
      for (const turnPhase of ['idle', 'foreground'] as const) {
        act(() => {
          root.render(
            createElement(HeldRow, {
              projectId: qMac('proj-1'),
              message: held(turnPhase),
            }),
          );
        });
        expect(container.textContent).toContain(
          'Sent from Studio Mac before a restart. Send it from Mac, or delete it.',
        );
        const runNow = action('run-now');
        expect(runNow?.getAttribute('aria-disabled')).toBe('true');
        expect(runNow?.hasAttribute('aria-description')).toBe(false);
        // Read from a replay-blocked element: the reason names a computer.
        const runNowReason = document.getElementById(
          runNow?.getAttribute('aria-describedby') ?? '',
        );
        expect(runNowReason?.textContent).toBe(
          'Send it from Mac, or delete it.',
        );
        expect(runNowReason?.className).toContain(REPLAY_BLOCK_CLASS);
        act(() => runNow?.click());
        expect(forced).toEqual([]);
      }
      // With no name on record, the generic place.
      act(() => {
        useRemoteControlStore.setState({
          state: { ...pairedWithMac, hosts: [{ ...MAC_HOST, name: '' }] },
        });
      });
      expect(container.textContent).toContain(
        'Send it from the computer it’s queued on, or delete it.',
      );

      // The shared bubble the web mounts: its footer Run now is disabled with
      // the same reason, even with a send handler.
      act(() => {
        root.render(
          createElement(SharedQueuedMessageBubble, {
            message: { id: 'held-1', ...held('idle') },
            onRunNow: () => forced.push('bubble'),
            heldOn: { hostLabel: 'Office iMac' },
          }),
        );
      });
      expect(container.textContent).toContain(
        'Sent from Studio Mac before a restart. Send it from Office iMac, or delete it.',
      );
      const footerRunNow = action('run-now');
      expect(footerRunNow?.getAttribute('aria-disabled')).toBe('true');
      expect(footerRunNow?.hasAttribute('aria-description')).toBe(false);
      // Read from a replay-blocked element: the reason names a computer.
      const footerRunNowReason = document.getElementById(
        footerRunNow?.getAttribute('aria-describedby') ?? '',
      );
      expect(footerRunNowReason?.textContent).toBe(
        'Send it from Office iMac, or delete it.',
      );
      expect(footerRunNowReason?.className).toContain(REPLAY_BLOCK_CLASS);
      act(() => footerRunNow?.click());
      expect(forced).toEqual([]);

      // The drawer's menu portals outside the row's blocked spans, so its
      // reason doesn't name the computer.
      act(() => {
        root.render(
          createElement(QueuedMessageCompactRow, {
            message: held('idle'),
            index: 0,
            canForce: true,
            onForce: () => forced.push('drawer'),
            forceKind: 'run-now',
            heldOn: { hostLabel: 'Office iMac' },
            surface: 'drawer',
          }),
        );
      });
      // No Run now button is drawn in the drawer row, so no hidden reason is
      // left for a screen reader, and the clipped name is reachable by
      // keyboard through the focusable reason.
      expect(
        [...container.querySelectorAll('.sr-only')].map((el) => el.textContent),
      ).not.toContainEqual(expect.stringContaining('Send it from'));
      expect(
        container
          .querySelector('[data-testid="queued-message-waiting-reason"]')
          ?.getAttribute('tabindex'),
      ).toBe('0');
      act(() =>
        document
          .querySelector<HTMLElement>('[data-testid="queued-message-more"]')
          ?.click(),
      );
      const described = [...document.querySelectorAll('[aria-description]')];
      expect(described.length).toBeGreaterThan(0);
      expect(
        described.map((element) => element.getAttribute('aria-description')),
      ).not.toContainEqual(expect.stringContaining('Office iMac'));
      expect(
        document
          .querySelector('[data-testid="queued-message-run-now"]')
          ?.getAttribute('aria-description'),
      ).toBe('Send it from the computer it’s queued on, or delete it.');

      // The web host's drawer (ChatPanel) renders the shared row with the
      // reason the same helper gives its drawer surface (CAN-8684).
      act(() => {
        root.render(
          createElement(SharedQueuedMessageRow, {
            text: 'Queued from the phone',
            surface: 'drawer',
            forceKind: 'run-now',
            interruptUnavailableReason: queuedMessageHeldElsewhereReason(
              'remote_held',
              { hostLabel: 'Office iMac' },
              'drawer',
            ),
            onDelete: () => undefined,
          }),
        );
      });
      act(() =>
        document
          .querySelector<HTMLElement>('[data-testid="queued-message-more"]')
          ?.click(),
      );
      expect(
        [...document.querySelectorAll('[aria-description]')].map((element) =>
          element.getAttribute('aria-description'),
        ),
      ).not.toContainEqual(expect.stringContaining('Office iMac'));
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('opens a paired task as its own selection, never the local one, and closes it when the switch goes off', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const local = { projectId: 'storefront', worktreeId: 'csv-export' };
    useChatStore.setState({ selectedWorktree: local });

    // Only a task whose ids are both one paired computer's opens.
    expect(
      canNavigateToWorktreeFromSidebarItems(
        [],
        qMac('proj-1'),
        qMac('wt-1'),
        true,
      ),
    ).toBe(true);
    expect(
      canNavigateToWorktreeFromSidebarItems(
        [],
        qMac('proj-1'),
        qLinux('wt-1'),
        true,
      ),
    ).toBe(false);
    expect(
      canNavigateToWorktreeFromSidebarItems(
        [],
        'storefront',
        qMac('wt-1'),
        true,
      ),
    ).toBe(false);
    useChatStore.getState().selectWorktree('storefront', qMac('wt-1'));
    useChatStore.getState().openPairedChat(qMac('proj-1'), qLinux('wt-1'));
    useChatStore.getState().openPairedChat('storefront', qMac('wt-1'));
    expect(useChatStore.getState().selectedWorktree).toBe(local);
    expect(useChatStore.getState().pairedChatSelection).toBeNull();

    // A selection that names a paired task, from any caller, opens it as
    // the paired chat, read through that computer only.
    useChatStore.getState().selectWorktree(qMac('proj-1'), qMac('wt-1'));
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    const opened = useChatStore.getState();
    expect(opened.selectedWorktree).toBeNull();
    expect(opened.pairedChatSelection).toEqual({
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
    });
    expect(activeChatSelection(opened)).toEqual(opened.pairedChatSelection);
    expect(opened.worktreeChats[key]?.activeTabId).toBe(qMac('chat-1'));
    expect(
      fake.invokes.some(
        (call) => call.deviceId === MAC && call.channel === 'chat:get-state',
      ),
    ).toBe(true);
    // Leaving the local task told main nothing of the paired one.
    expect(
      localCalls.filter((call) => call.path === 'github.setForegroundWorktree'),
    ).toEqual([
      {
        path: 'github.setForegroundWorktree',
        args: [{ projectId: null, worktreeId: null }],
      },
    ]);
    expect(localChatGetStateCalls).toEqual([]);
    expect(localCallsWithPairedIds).toEqual([]);

    // Selecting a local task closes it.
    useChatStore.getState().selectWorktree(local.projectId, local.worktreeId, {
      deferTabLoad: true,
    });
    expect(useChatStore.getState().pairedChatSelection).toBeNull();

    // Turning the switch off closes an open one, and nothing opens while
    // it is off.
    useChatStore.setState({ selectedWorktree: null });
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    expect(useChatStore.getState().pairedChatSelection).not.toBeNull();
    await act(async () => {
      await setOneWindowSwitchForTest(false, fake.api);
    });
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("releases a held row only on a Run now press: the queue's own drain after a local edit carries no release (CAN-7947)", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const forces: Record<string, unknown>[] = [];
    let refuse = false;
    const unsubscribe = (): (() => void) => (): void => undefined;
    const base = window.api as unknown as {
      readonly chat: Record<string, unknown>;
    };
    guardLocalBridge({
      ...hostBridge,
      claudeTerminal: { getState: (): Promise<null> => Promise.resolve(null) },
      chat: {
        ...base.chat,
        getState: (): Promise<ChatStateSnapshot> =>
          Promise.resolve(makeWireSnapshot()),
        onStateChanged: unsubscribe,
        onChatEvent: unsubscribe,
        onChatQueueUpdated: unsubscribe,
        forceQueuedMessage: (
          request: Record<string, unknown>,
        ): Promise<void> => {
          forces.push(request);
          return refuse
            ? Promise.reject(
                new Error(
                  "Error invoking remote method 'chat:queue-force': Error: This message changed or can’t be sent yet. Check it, then try Run now again.",
                ),
              )
            : Promise.resolve();
        },
      },
    });
    const local = { projectId: 'proj-1', worktreeId: 'wt-1' };
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(local.projectId, local.worktreeId);
    useChatStore.setState((state) => {
      const chats = state.worktreeChats['proj-1/wt-1'];
      if (!chats) return state;
      return {
        selectedWorktree: local,
        pairedChatSelection: null,
        worktreeChats: {
          ...state.worktreeChats,
          'proj-1/wt-1': {
            ...chats,
            tabs: chats.tabs.map((tab) => ({
              ...tab,
              status: 'idle' as const,
              queuedMessages: [
                {
                  id: 'held-1',
                  text: 'Queued from the phone',
                  hostQueueEntryId: 'entry-held',
                  hostQueueRevision: 2,
                  waitingReason: 'remote_held' as const,
                },
                {
                  id: 'plain-1',
                  text: 'Queued here',
                  hostQueueEntryId: 'entry-plain',
                },
              ],
            })),
          },
        },
      };
    });
    // Closing an edit on an idle chat drains index 0, with no press behind it.
    await useChatStore.getState().setEditingQueuedMessage(null);
    await Promise.resolve();
    expect(forces).toEqual([
      expect.objectContaining({ entryId: 'entry-held' }),
    ]);
    expect(forces[0]).not.toHaveProperty('releaseHold');
    // A Run now press on the held row carries the release, at the revision
    // shown; the same press on an ordinary row carries none.
    forces.length = 0;
    const press = (index: number): void =>
      useChatStore
        .getState()
        .forceQueuedMessage(
          index,
          { ...local, chatId: 'chat-1' },
          { releaseHold: true },
        );
    press(0);
    press(1);
    await Promise.resolve();
    expect(forces).toEqual([
      expect.objectContaining({
        entryId: 'entry-held',
        releaseHold: true,
        entryRevision: 2,
      }),
      expect.objectContaining({ entryId: 'entry-plain' }),
    ]);
    expect(forces[1]).not.toHaveProperty('releaseHold');
    // A refused press on the held row says why; a refused drain stays quiet.
    const toast = jest.spyOn(useGitHubStore.getState(), 'addToast');
    try {
      refuse = true;
      await useChatStore.getState().setEditingQueuedMessage(null);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(toast).not.toHaveBeenCalled();
      press(0);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(toast).toHaveBeenCalledWith(
        'This message changed or can’t be sent yet. Check it, then try Run now again.',
        'info',
        expect.anything(),
        expect.anything(),
      );
    } finally {
      refuse = false;
      toast.mockRestore();
    }
    useChatStore.getState().releaseChatScopeRevisioned('proj-1', 'wt-1');
  });

  it('keeps a local task on its own path: sends and queue edits without a target reach this computer with its ids', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const localSends: unknown[] = [];
    const editLocks: unknown[] = [];
    const unsubscribe = (): (() => void) => (): void => undefined;
    const base = window.api as unknown as {
      readonly chat: Record<string, unknown>;
    };
    guardLocalBridge({
      ...hostBridge,
      claudeTerminal: { getState: (): Promise<null> => Promise.resolve(null) },
      chat: {
        ...base.chat,
        getState: (): Promise<ChatStateSnapshot> =>
          Promise.resolve(makeWireSnapshot()),
        onStateChanged: unsubscribe,
        onChatEvent: unsubscribe,
        onChatQueueUpdated: unsubscribe,
        sendMessage: (request: unknown): Promise<object> => {
          localSends.push(request);
          return Promise.resolve({});
        },
        setQueuedMessageEditLock: (request: unknown): Promise<void> => {
          editLocks.push(request);
          return Promise.resolve();
        },
      },
    });
    // A paired chat opened and closed before leaves nothing behind.
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    const local = { projectId: 'proj-1', worktreeId: 'wt-1' };
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(local.projectId, local.worktreeId);
    useChatStore.setState({
      selectedWorktree: local,
      pairedChatSelection: null,
    });
    expect(activeChatSelection(useChatStore.getState())).toBe(local);

    await useChatStore.getState().sendMessage('Hello local');
    expect(localSends).toEqual([
      expect.objectContaining({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
      }),
    ]);
    expect(JSON.stringify(localSends)).toContain('Hello local');

    const key = 'proj-1/wt-1';
    useChatStore.setState((state) => {
      const chats = state.worktreeChats[key];
      if (!chats) return state;
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: {
            ...chats,
            tabs: chats.tabs.map((tab) => ({
              ...tab,
              status: 'streaming' as const,
              queuedMessages: [
                { id: 'q-1', text: 'Later', hostQueueEntryId: 'entry-1' },
              ],
            })),
          },
        },
      };
    });
    await useChatStore.getState().setEditingQueuedMessage(0);
    expect(editLocks).toEqual([
      {
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        entryId: 'entry-1',
        locked: true,
      },
    ]);
    expect(
      fake.invokes.filter(
        (call) =>
          call.channel === 'chat:command' ||
          call.channel === 'chat:queue-edit-lock',
      ),
    ).toEqual([]);
    expect(localCallsWithPairedIds).toEqual([]);
    useChatStore.getState().releaseChatScopeRevisioned('proj-1', 'wt-1');
  });

  it("keeps a paired task off this computer's browser state, reconciles its grid, and keeps its names out of session replay", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge({
      ...hostBridge,
      browser: {
        loadWorktreeState: (): Promise<unknown> =>
          Promise.resolve({ status: 'missing', state: null }),
        create: (): Promise<never> =>
          Promise.reject(new Error('Local browser.create was called')),
      },
    });
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    // Its chat tabs reconcile into the grid as the selected task's do.
    expect(getChatPanelSyncOwnerKeys()).toContain(key);
    // Main keeps no browser state for it, so the grid's browser restore
    // asks main nothing.
    await useBrowserStore
      .getState()
      .hydrateWorktree(qMac('proj-1'), qMac('wt-1'));
    expect(
      useBrowserStore.getState().openBrowser(qMac('proj-1'), qMac('wt-1')),
    ).toBeNull();
    await expect(
      useBrowserStore.getState().createBrowser(qMac('proj-1'), qMac('wt-1')),
    ).rejects.toMatchObject({ code: 'capability_unavailable' });
    expect(localCallsWithPairedIds).toEqual([]);

    // The bar names the branch and the computer, each masked for session
    // replay on the element that carries its title.
    pairedSidebarStore.setState({
      computers: new Map([
        [
          MAC,
          {
            deviceId: MAC,
            name: "Sam's Mac",
            status: 'connected',
            structure: {
              workspaces: [],
              tasks: [
                {
                  localId: 'wt-1',
                  workspaceLocalId: 'proj-1',
                  branch: 'acme/fix',
                },
              ],
            },
            live: new Map(),
            toolApprovals: new Set(),
            update: null,
            organize: false,
            organizeGroups: false,
          },
        ],
      ]),
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: createElement(PairedWorktreeTopBar, {
              projectId: qMac('proj-1'),
              worktreeId: qMac('wt-1'),
            }),
          }),
        );
      });
      // The branch is masked; the computer name, which often holds its
      // owner's name, is blocked.
      for (const [text, replayClass] of [
        ['acme/fix', REPLAY_MASK_CLASS],
        ["Sam's Mac", REPLAY_BLOCK_CLASS],
      ] as const) {
        const element = host.querySelector(`[title="${text}"]`);
        expect(element?.textContent).toBe(text);
        expect(element?.closest(`.${replayClass}`)).toBe(element);
      }
      // So is the computer marker before it, and its tooltip, which opens on
      // hover in a portal outside the bar.
      const marker = host.querySelector<HTMLElement>(
        '[data-testid="paired-worktree-top-computer-marker"]',
      );
      expect(marker?.closest(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
      await act(async () => {
        marker?.dispatchEvent(
          new MouseEvent('mouseover', {
            bubbles: true,
            relatedTarget: document.body,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      const tooltipNames = Array.from(
        document.body.querySelectorAll('*'),
      ).filter(
        (node) =>
          node.childElementCount === 0 &&
          node.textContent?.includes("Sam's Mac") === true &&
          !host.contains(node),
      );
      expect(tooltipNames.length).toBeGreaterThan(0);
      for (const node of tooltipNames)
        expect(node.closest(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      pairedSidebarStore.setState({ computers: new Map() });
    }
  });

  it('closes the open paired chat and drops its transcript at sign-out, refuses paired links while the switch is off, and counts the open chat as on screen for notifications', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const disposeVisible = initializeVisibleContextSync();
    const signedIn = pairedWithMac;
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      // A finished turn in the open paired chat is in view, as one in the
      // selected task is: no OS notification for it.
      expect(isWorktreeKeyVisible(key)).toBe(true);

      // Signing out leaves nothing of the other computer's chat to show,
      // Back included.
      useRemoteControlStore.setState({
        state: { ...signedIn, signedIn: false, relayStatus: 'stopped' },
      });
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      expect(isWorktreeKeyVisible(key)).toBe(false);

      // A paired link opens nothing while the one-window switch is off.
      await setOneWindowSwitchForTest(false, fake.api);
      expect(
        canNavigateToWorktreeFromSidebarItems(
          [],
          qMac('proj-1'),
          qMac('wt-1'),
          true,
        ),
      ).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useNavigationStore.setState({ activePage: previousPage });
      disposeVisible();
      useRemoteControlStore.setState({
        hydrated: false,
        state: defaultRemoteControlState(),
      });
    }
  });

  it("drops the open paired chat when another account signs in on the same device, and never reopens an unpaired computer's chat", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const open = async (): Promise<void> => {
      // After a switch, paired tasks open once the new account is read.
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(useChatStore.getState().pairedChatSelection).not.toBeNull();
    };

    // Another account, same sign-in state and device: the cloud account
    // notice is the only signal.
    await open();
    announceCanopyCloudAccountChanged('identity');
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    // A refresh of the same account keeps it open.
    await open();
    announceCanopyCloudAccountChanged('same-account-refresh');
    expect(useChatStore.getState().pairedChatSelection).not.toBeNull();

    // Unpairing drops its chats, and nothing (a link, Back) opens it again.
    useRemoteControlStore.setState({
      state: { ...pairedWithMac, hosts: [] },
    });
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    expect(
      canNavigateToWorktreeFromSidebarItems(
        [],
        qMac('proj-1'),
        qMac('wt-1'),
        true,
      ),
    ).toBe(false);
    useChatStore.getState().selectWorktree(qMac('proj-1'), qMac('wt-1'));
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("empties a paired chat's render stores once its computer is unpaired, because the chat store drops its chats (CAN-8307)", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const chatId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (!chatId) throw new Error('No paired tab');
    const chatTab = chatRenderStores.chatTab(key, chatId);
    const tabStrip = chatRenderStores.tabStrip(key);
    const stripTab = chatRenderStores.stripTabById(chatId);
    // Rendered: each has a subscriber, as a mounted component does.
    const unsubscribe = [chatTab, tabStrip, stripTab].map((store) =>
      store.subscribe(() => undefined),
    );
    try {
      await settle(() => chatTab.getState().tab !== undefined);
      expect(tabStrip.getState().length).toBeGreaterThan(0);
      expect(stripTab.getState()).toBeDefined();
      useRemoteControlStore.setState({
        state: { ...pairedWithMac, hosts: [] },
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(chatTab.getState().tab).toBeUndefined();
      expect(tabStrip.getState()).toEqual([]);
      expect(stripTab.getState()).toBeUndefined();
    } finally {
      for (const stop of unsubscribe) stop();
    }
  });

  it("clears a paired chat's toast, notification history entry and pending OS notification, and closes its shown banner but never a local chat's, when another account signs in or its computer is unpaired", async () => {
    const categories = {
      chat: true,
      script: true,
      hook: true,
      gitCommit: true,
      gitPush: true,
      prCreate: true,
      pipeline: true,
      terminal: true,
      runComment: true,
      activation: true,
    };
    refreshInAppNotificationPrefs({ enabled: true, categories });
    refreshOsNotificationPrefs({
      enabled: true,
      skipWhenFocused: false,
      defaultSound: 'System',
      categories,
      categorySounds: {
        chat: 'Default',
        script: 'Default',
        hook: 'Default',
        gitCommit: 'Default',
        gitPush: 'Default',
        prCreate: 'Default',
        pipeline: 'Default',
        terminal: 'Default',
        runComment: 'Default',
        activation: 'Default',
      },
    });
    const banners: string[] = [];
    const localBanners: string[] = [];
    // Banners shown flagged to close on paired teardown, and those closed.
    const flagged: string[] = [];
    const closedBanners: string[] = [];
    const bannerClicks: ((event: OsNotificationClickEvent) => void)[] = [];
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    let showingLocal = false;
    guardLocalBridge({
      ...hostBridge,
      showOsNotification: (request: {
        readonly id: string;
        readonly closeOnTeardown?: true;
      }): Promise<{ shown: boolean }> => {
        (showingLocal ? localBanners : banners).push(request.id);
        if (request.closeOnTeardown) flagged.push(request.id);
        return Promise.resolve({ shown: true });
      },
      closeOsNotifications: (ids: readonly string[]): Promise<void> => {
        closedBanners.push(...ids);
        return Promise.resolve();
      },
      onOsNotificationClicked: (
        listener: (event: OsNotificationClickEvent) => void,
      ): (() => void) => {
        bannerClicks.push(listener);
        return () => undefined;
      },
      onOsNotificationClosed: (): (() => void) => () => undefined,
    });
    const reply = 'the earlier account reply';
    const raise = (): void => {
      // The reply as the chat's events record it for later toasts.
      recordUnreadChatAgentResponsePreview(
        qMac('proj-1'),
        qMac('wt-1'),
        qMac('chat-1'),
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: reply }] },
        },
      );
      act(() => {
        showUnreadChatToast({
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: qMac('chat-1'),
          chatTitle: 'Remote chat',
          reason: 'activity',
          agentResponsePreview: reply,
        });
      });
    };
    const shows = (): {
      readonly stack: boolean;
      readonly history: boolean;
      readonly preview: boolean;
    } => ({
      stack: toastStack
        .getSnapshot()
        .some((toast) => toast.meta?.chatId === qMac('chat-1')),
      history: useToastStore
        .getState()
        .notifications.some((toast) => toast.meta?.chatId === qMac('chat-1')),
      preview:
        getRecordedUnreadChatAgentResponsePreview(
          qMac('proj-1'),
          qMac('wt-1'),
          qMac('chat-1'),
        ) !== undefined,
    });
    // A local chat's banner in the same window: never flagged, never closed.
    const raiseLocal = (): void => {
      showingLocal = true;
      act(() => {
        showUnreadChatToast({
          projectId: 'proj-local',
          worktreeId: 'wt-local',
          chatId: 'chat-local',
          chatTitle: 'Local chat',
          reason: 'activity',
          agentResponsePreview: 'the local reply',
        });
      });
      showingLocal = false;
    };
    const clickBanners = async (): Promise<void> => {
      await act(async () => {
        for (const id of banners)
          for (const listener of bannerClicks) listener({ id });
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    };
    try {
      await resetAccountBaseline();
      raise();
      raiseLocal();
      expect(shows()).toEqual({
        stack: true,
        history: true,
        preview: true,
      });
      expect(banners).toHaveLength(1);
      expect(localBanners).toHaveLength(1);
      // Only the paired chat's banner is flagged.
      expect(flagged).toEqual(banners);

      // Another account signs in: none of it shows, and the banner opens
      // nothing.
      act(() => {
        announceCanopyCloudAccountChanged('identity');
      });
      expect(shows()).toEqual({
        stack: false,
        history: false,
        preview: false,
      });
      const reads = fake.invokes.length;
      await clickBanners();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(fake.invokes).toHaveLength(reads);
      // Its banner already shown leaves the OS notification center, closed by
      // its own id through api.closeOsNotifications (CAN-8306). The local
      // chat's banner stays.
      expect(closedBanners).toEqual(banners);

      // The same once the computer is unpaired.
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      banners.length = 0;
      raise();
      expect(shows()).toEqual({
        stack: true,
        history: true,
        preview: true,
      });
      act(() => {
        useRemoteControlStore.setState({
          state: { ...pairedWithMac, hosts: [] },
        });
      });
      expect(shows()).toEqual({
        stack: false,
        history: false,
        preview: false,
      });
      await clickBanners();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(localCallsWithPairedIds).toEqual([]);
      expect(banners).toHaveLength(1);
      expect(closedBanners.slice(-1)).toEqual(banners);
      expect(closedBanners).not.toContain(localBanners[0]);
    } finally {
      resetToastStack();
      useToastStore.setState({ notifications: [] });
      refreshInAppNotificationPrefs({ enabled: false, categories });
    }
  });

  it("closes an open notification dialog quoting a paired chat's reply when another account signs in", async () => {
    const categories = {
      chat: true,
      script: true,
      hook: true,
      gitCommit: true,
      gitPush: true,
      prCreate: true,
      pipeline: true,
      terminal: true,
      runComment: true,
      activation: true,
    };
    refreshInAppNotificationPrefs({ enabled: true, categories });
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(createElement(ToastContainer));
    });
    // Long enough that its card cuts it off, so the card opens it in full.
    const reply = `the earlier account reply ${'that runs on past the card '.repeat(8)}`;
    const dialogOpen = (): boolean =>
      document.getElementById('toast-detail-modal-title') !== null;
    try {
      await resetAccountBaseline();
      act(() => {
        showUnreadChatToast({
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: qMac('chat-1'),
          chatTitle: 'Remote chat',
          reason: 'activity',
          agentResponsePreview: reply.trim(),
        });
      });
      // With One Window off the task can't open here, so the card opens its
      // message in the dialog instead.
      await setOneWindowSwitchForTest(false, fake.api);
      // The card reads where it leads when it renders (CAN-8326).
      act(() => {
        root.render(createElement(ToastContainer, { key: 'after-switch-off' }));
      });
      act(() => {
        document.querySelector<HTMLElement>('[data-toast-id] > *')?.click();
      });
      expect(dialogOpen()).toBe(true);
      expect(document.body.textContent).toContain(reply.trim());

      act(() => {
        announceCanopyCloudAccountChanged('identity');
      });
      expect(dialogOpen()).toBe(false);
      expect(document.body.textContent).not.toContain(
        'the earlier account reply',
      );
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
      resetToastStack();
      useToastStore.setState({ notifications: [] });
      refreshInAppNotificationPrefs({ enabled: false, categories });
    }
  });

  it("sets up an empty paired task's panel layout with the Start Page on, sending no paired id to this computer", async () => {
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state')
          return makeWireSnapshot({ messages: [] });
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge({
      ...hostBridge,
      resolveProjectStartPage: (): Promise<null> => Promise.resolve(null),
    });
    const previousFlags = useFeatureFlagsStore.getState().isEnabled;
    useFeatureFlagsStore.setState({
      isEnabled: (key) =>
        key === CLIENT_FEATURE_FLAGS.canopyDesktopStartPage.key ||
        previousFlags(key),
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    try {
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      // The grid's own setup, as it runs once the task's chats are in.
      await act(async () => {
        await ensureWorktreePanelLayout(key);
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(usePanelLayoutStore.getState().layouts[key]).toBeDefined();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useFeatureFlagsStore.setState({ isEnabled: previousFlags });
    }
  });

  it('never installs a first read that was in flight when the account changed', async () => {
    let resolveFirstRead: ((snapshot: ChatStateSnapshot) => void) | undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state')
          return new Promise<ChatStateSnapshot>((resolve) => {
            resolveFirstRead = resolve;
          });
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => resolveFirstRead !== undefined);
    // The first read is on its way to the paired computer and unanswered.
    expect(
      fake.invokes.filter(
        (call) => call.deviceId === MAC && call.channel === 'chat:get-state',
      ),
    ).toHaveLength(1);
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();

    // Another account signs in while the first read is still out.
    announceCanopyCloudAccountChanged('identity');
    if (resolveFirstRead === undefined)
      throw new Error('the first read never started');
    resolveFirstRead(makeWireSnapshot());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('leaves nothing tracked from a first read that fails after the account changed', async () => {
    let failFirstRead: ((error: Error) => void) | undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state')
          return new Promise<ChatStateSnapshot>((_resolve, reject) => {
            failFirstRead = reject;
          });
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const reads = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => failFirstRead !== undefined);
    expect(reads()).toBe(1);

    // Another account signs in, then the old read fails.
    announceCanopyCloudAccountChanged('identity');
    if (failFirstRead === undefined)
      throw new Error('the first read never started');
    failFirstRead(new Error('the paired computer went away'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();

    // Turning the switch off and on reads only what this account tracks.
    await setOneWindowSwitchForTest(false, fake.api);
    await setOneWindowSwitchForTest(true, fake.api);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads()).toBe(1);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('opens nothing from Back or an old link once this computer signed out', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const stopTracking = initNavigationHistoryTracking();
    try {
      const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      // Leave the paired chat, so Back would return to it.
      useChatStore.getState().deselectWorktree();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(useNavigationHistoryStore.getState().canGoBack).toBe(true);

      // Signed out, with the computer still listed as paired.
      useRemoteControlStore.setState({
        state: { ...pairedWithMac, signedIn: false, relayStatus: 'stopped' },
      });
      expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
      useNavigationHistoryStore.getState().goBack();
      useChatStore.getState().selectWorktree(qMac('proj-1'), qMac('wt-1'));
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useChatStore.getState().selectedWorktree).toBeNull();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopTracking();
      useNavigationHistoryStore.getState().reset();
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it("asks this computer's observability and live tasks nothing about a paired task's running process", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const bridgeCalls: string[] = [];
    const record =
      (name: string) =>
      (...args: unknown[]): Promise<unknown> => {
        bridgeCalls.push(`${name} ${JSON.stringify(args)}`);
        return Promise.resolve({ entries: [] });
      };
    guardLocalBridge({
      ...hostBridge,
      observability: {
        loadHistory: record('observability.loadHistory'),
        loadTranscript: record('observability.loadTranscript'),
      },
      activity: { listLiveBgTasks: record('activity.listLiveBgTasks') },
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const running = {
      id: 'bg-1',
      chatId: qMac('chat-1'),
      toolUseId: 'tool-1',
      taskId: 'task-1',
      toolName: 'Bash',
      kind: 'bash' as const,
      description: 'npm run dev',
      status: 'running' as const,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      outputLines: [],
      canStop: false,
    };
    const previous = useActivityStore.getState().bgProcesses;
    useActivityStore.setState({
      bgProcesses: { ...previous, [key]: [running] },
    });
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      // Hydration rebuilds the task's activity: the process is seeded again
      // so the lookup has a running process to ask about.
      useActivityStore.setState((state) => ({
        bgProcesses: { ...state.bgProcesses, [key]: [running] },
      }));
      expect(useActivityStore.getState().bgProcesses[key]).toEqual([running]);
      await useActivityStore
        .getState()
        .resolveBackgroundProcesses(qMac('proj-1'), qMac('wt-1'), [
          qMac('chat-1'),
        ]);
      expect(bridgeCalls).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useActivityStore.setState({ bgProcesses: previous });
    }
  });

  it("never restores a paired task from Back once another account signed in, with this computer's sign-in and the paired computer unchanged", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const stopTracking = initNavigationHistoryTracking();
    try {
      const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.getState().deselectWorktree();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(useNavigationHistoryStore.getState().canGoBack).toBe(true);

      // Same sign-in, same paired computer, another account.
      announceCanopyCloudAccountChanged('identity');
      // Paired tasks open again once the new account is read.
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      useNavigationHistoryStore.getState().goBack();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopTracking();
      useNavigationHistoryStore.getState().reset();
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it('keeps local pop-out windows open across local, paired and local tasks', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const previousAux = usePanelWindowsStore.getState().auxWindows;
    usePanelWindowsStore.setState({
      auxWindows: {
        'aux-local': {
          auxWindowId: 'aux-local',
        } as unknown as (typeof previousAux)[string],
      },
    });
    mockAuxLifecycle.length = 0;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (projectId: string, worktreeId: string): void => {
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: createElement(WorktreePart, {
              projectId,
              worktreeId,
              viewModeReady: true,
            }),
          }),
        );
      });
    };
    try {
      render('storefront', 'csv-export');
      render(qMac('proj-1'), qMac('wt-1'));
      expect(host.querySelector('[data-paired-computer-task]')).not.toBeNull();
      render('storefront', 'csv-export');
      expect(mockAuxLifecycle).toEqual(['mount aux-local']);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      usePanelWindowsStore.setState({ auxWindows: previousAux });
    }
  });

  it('reads a paired task afresh after an account change while model defaults were still loading', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const loadDefaults = useChatStore.getState().ensureModelDefaultsLoaded;
    let finishDefaults: (() => void) | undefined;
    useChatStore.setState({
      ensureModelDefaultsLoaded: () =>
        new Promise((resolve) => {
          finishDefaults = (): void => {
            void loadDefaults().then(resolve);
          };
        }),
    });
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(() => finishDefaults !== undefined);
      announceCanopyCloudAccountChanged('identity');
      if (finishDefaults === undefined)
        throw new Error('model defaults never started loading');
      finishDefaults();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      expect(
        fake.invokes.filter((call) => call.channel === 'chat:get-state'),
      ).toEqual([]);
    } finally {
      useChatStore.setState({ ensureModelDefaultsLoaded: loadDefaults });
    }

    // Reopened under the new account: a fresh read, installed.
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    expect(
      fake.invokes.filter((call) => call.channel === 'chat:get-state'),
    ).toHaveLength(1);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("opens nothing from a paired chat's notification raised before another account signed in", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: 'chat-1',
    };
    const key = `${target.projectId}/${target.worktreeId}`;
    const reads = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
    try {
      const raisedBefore = getChatToastAttribution(target);

      // Same sign-in, same paired computer, another account.
      announceCanopyCloudAccountChanged('identity');
      // Paired tasks open again once the new account is read.
      await settle(() => canOpenPairedComputerTask(target.projectId));
      raisedBefore.onClick();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      expect(reads()).toBe(0);

      // One raised under the account now signed in opens the task.
      getChatToastAttribution(target).onClick();
      await settle(() => useChatStore.getState().pairedChatSelection !== null);
      expect(useChatStore.getState().pairedChatSelection).toEqual({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      });
      expect(reads()).toBe(1);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it("never hands a paired chat's unsent draft to the next account", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    const draft = (text: string): Descendant[] => [
      { type: 'paragraph', children: [{ text }] },
    ];
    useChatStore.getState().saveTabDraft(tabId, draft('saved before'));
    useChatStore.getState().scheduleTabDraftWrite(tabId, draft('still typing'));
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();

    // Same sign-in, same paired computer, another account.
    announceCanopyCloudAccountChanged('identity');
    // The composer closing on the chat saves once more.
    useChatStore.getState().saveTabDraft(tabId, draft('saved on close'));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, CHAT_DRAFT_WRITE_DELAY_MS + 50),
      );
    });
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();

    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("never hands an unloaded paired chat's draft in memory to the next account", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);
    // Another task is opened, and the paired one unloads as idle: its scope
    // is released and its chats dropped, while the draft stays in memory.
    act(() => {
      useChatStore.getState().deselectWorktree();
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
      useChatStore.setState((state) => {
        const worktreeChats = { ...state.worktreeChats };
        delete worktreeChats[key];
        return { worktreeChats };
      });
    });
    expect(useChatStore.getState().tabDrafts[tabId]).toBeDefined();

    // Same sign-in, same paired computer, another account.
    announceCanopyCloudAccountChanged('identity');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    expect(useChatStore.getState().tabDrafts[tabId]).toBeUndefined();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("shows a paired task's grid only once this account's read of its chats is in", async () => {
    let answerRead: ((snapshot: ChatStateSnapshot) => void) | undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state')
          return new Promise<ChatStateSnapshot>((resolve) => {
            answerRead = resolve;
          });
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: createElement(WorktreePart, {
              projectId: qMac('proj-1'),
              worktreeId: qMac('wt-1'),
              viewModeReady: true,
            }),
          }),
        );
      });
      await settle(() => answerRead !== undefined);
      // The read is out: no grid, so no stored chat title shows.
      expect(host.querySelector('[data-paired-computer-task]')).not.toBeNull();
      expect(host.querySelector('[data-testid="panel-grid"]')).toBeNull();

      if (answerRead === undefined) throw new Error('no read was sent');
      const answer = answerRead;
      await act(async () => {
        answer(makeWireSnapshot());
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(host.querySelector('[data-testid="panel-grid"]')).not.toBeNull();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('counts a local and a paired chat that finish behind Settings as unseen until Settings closes', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const disposeVisible = initializeVisibleContextSync();
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main', settingsOpen: false });
    const pairedKey = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const localKey = 'storefront/csv-export';
    const finish = (key: string, chatId: string): void => {
      const slash = key.indexOf('/');
      useChatStore.getState().handleChatEvent({
        projectId: key.slice(0, slash),
        worktreeId: key.slice(slash + 1),
        chatId,
        data: { type: 'result', is_error: false, result: 'Done' },
      });
    };
    const unread = (key: string, chatId: string): boolean =>
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === chatId)?.unread ===
      true;
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          (useChatStore.getState().worktreeChats[pairedKey]?.tabs.length ?? 0) >
          0,
      );
      const pairedChats = useChatStore.getState().worktreeChats[pairedKey];
      const pairedChat = pairedChats?.activeTabId;
      if (pairedChats === undefined || pairedChat == null)
        throw new Error('the paired task has no open chat');

      // In view, a finished turn is seen; behind Settings it is not.
      finish(pairedKey, pairedChat);
      expect(unread(pairedKey, pairedChat)).toBe(false);
      act(() => {
        useNavigationStore.setState({ settingsOpen: true });
      });
      expect(isWorktreeKeyVisible(pairedKey)).toBe(false);
      finish(pairedKey, pairedChat);
      expect(unread(pairedKey, pairedChat)).toBe(true);
      act(() => {
        useNavigationStore.setState({ settingsOpen: false });
      });
      expect(isWorktreeKeyVisible(pairedKey)).toBe(true);
      // Closing Settings shows the chat, which is then seen.
      expect(unread(pairedKey, pairedChat)).toBe(false);

      // The same for a task on this computer.
      useChatStore.setState((state) => ({
        selectedWorktree: { projectId: 'storefront', worktreeId: 'csv-export' },
        pairedChatSelection: null,
        worktreeChats: {
          ...state.worktreeChats,
          [localKey]: {
            ...pairedChats,
            tabs: pairedChats.tabs.map((tab) => ({
              ...tab,
              id: tab.id === pairedChat ? 'chat-local' : `${tab.id}-local`,
              unread: false,
            })),
            activeTabId: 'chat-local',
          },
        },
      }));
      finish(localKey, 'chat-local');
      expect(unread(localKey, 'chat-local')).toBe(false);
      act(() => {
        useNavigationStore.setState({ settingsOpen: true });
      });
      expect(isWorktreeKeyVisible(localKey)).toBe(false);
      finish(localKey, 'chat-local');
      expect(unread(localKey, 'chat-local')).toBe(true);
      act(() => {
        useNavigationStore.setState({ settingsOpen: false });
      });
      expect(unread(localKey, 'chat-local')).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      act(() => {
        useNavigationStore.setState({
          activePage: previousPage,
          settingsOpen: false,
        });
      });
      disposeVisible();
    }
  });

  // What window.api.loadCanopyCloudAccount answers for a signed-in account.
  const signedInAs =
    (id: string): (() => Promise<unknown>) =>
    (): Promise<unknown> =>
      Promise.resolve({
        read: 'ok',
        hasApiKey: true,
        account: { id, email: `${id}@example.test`, isGuest: false },
      });
  // An account notice that gives no reason: many fire while the same
  // account stays signed in.
  const announceUnexplained = (): void => {
    window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
  };
  // Test setup only: a confirmed sign-in makes the mocked account the one
  // this window compares against, whatever an earlier test left behind.
  const resetAccountBaseline = async (): Promise<void> => {
    // The account listener starts with the paired backend.
    pairedComputerChatBackend();
    announceCanopyCloudAccountChanged('identity');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  };

  it('keeps an open paired chat and its draft across a notice from the same account, and drops both for another', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    let account = 'acct-1';
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: (): Promise<unknown> => signedInAs(account)(),
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);

    announceUnexplained();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().pairedChatSelection).not.toBeNull();
    expect(useChatStore.getState().worktreeChats[key]).toBeDefined();
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();

    // The same kind of notice once another account is signed in.
    account = 'acct-2';
    announceUnexplained();
    await settle(() => useChatStore.getState().pairedChatSelection === null);
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("closes the open paired chat before the account is read when main's account changes, keeps its chats and draft for the same account, and drops them for another", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    let account = 'acct-1';
    let push: (() => void) | undefined;
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: (): Promise<unknown> => signedInAs(account)(),
      // Main's account-change push (CAN-8160), relayed as in main.tsx.
      onCanopyCloudAccountChanged: (callback: () => void): (() => void) => {
        push = callback;
        return (): void => {
          push = undefined;
        };
      },
    });
    const stopFollowing = followMainProcessAccountChanges(() => true);
    const sendPush = (): void => {
      if (push === undefined) throw new Error("main's push was never followed");
      push();
    };
    try {
      const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
      );
      const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
      if (tabId === undefined) throw new Error('the paired task has no chat');
      useChatStore
        .getState()
        .saveTabDraft(tabId, [
          { type: 'paragraph', children: [{ text: 'half typed' }] },
        ]);

      // App Advisor saves a new key for the same account. The open view
      // closes at once, before the account is read; its chats and draft stay.
      sendPush();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      expect(useChatStore.getState().worktreeChats[key]).toBeDefined();
      expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      expect(useChatStore.getState().pairedChatSelection).not.toBeNull();
      expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();

      // It saves another account's key. No renderer screen announces that;
      // main's push is the only signal. Nothing of the earlier account is on
      // screen while the account is read, and the read drops it all.
      account = 'acct-2';
      sendPush();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
      await settle(
        () => useChatStore.getState().getTabDraft(tabId) === undefined,
      );
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopFollowing();
    }
  });

  it('reads a paired chat again when its first read straddled a notice from the same account', async () => {
    let answerFirstRead: ((snapshot: ChatStateSnapshot) => void) | undefined;
    let readsSent = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          readsSent += 1;
          if (readsSent > 1) return makeWireSnapshot();
          return new Promise<ChatStateSnapshot>((resolve) => {
            answerFirstRead = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: signedInAs('acct-1'),
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => answerFirstRead !== undefined);

    announceUnexplained();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    if (answerFirstRead === undefined)
      throw new Error('the first read never started');
    // The first read lands after the notice: fenced, then read again.
    answerFirstRead(makeWireSnapshot());
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    expect(readsSent).toBe(2);
    expect(useChatStore.getState().pairedChatSelection).not.toBeNull();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('marks a reopened paired chat read when it is already on screen', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main', settingsOpen: false });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
      );
      const chats = useChatStore.getState().worktreeChats[key];
      const active = chats?.activeTabId;
      if (chats === undefined || active == null)
        throw new Error('the paired task has no open chat');
      // It finished while another task was open.
      useChatStore.setState((state) => ({
        pairedChatSelection: null,
        worktreeChats: {
          ...state.worktreeChats,
          [key]: {
            ...chats,
            tabs: chats.tabs.map((tab) =>
              tab.id === active ? { ...tab, unread: true } : tab,
            ),
          },
        },
      }));

      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          useChatStore
            .getState()
            .worktreeChats[key]?.tabs.find((tab) => tab.id === active)
            ?.unread !== true,
      );
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  // An account read this test answers when it chooses.
  function heldAccountReads(): {
    readonly load: () => Promise<unknown>;
    hold: () => void;
    answer: (id: string) => void;
    fail: () => void;
    account: string;
  } {
    let settle: ((value: unknown) => void) | undefined;
    let reject: ((error: Error) => void) | undefined;
    let held = false;
    let failing = false;
    const reads = {
      account: 'acct-1',
      load: (): Promise<unknown> => {
        if (failing) return Promise.reject(new Error('secure store busy'));
        if (!held) return signedInAs(reads.account)();
        return new Promise((resolve, rejectRead) => {
          settle = resolve;
          reject = rejectRead;
        });
      },
      hold: (): void => {
        held = true;
        failing = false;
      },
      answer: (id: string): void => {
        held = false;
        failing = false;
        reads.account = id;
        void signedInAs(id)().then((value) => settle?.(value));
      },
      fail: (): void => {
        failing = true;
        reject?.(new Error('secure store busy'));
      },
    };
    return reads;
  }

  async function heldFirstRead(): Promise<{
    readonly fake: FakePairedComputersApi;
    readonly reads: () => number;
    answer: () => void;
  }> {
    let answerFirst: ((snapshot: ChatStateSnapshot) => void) | undefined;
    let sent = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          sent += 1;
          if (sent > 1) return makeWireSnapshot();
          return new Promise<ChatStateSnapshot>((resolve) => {
            answerFirst = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    return {
      fake,
      reads: (): number => sent,
      answer: (): void => {
        if (answerFirst === undefined)
          throw new Error('the first read never started');
        answerFirst(makeWireSnapshot());
      },
    };
  }

  it("never shows a first read that straddled the same account's notice, then reads afresh", async () => {
    const first = await heldFirstRead();
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    let seenBeforeAnswer = false;
    let accountAnswered = false;
    const stop = useChatStore.subscribe((state) => {
      if (!accountAnswered && state.worktreeChats[key] !== undefined)
        seenBeforeAnswer = true;
    });
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(() => first.reads() === 1);
      account.hold();
      announceUnexplained();
      // The read lands while the account is still being read.
      first.answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
      accountAnswered = true;
      account.answer('acct-1');
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(seenBeforeAnswer).toBe(false);
      expect(first.reads()).toBe(2);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stop();
    }
  });

  it('never shows any subscriber a first read that straddled a switch to another account', async () => {
    const first = await heldFirstRead();
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    let seen = false;
    const stop = useChatStore.subscribe((state) => {
      if (state.worktreeChats[key] !== undefined) seen = true;
    });
    try {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(() => first.reads() === 1);
      account.hold();
      announceUnexplained();
      first.answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      account.answer('acct-2');
      await settle(() => useChatStore.getState().pairedChatSelection === null);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(seen).toBe(false);
      expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();
      expect(first.reads()).toBe(1);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stop();
    }
  });

  it('keeps paired drafts and blocks paired tasks while the account cannot be read', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);

    account.hold();
    announceUnexplained();
    account.fail();
    await settle(() => useChatStore.getState().pairedChatSelection === null);
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();
    expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    expect(useChatStore.getState().pairedChatSelection).toBeNull();

    // The same account reads conclusively again: paired tasks open.
    account.hold();
    announceUnexplained();
    account.answer('acct-1');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("keeps Back and an earlier notification working across the same account's notice", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: signedInAs('acct-1'),
    });
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const stopTracking = initNavigationHistoryTracking();
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: 'chat-1',
    };
    const key = `${target.projectId}/${target.worktreeId}`;
    try {
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      const raisedBefore = getChatToastAttribution(target);
      useChatStore.getState().deselectWorktree();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(useNavigationHistoryStore.getState().canGoBack).toBe(true);

      announceUnexplained();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      useNavigationHistoryStore.getState().goBack();
      expect(useChatStore.getState().pairedChatSelection).toEqual({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      });

      useChatStore.getState().deselectWorktree();
      raisedBefore.onClick();
      await settle(() => useChatStore.getState().pairedChatSelection !== null);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopTracking();
      useNavigationHistoryStore.getState().reset();
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it('keeps a paired task in history when Back is pressed during an account check, and opens it once the account is confirmed', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const stopTracking = initNavigationHistoryTracking();
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    try {
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.getState().deselectWorktree();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      const entries = useNavigationHistoryStore.getState().entries.length;

      // Back while the account is being checked: refused, entry kept.
      account.hold();
      announceUnexplained();
      await act(async () => {
        await Promise.resolve();
      });
      expect(useNavigationHistoryStore.getState().goBack()).toBe(false);
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useNavigationHistoryStore.getState().entries).toHaveLength(
        entries,
      );
      expect(useNavigationHistoryStore.getState().canGoBack).toBe(true);

      // The same account confirmed: Back opens it.
      account.answer('acct-1');
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      useNavigationHistoryStore.getState().goBack();
      expect(useChatStore.getState().pairedChatSelection).toEqual({
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
      });
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopTracking();
      useNavigationHistoryStore.getState().reset();
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it("reads the open paired chat again once its own reads settle, while another paired chat's read is still pending", async () => {
    let answerOpenFirst: ((snapshot: ChatStateSnapshot) => void) | undefined;
    let answerOther: ((snapshot: ChatStateSnapshot) => void) | undefined;
    let openReads = 0;
    let otherReads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          const request: unknown = args[0];
          if (
            typeof request === 'object' &&
            request !== null &&
            Reflect.get(request, 'worktreeId') === 'wt-2'
          ) {
            otherReads += 1;
            return new Promise<ChatStateSnapshot>((resolve) => {
              answerOther = resolve;
            });
          }
          openReads += 1;
          if (openReads > 1) return makeWireSnapshot();
          return new Promise<ChatStateSnapshot>((resolve) => {
            answerOpenFirst = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    try {
      // Another paired chat's first read, which doesn't answer.
      void useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-2'));
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(() => openReads === 1 && otherReads === 1);

      account.hold();
      announceUnexplained();
      await act(async () => {
        await Promise.resolve();
      });
      account.answer('acct-1');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      // The open chat's fenced first read lands; it is read again although
      // the other chat's read is still pending.
      answerOpenFirst?.(makeWireSnapshot());
      await settle(() => openReads === 2);
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(otherReads).toBe(1);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      answerOther?.(makeWireSnapshot());
      useChatStore
        .getState()
        .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-2'));
    }
  });

  it("prunes an unpaired computer's history entry during an account check instead of waiting on it", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const previousPage = useNavigationStore.getState().activePage;
    useNavigationStore.setState({ activePage: 'main' });
    const stopTracking = initNavigationHistoryTracking();
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    try {
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.getState().deselectWorktree();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      const entries = useNavigationHistoryStore.getState().entries.length;

      account.hold();
      announceUnexplained();
      await act(async () => {
        await Promise.resolve();
      });
      // Unpaired while the account is checked: the entry is gone for good.
      useRemoteControlStore.setState({
        state: { ...pairedWithMac, hosts: [] },
      });
      useNavigationHistoryStore.getState().goBack();
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(useNavigationHistoryStore.getState().entries.length).toBeLessThan(
        entries,
      );
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stopTracking();
      useNavigationHistoryStore.getState().reset();
      useNavigationStore.setState({ activePage: previousPage });
    }
  });

  it("reads once afresh when the same account's notice interrupted a load during its defaults", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: signedInAs('acct-1'),
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const reads = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
    const loadDefaults = useChatStore.getState().ensureModelDefaultsLoaded;
    let releaseDefaults: (() => void) | undefined;
    useChatStore.setState({
      ensureModelDefaultsLoaded: () =>
        releaseDefaults === undefined
          ? new Promise((resolve) => {
              releaseDefaults = (): void => {
                void loadDefaults().then(resolve);
              };
            })
          : loadDefaults(),
    });
    try {
      await resetAccountBaseline();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(() => releaseDefaults !== undefined);
      announceUnexplained();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      if (releaseDefaults === undefined)
        throw new Error('model defaults never started loading');
      releaseDefaults();
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(reads()).toBe(1);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      useChatStore.setState({ ensureModelDefaultsLoaded: loadDefaults });
    }
  });

  it("drops the earlier account's chats and drafts when a later read finds another account", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);

    // A notice whose account read fails keeps the draft and blocks.
    account.hold();
    announceUnexplained();
    account.fail();
    await settle(() => useChatStore.getState().pairedChatSelection === null);
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();

    // Another account signed in meanwhile, and a notice confirms it.
    account.answer('acct-2');
    announceCanopyCloudAccountChanged('same-account-refresh');
    await settle(
      () => useChatStore.getState().getTabDraft(tabId) === undefined,
    );
    expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('refuses paired opens and installs no paired read while the account is being read, even after the read fails', async () => {
    const first = await heldFirstRead();
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    let seen = false;
    const stop = useChatStore.subscribe((state) => {
      if (state.worktreeChats[key] !== undefined) seen = true;
    });
    try {
      account.hold();
      announceUnexplained();
      // An open while the account is read is refused, not queued.
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      // Another path reads the paired chat meanwhile.
      const read = useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
      await settle(() => first.reads() === 1);

      account.fail();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      first.answer();
      await act(async () => {
        await read;
      });
      expect(seen).toBe(false);
      expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();

      // The account reads as the same later: the refused open never runs.
      account.answer('acct-1');
      announceUnexplained();
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(useChatStore.getState().pairedChatSelection).toBeNull();
      expect(first.reads()).toBe(1);
      expect(seen).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stop();
    }
  });
  // A paired computer whose replies this test sets: its chat state, its
  // pending approvals and its tabs file.
  function scriptedPairedComputer(): {
    readonly fake: FakePairedComputersApi;
    readonly reads: () => number;
    snapshot: ChatStateSnapshot;
    approvals: ApprovalRequestEvent[];
  } {
    const host = {
      snapshot: makeWireSnapshot(),
      approvals: [] as ApprovalRequestEvent[],
    };
    let reads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return host.snapshot;
        }
        if (channel === 'chat:load-tabs') return host.snapshot.tabsFile;
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return host.approvals;
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    return {
      fake,
      reads: (): number => reads,
      get snapshot(): ChatStateSnapshot {
        return host.snapshot;
      },
      set snapshot(next: ChatStateSnapshot) {
        host.snapshot = next;
      },
      get approvals(): ApprovalRequestEvent[] {
        return host.approvals;
      },
      set approvals(next: ApprovalRequestEvent[]) {
        host.approvals = next;
      },
    };
  }

  it('installs nothing from a paired reconnect while the account is being read, then refreshes once it is confirmed', async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const revision = (): number | null | undefined =>
      useChatStore.getState().chatStateSync[key]?.revision;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => revision() === 1);
    let confirmed = false;
    let seenWhileUnconfirmed = false;
    const stop = useChatStore.subscribe(() => {
      if (!confirmed && revision() === 5) seenWhileUnconfirmed = true;
    });
    try {
      account.hold();
      announceUnexplained();
      host.snapshot = makeWireSnapshot({
        revision: 5,
        messages: [makeMessage('m-new', 'assistant', 'After the notice')],
      });
      await act(async () => {
        host.fake.emitState(MAC, CONNECTED_FULL);
        host.fake.emitUpdate(MAC, { type: 'reconnected' });
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(revision()).toBe(1);

      confirmed = true;
      account.answer('acct-1');
      await settle(() => revision() === 5);
      expect(seenWhileUnconfirmed).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      stop();
    }
  });

  it('holds paired pushes while the account is being read and replays them for the same account', async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    // What the paired computer pushes into this window, as delivered.
    const delivered: string[] = [];
    const backend = pairedComputerChatBackend();
    const offState = backend.chat.onStateChanged((event) => {
      delivered.push(`state ${event.eventId}`);
    });
    const offRequest = backend.approvals.onRequest((event) => {
      delivered.push(`approval ${event.requestId}`);
    });
    const push = (): void => {
      host.fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'ev-held',
            occurredAt: '2026-11-27T18:00:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'message.upserted',
                chatId: 'chat-1',
                message: makeMessage('m-held', 'assistant', 'Held'),
              },
            ],
          },
        ],
      });
      host.fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [makeWireApproval('req-held')],
      });
    };
    try {
      // Confirmed: pushes arrive at once.
      push();
      expect(delivered).toEqual([
        `state computer-${MAC}:ev-held`,
        `approval ${qMac('req-held')}`,
      ]);
      delivered.length = 0;

      account.hold();
      announceUnexplained();
      push();
      expect(delivered).toEqual([]);

      account.answer('acct-1');
      await settle(() => delivered.length === 2);
      expect(delivered).toEqual([
        `state computer-${MAC}:ev-held`,
        `approval ${qMac('req-held')}`,
      ]);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      offState();
      offRequest();
    }
  });

  it('drops paired pushes held while the account was being read when another account is confirmed', async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    const delivered: string[] = [];
    const offRequest = pairedComputerChatBackend().approvals.onRequest(
      (event) => {
        delivered.push(event.requestId);
      },
    );
    try {
      account.hold();
      announceUnexplained();
      host.fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [makeWireApproval('req-earlier-account')],
      });
      account.answer('acct-2');
      await settle(() => useChatStore.getState().pairedChatSelection === null);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(delivered).toEqual([]);
      expect(useChatStore.getState().worktreeChats[key]).toBeUndefined();
    } finally {
      offRequest();
    }
  });

  it("drops a paired computer's pending approvals, questions, plan exits, runtime, notices and approval defaults when another account signs in, loaded or not", async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    // An approval pushed for the declared scope reaches the store, as the
    // app's approval subscription delivers it.
    const offRequest = pairedComputerChatBackend().approvals.onRequest(
      (event) => {
        useChatStore.setState((state) => ({
          pendingApprovals: {
            ...state.pendingApprovals,
            [event.requestId]: event,
          },
        }));
      },
    );
    try {
      host.fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'approval:request',
        args: [makeWireApproval('req-before-snapshot')],
      });
      const requestId = qMac('req-before-snapshot');
      expect(useChatStore.getState().pendingApprovals[requestId]).toBeDefined();
      // The scope's first snapshot isn't in yet: no chats, no sync entry.
      // Its other pending and per-chat state is held all the same.
      const chatId = qMac('chat-1');
      act(() => {
        useChatStore.setState((state) => {
          const worktreeChats = { ...state.worktreeChats };
          delete worktreeChats[key];
          const chatStateSync = { ...state.chatStateSync };
          delete chatStateSync[key];
          const pending = {
            requestId: qMac('q-earlier'),
            projectId: qMac('proj-1'),
            worktreeId: qMac('wt-1'),
            chatId,
          };
          return {
            worktreeChats,
            chatStateSync,
            pendingQuestions: {
              ...state.pendingQuestions,
              [pending.requestId]: { ...pending, questions: [] },
            },
            pendingPlanExits: {
              ...state.pendingPlanExits,
              [pending.requestId]: {
                ...pending,
                source: 'claude',
                toolInput: {},
              },
            },
            runtimeByChatId: {
              ...state.runtimeByChatId,
              [chatId]: { status: 'idle' } as never,
            },
            chatStateNotices: {
              ...state.chatStateNotices,
              [key]: { kind: 'command_failed', message: 'earlier' },
            },
            unreadWorktreeKeys: new Set([...state.unreadWorktreeKeys, key]),
            approvalDefaultsCache: {
              ...state.approvalDefaultsCache,
              [key]: 'ask',
            },
          };
        });
      });

      announceCanopyCloudAccountChanged('identity');
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      const after = useChatStore.getState();
      expect(after.pendingApprovals[requestId]).toBeUndefined();
      expect(after.pendingQuestions[qMac('q-earlier')]).toBeUndefined();
      expect(after.pendingPlanExits[qMac('q-earlier')]).toBeUndefined();
      expect(after.runtimeByChatId[chatId]).toBeUndefined();
      expect(after.chatStateNotices[key]).toBeUndefined();
      expect(after.unreadWorktreeKeys.has(key)).toBe(false);
      expect(after.approvalDefaultsCache[key]).toBeUndefined();
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      offRequest();
    }
  });

  it('never sends text pressed under one account once another account signs in while the send waits', async () => {
    let releaseDefault: ((mode: string) => void) | undefined;
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default')
          return new Promise((resolve) => {
            releaseDefault = resolve;
          });
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');

    // The chat has no approval mode of its own and none is cached, so the
    // send waits on the paired computer's approval default.
    act(() => {
      useChatStore.setState((state) => {
        const scope = state.worktreeChats[key];
        if (!scope) return state;
        return {
          approvalDefaultsCache: {},
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...scope,
              tabs: scope.tabs.map((tab) => {
                if (tab.id !== tabId) return tab;
                const next = { ...tab };
                delete next.approvalMode;
                return next;
              }),
            },
          },
        };
      });
    });
    const send = useChatStore.getState().sendMessage(
      'pressed by the earlier account',
      undefined,
      {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
        chatId: tabId,
      },
      undefined,
      // The fence of the Send press, taken before the send waits.
      { pairedFence: fenceFor(qMac('proj-1')) },
    );
    await settle(() => releaseDefault !== undefined);

    // Same sign-in, same paired computer, another account.
    announceCanopyCloudAccountChanged('identity');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    releaseDefault?.('ask');
    await act(async () => {
      await send;
    });
    expect(sentTexts).toEqual([]);
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('sends nothing to a paired computer from a Send or Stop pressed before another account signed in or the computer was unpaired', async () => {
    const changes: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command' || channel === 'chat:cancel') {
          changes.push(channel);
          return channel === 'chat:cancel'
            ? { outcome: 'cancelled' }
            : {
                commandId: (args[0] as ChatCommandEnvelope).commandId,
                revision: 2,
                outcome: 'applied',
              };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    await resetAccountBaseline();
    const backend = pairedComputerChatBackend();
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    // Each starts, then another account signs in before it goes out.
    expect(backend).toBeDefined();
    const pressed = fenceFor(scope.projectId);
    const started = [
      dispatchPairedSend(pressed, {
        ...scope,
        chatId: qMac('chat-1'),
        userMessageId: 'user-earlier',
        text: 'pressed by the earlier account',
      }),
      dispatchPairedStop(pressed, { ...scope, chatId: qMac('chat-1') }),
    ];
    announceCanopyCloudAccountChanged('identity');
    const outcomes = await Promise.allSettled(started);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(changes).toEqual([]);

    // The same once the computer is unpaired while a send is on its way.
    await resetAccountBaseline();
    const afterUnpair = dispatchPairedSend(fenceFor(scope.projectId), {
      ...scope,
      chatId: qMac('chat-1'),
      userMessageId: 'user-before-unpair',
      text: 'pressed before the unpair',
    });
    useRemoteControlStore.setState({
      hydrated: true,
      state: { ...pairedWithMac, hosts: [] },
    });
    await expect(afterUnpair).rejects.toThrow();
    expect(changes).toEqual([]);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("keeps a paired computer's drafts, layouts and card choice in memory only, and drops a draft stored before", () => {
    const pairedChat = qMac('chat-1');
    const localChat = 'chat-local-kept';
    const draftKey = (chatId: string): string =>
      `canopy:chat-draft:v1:${chatId}`;
    const stored = JSON.stringify({
      v: 1,
      savedAt: 1,
      content: [{ type: 'paragraph', children: [{ text: 'earlier account' }] }],
    });
    try {
      // Startup drops a paired draft stored before this rule, and only that.
      localStorage.setItem(draftKey(pairedChat), stored);
      localStorage.setItem(draftKey(localChat), stored);
      purgeStoredPairedChatDrafts();
      expect(localStorage.getItem(draftKey(pairedChat))).toBeNull();
      expect(localStorage.getItem(draftKey(localChat))).not.toBeNull();
      // A stored copy never restores, and a new draft is never stored.
      localStorage.setItem(draftKey(pairedChat), stored);
      expect(readChatDraft(pairedChat).kind).toBe('none');
      expect(
        writeChatDraft(pairedChat, [
          { type: 'paragraph', children: [{ text: 'typed now' }] },
        ]),
      ).toBe('saved');
      expect(localStorage.getItem(draftKey(pairedChat))).toBeNull();

      // The task's panel layout and activity card hold for this session.
      const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
      webCorePanelLayouts.saveLayout({
        ...scope,
        layout: { panels: [] },
      } as never);
      expect(webCorePanelLayouts.loadLayout(scope).layout).not.toBeNull();
      useActivityCardStore
        .getState()
        .toggle(
          activityCardChatKey(
            `${scope.projectId}/${scope.worktreeId}`,
            qMac('chat-1'),
          ),
        );
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index) ?? '';
        expect(`${key}=${localStorage.getItem(key) ?? ''}`).not.toContain(
          'computer-',
        );
      }
      expect(localStorage.getItem(ACTIVITY_CARD_HIDDEN_STORAGE_KEY)).toBe('[]');
    } finally {
      localStorage.removeItem(draftKey(localChat));
      localStorage.removeItem(draftKey(pairedChat));
    }
  });

  it('holds a paired send that reaches dispatch during the account check: sends it once for the same account, drops it for another with no draft', async () => {
    let releaseDefault: ((mode: string) => void) | undefined;
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default')
          return new Promise((resolve) => {
            releaseDefault = resolve;
          });
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    act(() => {
      useChatStore.setState((state) => {
        const scope = state.worktreeChats[key];
        if (!scope) return state;
        return {
          approvalDefaultsCache: {},
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...scope,
              tabs: scope.tabs.map((tab) => {
                if (tab.id !== tabId) return tab;
                const next = { ...tab };
                delete next.approvalMode;
                return next;
              }),
            },
          },
        };
      });
    });
    const handedBack = jest.fn(() => true);
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };
    const send = useChatStore
      .getState()
      .sendMessage('typed during the check', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
        onPreDispatchRejected: handedBack,
        onDispatchRejected: handedBack,
      });
    await settle(() => releaseDefault !== undefined);

    // A notice that doesn't say why starts an account check, and the send's
    // own wait ends before the check answers: it waits for the check.
    account.hold();
    announceUnexplained();
    expect(isPairedAccountUnconfirmed()).toBe(true);
    releaseDefault?.('ask');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(sentTexts).toEqual([]);

    // The same account is confirmed: the send goes out, once.
    account.answer('acct-1');
    await act(async () => {
      await send;
    });
    expect(sentTexts).toEqual(['typed during the check']);
    expect(handedBack).not.toHaveBeenCalled();

    // Another check; a send pressed during it, and the check finds another
    // account: dropped, nothing sent, and no draft written anywhere.
    account.hold();
    announceUnexplained();
    const dropped = useChatStore
      .getState()
      .sendMessage('pressed before the switch', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
        onPreDispatchRejected: handedBack,
        onDispatchRejected: handedBack,
      });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    account.answer('acct-2');
    await act(async () => {
      await dropped;
    });
    expect(sentTexts).toEqual(['typed during the check']);
    expect(handedBack).not.toHaveBeenCalled();
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(readChatDraft(tabId).kind).toBe('none');
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('bounds the wait for an account check that never settles, and ends it only on confirmation or the timer', async () => {
    setPairedAccountUnconfirmed(true);
    try {
      await expect(waitForPairedAccountSettled(10)).resolves.toBe(false);
      let answer: boolean | undefined;
      const settled = waitForPairedAccountSettled(10_000).then((value) => {
        answer = value;
        return value;
      });
      // Another computer unpaired while the account is still unconfirmed
      // doesn't end this wait as a timeout.
      advancePairedDeviceReadFence('another-computer');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(answer).toBeUndefined();
      setPairedAccountUnconfirmed(false);
      await expect(settled).resolves.toBe(true);
    } finally {
      setPairedAccountUnconfirmed(false);
    }
  });

  it('never sends a paired message whose Stop was pressed while it waited for the account check', async () => {
    const sentTexts: string[] = [];
    const cancels: unknown[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:cancel') {
          cancels.push(args[0]);
          return { outcome: 'turn_not_active' };
        }
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };

    const rowIds = (): string[] =>
      (
        useChatStore
          .getState()
          .worktreeChats[key]?.tabs.find((tab) => tab.id === tabId)?.messages ??
        []
      ).map((message) => message.id);
    const before = rowIds();
    expect(before.length).toBeGreaterThan(0);

    account.hold();
    announceUnexplained();
    const send = useChatStore
      .getState()
      .sendMessage('stopped while waiting', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
      });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await act(async () => {
      await useChatStore.getState().cancelSession(target);
    });
    account.answer('acct-1');
    await act(async () => {
      await send;
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(sentTexts).toEqual([]);
    expect(cancels).toEqual([]);
    // In a chat that already has messages, the stopped prompt's user and
    // timer rows go too: the paired computer never saw it.
    expect(rowIds()).toEqual(before);
    // Its Stop was answered here, so nothing else would clear the marker
    // that keeps the task loaded.
    expect(
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === tabId)
        ?.cancelRequestedByUser,
    ).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  // A paired send pressed while an account check is held, then `cause`,
  // then the same account confirmed: what reached the paired computer.
  async function sentAfterHeldSend(
    text: string,
    cause: (fake: FakePairedComputersApi) => Promise<void>,
  ): Promise<readonly string[]> {
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const open = async (): Promise<string> => {
      await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
      );
      const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
      if (tabId === undefined) throw new Error('the paired task has no chat');
      return tabId;
    };
    // A send pressed while an account check is held, then `cause`, then the
    // check answers: nothing goes out.
    const heldThrough = async (
      text: string,
      cause: () => Promise<void>,
      answer: string,
    ): Promise<void> => {
      const tabId = await open();
      account.hold();
      announceUnexplained();
      const send = useChatStore.getState().sendMessage(
        text,
        undefined,
        {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: tabId,
        },
        undefined,
        { pairedFence: fenceFor(qMac('proj-1')) },
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      await cause();
      account.answer(answer);
      await act(async () => {
        await send;
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    };
    await resetAccountBaseline();
    await heldThrough(text, () => cause(fake), 'acct-1');
    expect(localCallsWithPairedIds).toEqual([]);
    // No row of it stays in the cached chat either.
    const rows = (useChatStore.getState().worktreeChats[key]?.tabs ?? [])
      .flatMap((tab) => tab.messages)
      .filter((message) => JSON.stringify(message.blocks).includes(text));
    expect(rows).toEqual([]);
    return sentTexts;
  }

  it('never sends a paired message held for the account check once One Window is turned off and on and the task reopened', async () => {
    expect(
      await sentAfterHeldSend(
        'pressed before One Window went off',
        async (fake) => {
          await setOneWindowSwitchForTest(false, fake.api);
          await setOneWindowSwitchForTest(true, fake.api);
          useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
          });
        },
      ),
    ).toEqual([]);
  });

  it('never sends a paired message held for the account check once its computer is unpaired and paired again', async () => {
    expect(
      await sentAfterHeldSend('pressed before the unpair', () => {
        act(() => {
          useRemoteControlStore.setState({
            state: { ...pairedWithMac, hosts: [] },
          });
        });
        act(() => {
          useRemoteControlStore.setState({ state: pairedWithMac });
        });
        return Promise.resolve();
      }),
    ).toEqual([]);
  });

  it('drops a stopped paired send whose account check then timed out, with its rows and its Stop marker', async () => {
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };
    const readTab = (): ChatTab | undefined =>
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === tabId);
    const before = readTab()?.messages.map((message) => message.id);

    jest.useFakeTimers();
    try {
      account.hold();
      announceUnexplained();
      const send = useChatStore
        .getState()
        .sendMessage('stopped, then timed out', undefined, target, undefined, {
          pairedFence: fenceFor(qMac('proj-1')),
        });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(25);
      });
      await act(async () => {
        await useChatStore.getState().cancelSession(target);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
        await send;
      });
    } finally {
      jest.useRealTimers();
    }
    expect(sentTexts).toEqual([]);
    expect(readTab()?.messages.map((message) => message.id)).toEqual(before);
    expect(readTab()?.cancelRequestedByUser).toBeUndefined();
    // Stopped, so the composer says nothing about the account check.
    expect(readTab()?.sendRefusal).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('drops a paired send whose Stop came before it reached the paired backend, with its rows and its Stop marker', async () => {
    let releaseDefault: ((mode: string) => void) | undefined;
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default')
          return new Promise((resolve) => {
            releaseDefault = resolve;
          });
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    // No cached approval mode, so the send waits for this computer's answer
    // before it reaches the paired backend.
    act(() => {
      useChatStore.setState((state) => {
        const scope = state.worktreeChats[key];
        if (!scope) return state;
        return {
          approvalDefaultsCache: {},
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...scope,
              tabs: scope.tabs.map((tab) => {
                if (tab.id !== tabId) return tab;
                const next = { ...tab };
                delete next.approvalMode;
                return next;
              }),
            },
          },
        };
      });
    });
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };
    const readTab = (): ChatTab | undefined =>
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === tabId);
    const before = readTab()?.messages.map((message) => message.id);
    const send = useChatStore
      .getState()
      .sendMessage('stopped before it left', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
      });
    await settle(() => releaseDefault !== undefined);
    await act(async () => {
      await useChatStore.getState().cancelSession(target);
    });
    releaseDefault?.('ask');
    await act(async () => {
      await send;
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(sentTexts).toEqual([]);
    expect(readTab()?.messages.map((message) => message.id)).toEqual(before);
    expect(readTab()?.cancelRequestedByUser).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('cancels on the paired computer a send already sent when Stop is pressed during a later account check', async () => {
    let finishSend: (() => void) | undefined;
    const cancels: unknown[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:cancel') {
          cancels.push(args[0]);
          return { outcome: 'stop_requested' };
        }
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          // The send reaches the computer; its answer is still on its way.
          return new Promise((resolve) => {
            finishSend = (): void => {
              resolve({
                commandId: envelope.commandId,
                revision: 2,
                outcome: 'applied',
              });
            };
          });
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };

    const send = useChatStore
      .getState()
      .sendMessage('already on its way', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
      });
    await settle(() => finishSend !== undefined);
    // A notice that doesn't say why starts an account check, then Stop.
    account.hold();
    announceUnexplained();
    const stop = act(async () => {
      await useChatStore.getState().cancelSession(target);
    });
    account.answer('acct-1');
    await stop;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(cancels).toHaveLength(1);
    finishSend?.();
    await act(async () => {
      await send;
    });
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("says a paired Stop its computer didn't answer in time couldn't be confirmed, and reads the chat again (CAN-8536)", async () => {
    let finishSend: (() => void) | undefined;
    let reads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return makeWireSnapshot();
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        // Past its deadline: main names it, as for any paired call.
        if (channel === 'chat:cancel')
          return Promise.reject(pairedCallTimedOut());
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          return new Promise((resolve) => {
            finishSend = (): void => {
              resolve({
                commandId: envelope.commandId,
                revision: 2,
                outcome: 'applied',
              });
            };
          });
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };
    const send = useChatStore
      .getState()
      .sendMessage('running there', undefined, target, undefined, {
        pairedFence: fenceFor(qMac('proj-1')),
      });
    await settle(() => finishSend !== undefined);
    const readsBefore = reads;

    await act(async () => {
      await useChatStore.getState().cancelSession(target);
    });
    // It may have stopped there: nothing says it failed.
    expect(useChatStore.getState().chatStateNotices[key]).toEqual({
      kind: 'unconfirmed',
      message: 'Your view has been refreshed.',
    });
    await settle(() => reads > readsBefore);
    finishSend?.();
    await act(async () => {
      await send;
    });
  });

  it('drops a paired first send whose account check timed out, with its rows and the title it made', async () => {
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state')
          return makeWireSnapshot({ messages: [] });
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    act(() => {
      useChatStore.setState((state) => {
        const scope = state.worktreeChats[key];
        if (!scope) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...scope,
              tabs: scope.tabs.map((tab) =>
                tab.id === tabId ? { ...tab, title: 'New chat' } : tab,
              ),
            },
          },
        };
      });
    });
    const readTab = (): ChatTab | undefined =>
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === tabId);
    expect(readTab()?.messages).toEqual([]);

    jest.useFakeTimers();
    try {
      account.hold();
      announceUnexplained();
      const send = useChatStore.getState().sendMessage(
        'a first prompt the check outlasted',
        undefined,
        {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: tabId,
        },
        undefined,
        { pairedFence: fenceFor(qMac('proj-1')) },
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(25);
      });
      expect(readTab()?.title).toBe('a first prompt the check outlasted');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
        await send;
      });
    } finally {
      jest.useRealTimers();
    }
    expect(sentTexts).toEqual([]);
    expect(readTab()?.messages).toEqual([]);
    expect(readTab()?.title).toBe('New chat');
    expect(readTab()?.sendRefusal).toBe(
      "Not sent: couldn't confirm the account.",
    );
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('refuses a paired send that no Send press made, and drops one whose press came before another account signed in, writing no draft anywhere', async () => {
    const sentTexts: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          if (envelope.command.type === 'chat.send_message')
            sentTexts.push(envelope.command.text);
          return {
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
          };
        }
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    let account = 'acct-1';
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: (): Promise<unknown> => signedInAs(account)(),
    });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const open = async (): Promise<string> => {
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
      );
      const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
      if (tabId === undefined) throw new Error('the paired task has no chat');
      return tabId;
    };
    await resetAccountBaseline();
    const tabId = await open();
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: tabId,
    };

    // A programmatic send (a workflow follow-up, a queue drain) carries no
    // Send press: refused, and nothing reaches the computer over the
    // preload bridge api.pairedComputers.
    const refusedProgrammatic = jest.fn(() => true);
    await act(async () => {
      await useChatStore
        .getState()
        .sendMessage('sent by no one', undefined, target, undefined, {
          onPreDispatchRejected: refusedProgrammatic,
        });
    });
    expect(refusedProgrammatic).toHaveBeenCalledTimes(1);
    expect(sentTexts).toEqual([]);

    // Send is pressed; the submission then waits behind an earlier one in
    // the composer. Meanwhile another account signs in and reopens the chat.
    const pressed = fenceFor(qMac('proj-1'));
    account = 'acct-2';
    announceCanopyCloudAccountChanged('identity');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    const reopened = await open();
    expect(reopened).toBe(tabId);

    // The waiting submission now reaches the store with its press's fence.
    const handedBack = jest.fn(() => true);
    await act(async () => {
      await useChatStore
        .getState()
        .sendMessage(
          'pressed by the earlier account',
          undefined,
          target,
          undefined,
          {
            pairedFence: pressed,
            onPreDispatchRejected: handedBack,
            onDispatchRejected: handedBack,
          },
        );
    });
    expect(sentTexts).toEqual([]);
    expect(handedBack).not.toHaveBeenCalled();
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(readChatDraft(tabId).kind).toBe('none');
    for (let index = 0; index < localStorage.length; index += 1) {
      expect(
        localStorage.getItem(localStorage.key(index) ?? '') ?? '',
      ).not.toContain('pressed by the earlier account');
    }

    // A press under the new account sends.
    await act(async () => {
      await useChatStore
        .getState()
        .sendMessage(
          'pressed by the new account',
          undefined,
          target,
          undefined,
          {
            pairedFence: fenceFor(qMac('proj-1')),
          },
        );
    });
    expect(sentTexts).toEqual(['pressed by the new account']);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('reads a paired task again when its reopen joined a read from before a same-account notice', async () => {
    let answerHeld: ((snapshot: unknown) => void) | undefined;
    const reads: string[] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          const worktreeId = (args[0] as { worktreeId: string }).worktreeId;
          reads.push(worktreeId);
          // The first read of wt-1 hangs until the test lets it answer.
          if (worktreeId === 'wt-1' && answerHeld === undefined)
            return new Promise((resolve) => {
              answerHeld = resolve;
            });
          return { ...makeWireSnapshot(), worktreeId };
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    await resetAccountBaseline();
    const first = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const second = `${qMac('proj-1')}/${qMac('wt-2')}`;
    // Task one's read hangs; task two opens and loads.
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => answerHeld !== undefined);
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-2'));
    await settle(
      () => useChatStore.getState().worktreeChats[second] !== undefined,
    );

    // A same-account notice: recovery serves the task open now, task two.
    account.hold();
    announceUnexplained();
    account.answer('acct-1');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));

    // Task one reopens while its old read still hangs, then that read
    // answers from before the notice and installs nothing.
    const readsBefore = reads.filter((each) => each === 'wt-1').length;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    answerHeld?.(makeWireSnapshot());
    await settle(
      () => useChatStore.getState().worktreeChats[first] !== undefined,
    );
    expect(reads.filter((each) => each === 'wt-1').length).toBeGreaterThan(
      readsBefore,
    );
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("refuses a paired computer's chat reads that answer while the account is being read", async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };

    account.hold();
    announceUnexplained();
    await expect(
      pairedComputerChatBackend().chat.loadTabs(scope),
    ).rejects.toThrow('paired chats are paused');

    account.answer('acct-1');
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    await expect(
      pairedComputerChatBackend().chat.loadTabs(scope),
    ).resolves.toBeDefined();
  });

  it("leaves nothing behind from an unpaired computer's first read that fails afterwards", async () => {
    let failRead: ((error: Error) => void) | undefined;
    let reads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return new Promise<ChatStateSnapshot>((_resolve, reject) => {
            failRead = reject;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => failRead !== undefined);

    useRemoteControlStore.setState({
      state: { ...pairedWithMac, hosts: [] },
    });
    if (failRead === undefined) throw new Error('the first read never started');
    failRead(new Error('the paired computer went away'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();

    // Turning the switch off and on reads nothing of the removed computer.
    await setOneWindowSwitchForTest(false, fake.api);
    await setOneWindowSwitchForTest(true, fake.api);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads).toBe(1);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('reads the open paired chat afresh when a same-account refresh confirms the account in place of an unexplained notice', async () => {
    const first = await heldFirstRead();
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(() => first.reads() === 1);

    account.hold();
    announceUnexplained();
    // A refresh notice replaces the unexplained notice's check.
    announceCanopyCloudAccountChanged('same-account-refresh');
    account.answer('acct-1');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // The fenced first read lands, then the chat is read again.
    first.answer();
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    expect(first.reads()).toBe(2);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("closes the open paired chat when a same-account refresh's read fails in place of an unexplained notice's", async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);

    account.hold();
    announceUnexplained();
    // A refresh notice replaces the unexplained notice's read, then fails.
    announceCanopyCloudAccountChanged('same-account-refresh');
    account.fail();
    await settle(() => useChatStore.getState().pairedChatSelection === null);
    expect(isPairedAccountUnconfirmed()).toBe(true);
    expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
    expect(useChatStore.getState().getTabDraft(tabId)).toBeDefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('never shows a paired chat while the account is unconfirmed and no read is left to confirm it, across every notice sequence', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    // Every account read waits for this test to answer it.
    const pending: {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }[] = [];
    let immediate = true;
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: (): Promise<unknown> =>
        immediate
          ? signedInAs('acct-1')()
          : new Promise((resolve, reject) => {
              pending.push({ resolve, reject });
            }),
    });
    await resetAccountBaseline();
    immediate = false;
    const notices = [
      'unexplained',
      'same-account-refresh',
      'identity',
    ] as const;
    const outcomes = ['ok', 'fails', 'pending'] as const;
    const steps = notices.flatMap((notice) =>
      outcomes.map((outcome) => ({ notice, outcome })),
    );
    let readPending = false;
    const trail: string[] = [];
    const step = async (
      notice: (typeof notices)[number],
      outcome: (typeof outcomes)[number],
    ): Promise<void> => {
      // Something paired is on screen whenever it may be.
      if (
        useChatStore.getState().pairedChatSelection === null &&
        canOpenPairedComputerTask(qMac('proj-1'))
      )
        useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      const before = pending.length;
      if (notice === 'unexplained') announceUnexplained();
      else announceCanopyCloudAccountChanged(notice);
      // The notice's read starts a microtask later.
      await act(async () => {
        await Promise.resolve();
      });
      if (pending.length !== before + 1)
        throw new Error(`${notice} started no account read`);
      const read = pending[pending.length - 1];
      if (outcome === 'ok') void signedInAs('acct-1')().then(read?.resolve);
      if (outcome === 'fails') read?.reject(new Error('secure store busy'));
      readPending = outcome === 'pending';
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      trail.push(`${notice}/${outcome}`);
      if (isPairedAccountUnconfirmed() && !readPending)
        expect({
          trail: trail.join(' > '),
          open: useChatStore.getState().pairedChatSelection,
        }).toEqual({ trail: trail.join(' > '), open: null });
      if (!isPairedAccountUnconfirmed())
        expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(true);
    };
    // Every step follows every step, a pending read included.
    for (const first of steps) {
      for (const second of steps) {
        trail.length = 0;
        await step(first.notice, first.outcome);
        await step(second.notice, second.outcome);
      }
    }
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('keeps paired tasks blocked until a read sets the account baseline, then drops the earlier account for another', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();

    // A confirmed switch leaves no account to compare with, and the read
    // that would set one fails: paired tasks stay blocked.
    account.hold();
    announceCanopyCloudAccountChanged('identity');
    account.fail();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(canOpenPairedComputerTask(qMac('proj-1'))).toBe(false);
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    expect(useChatStore.getState().pairedChatSelection).toBeNull();

    // A later read sets the baseline; paired tasks open under it.
    account.answer('acct-1');
    announceUnexplained();
    await settle(() => canOpenPairedComputerTask(qMac('proj-1')));
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (tabId === undefined) throw new Error('the paired task has no chat');
    useChatStore
      .getState()
      .saveTabDraft(tabId, [
        { type: 'paragraph', children: [{ text: 'half typed' }] },
      ]);

    // Another account, announced without a reason, drops both.
    account.answer('acct-2');
    announceUnexplained();
    await settle(
      () => useChatStore.getState().worktreeChats[key] === undefined,
    );
    expect(useChatStore.getState().pairedChatSelection).toBeNull();
    expect(useChatStore.getState().getTabDraft(tabId)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it('keeps paired chats blocked at startup until the first account read is conclusive', async () => {
    let failing = true;
    guardLocalBridge({
      ...hostBridge,
      loadCanopyCloudAccount: (): Promise<unknown> =>
        failing
          ? Promise.reject(new Error('secure store busy'))
          : signedInAs('acct-1')(),
    });
    // A fresh window: its paired chats start with no account confirmed.
    // Its account listener is removed afterwards.
    const listen = jest.spyOn(window, 'addEventListener');
    try {
      await jest.isolateModulesAsync(async () => {
        const fresh = await import('..');
        const generation = await import('../account-generation');
        fresh.pairedComputerChatBackend();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(generation.isPairedAccountUnconfirmed()).toBe(true);

        failing = false;
        announceCanopyCloudAccountChanged('same-account-refresh');
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(generation.isPairedAccountUnconfirmed()).toBe(false);
      });
    } finally {
      for (const [type, listener] of listen.mock.calls)
        if (type === CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT && listener !== null)
          window.removeEventListener(type, listener);
      listen.mockRestore();
    }
  });

  it('reads every declared scope again once dropped held pushes outgrow their bound, and records no undeclared scope', async () => {
    let unconfirmed = false;
    const reconnected: string[][] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
      isAccountUnconfirmed: () => unconfirmed,
      onDeviceReconnected: (_deviceId, scopes) => {
        reconnected.push(scopes.map((scope) => scope.worktreeId));
      },
    });
    const declared = Array.from({ length: 70 }, (_, index) => `wt-${index}`);
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: declared.map((worktreeId) => ({
        projectId: qMac('proj-1'),
        worktreeId: qMac(worktreeId),
      })),
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    const push = (projectId: string, worktreeId: string): void => {
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:queue-updated',
        args: [{ projectId, worktreeId }],
      });
    };
    // Enough pushes for a declared scope to push everything earlier out of
    // the hold.
    const overflow = (): void => {
      for (let index = 0; index < 2000; index += 1) push('proj-1', 'wt-69');
    };
    try {
      // Dropped pushes for scopes this window never declared record nothing.
      unconfirmed = true;
      for (let index = 0; index < 100; index += 1)
        push('proj-9', `wt-${index}`);
      overflow();
      unconfirmed = false;
      core.releaseHeldUpdates();
      expect(reconnected).toEqual([]);

      // Past the bound, every declared scope is read again.
      unconfirmed = true;
      for (const worktreeId of declared.slice(0, 65))
        push('proj-1', worktreeId);
      overflow();
      unconfirmed = false;
      core.releaseHeldUpdates();
      expect(reconnected).toEqual([declared.map((each) => qMac(each))]);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      core.closeAll();
    }
  });

  it("drops an unpaired computer's held pushes, so pairing it again before the account check ends never replays them (CAN-8307)", async () => {
    let unconfirmed = false;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
      isAccountUnconfirmed: () => unconfirmed,
    });
    const delivered: unknown[] = [];
    const offQueue = core.backend.chat.onChatQueueUpdated((event) => {
      delivered.push(event);
    });
    const declare = async (): Promise<void> => {
      await core.backend.chat.setStateScopes({
        kind: 'scopes',
        scopes: [{ projectId: qMac('proj-1'), worktreeId: qMac('wt-1') }],
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    };
    try {
      await declare();
      unconfirmed = true;
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:queue-updated',
        args: [
          {
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            queue: [],
          },
        ],
      });
      // Unpaired, then paired again and its chat open before the check ends.
      core.forgetDevice(MAC);
      await declare();
      unconfirmed = false;
      core.releaseHeldUpdates();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(delivered).toEqual([]);
    } finally {
      offQueue();
      core.closeAll();
    }
  });

  it("drops an unpaired computer's chat events held for its load, so a later load of that scope never replays them (CAN-8307)", async () => {
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const replayed: string[] = [];
    const handleChatQueueUpdated =
      useChatStore.getState().handleChatQueueUpdated;
    queuePendingHydrationEvent(key, {
      kind: 'chat-queue',
      event: {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
        chatId: qMac('chat-1'),
        queue: [],
      },
    });
    clearPairedComputers({ deviceIds: new Set([MAC]) });
    // Paired again: the scope loads and replays what it holds.
    useChatStore.setState((state) => ({
      worktreeChats: {
        ...state.worktreeChats,
        [key]: { tabs: [], activeTabId: '' },
      },
      handleChatQueueUpdated: (event): void => {
        replayed.push(event.chatId);
      },
    }));
    hydratedKeys.add(key);
    try {
      ensureHydratedAndReplayPendingEvents(qMac('proj-1'), qMac('wt-1'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(replayed).toEqual([]);
    } finally {
      clearPairedComputers({ deviceIds: new Set([MAC]) });
      useChatStore.setState({ handleChatQueueUpdated });
    }
  });

  it("stops an unpaired computer's stale-chat catch-up and forgets its state, so it reads nothing more (CAN-8307)", async () => {
    const target = {
      projectId: qMac('proj-1'),
      worktreeId: qMac('wt-1'),
      chatId: qMac('chat-1'),
    };
    let flushed = (): void => undefined;
    const reading = catchUpStaleChat(
      target,
      () =>
        new Promise<void>((resolve) => {
          flushed = resolve;
        }),
    ).catch(() => undefined);
    expect(isStaleChatCatchUpRunning(target)).toBe(true);
    expect(getStaleChatCatchUpState(target).loading).toBe(true);
    clearPairedComputers({ deviceIds: new Set([MAC]) });
    expect(isStaleChatCatchUpRunning(target)).toBe(false);
    expect(getStaleChatCatchUpState(target)).toEqual({
      loading: false,
      error: null,
    });
    const hydrate = jest.spyOn(
      useChatStore.getState(),
      'hydrateChatScopeRevisioned',
    );
    try {
      flushed();
      await reading;
      expect(hydrate).not.toHaveBeenCalled();
      expect(getStaleChatCatchUpState(target).loading).toBe(false);
    } finally {
      hydrate.mockRestore();
    }
  });

  it("forgets an unpaired computer's sent composer text, keeping a local chat's (CAN-8307)", () => {
    const paired = `${qMac('proj-1')}/${qMac('wt-1')}/${qMac('chat-1')}`;
    const local = 'proj-local/wt-local/chat-local';
    for (const key of [paired, local]) {
      composerRecoveryStore.record(key, {
        editorValue: [],
        reservedInputs: { attachments: [], selections: [] },
        outboundText: 'secret prompt',
        userMessageId: `${key}-user`,
        priorLastUserMessageId: null,
        composerCleared: true,
      });
    }
    try {
      clearPairedComputers({ deviceIds: new Set([MAC]) });
      expect(composerRecoveryStore.get(paired)).toBeUndefined();
      expect(composerRecoveryStore.keys()).not.toContain(paired);
      expect(composerRecoveryStore.get(local)?.submission.outboundText).toBe(
        'secret prompt',
      );
    } finally {
      composerRecoveryStore.forget(paired);
      composerRecoveryStore.forget(local);
    }
  });

  it("drops a pending prefetch of an unpaired computer's chat, so it reads nothing (CAN-8307)", async () => {
    const hydrate = jest.fn(() => Promise.resolve('installed' as const));
    const stopPrefetch = startChatPrefetch({
      getState: () => useChatStore.getState(),
      subscribe: () => (): void => undefined,
      focused: () => [],
      isCatchingUp: () => false,
      hydrate,
      warmUp: () => Promise.resolve(),
      catchUp: () => Promise.resolve(),
      flush: () => Promise.resolve(),
      scheduleIdle: () => (): void => undefined,
      readAheadCloudTask: () => null,
    });
    try {
      // The pointer rests on the paired chat's row; its dwell is pending.
      noteChatIntent(
        {
          kind: 'chat',
          projectId: qMac('proj-9'),
          worktreeId: qMac('wt-9'),
          chatId: qMac('chat-9'),
        },
        'pointer',
      );
      clearPairedComputers({ deviceIds: new Set([MAC]) });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(hydrate).not.toHaveBeenCalled();
    } finally {
      stopPrefetch();
    }
  });

  it('holds no undeclared push and keeps the held pushes within their size bound, reading a scope again whose push it dropped', async () => {
    let unconfirmed = false;
    const reconnected: string[][] = [];
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        return undefined;
      },
    });
    const core = createPairedComputerChatBackendCore({
      getApi: () => fake.api,
      isAccountUnconfirmed: () => unconfirmed,
      maxHeldPushChars: 7000,
      onDeviceReconnected: (_deviceId, scopes) => {
        reconnected.push(scopes.map((scope) => scope.worktreeId));
      },
    });
    await core.backend.chat.setStateScopes({
      kind: 'scopes',
      scopes: ['wt-0', 'wt-1'].map((worktreeId) => ({
        projectId: qMac('proj-1'),
        worktreeId: qMac(worktreeId),
      })),
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    const push = (
      projectId: string,
      worktreeId: string,
      chars: number,
    ): void => {
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:queue-updated',
        args: [{ projectId, worktreeId, padding: 'x'.repeat(chars) }],
      });
    };
    try {
      // A push for a scope this window didn't declare isn't held, so two
      // declared ones fit and none is dropped.
      unconfirmed = true;
      push('proj-1', 'wt-0', 3000);
      push('proj-9', 'wt-9', 3000);
      push('proj-1', 'wt-1', 3000);
      unconfirmed = false;
      core.releaseHeldUpdates();
      expect(reconnected).toEqual([]);

      // One push past the size bound is dropped, and its scope read again.
      unconfirmed = true;
      push('proj-1', 'wt-1', 8000);
      unconfirmed = false;
      core.releaseHeldUpdates();
      expect(reconnected).toEqual([[qMac('wt-1')]]);
      expect(localCallsWithPairedIds).toEqual([]);
    } finally {
      core.closeAll();
    }
  });

  it('redeclares tracked paired scopes once the account is confirmed when One Window came back on while it was being checked', async () => {
    const fake = pairedFake();
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().worktreeChats[key] !== undefined,
    );
    await setOneWindowSwitchForTest(false, undefined);

    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    account.hold();
    announceUnexplained();
    // The notice's read starts a microtask later, before the switch below
    // replaces the bridge.
    await act(async () => {
      await Promise.resolve();
    });
    expect(isPairedAccountUnconfirmed()).toBe(true);
    const declarations = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:set-state-scopes')
        .length;
    await setOneWindowSwitchForTest(true, fake.api);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const before = declarations();

    // The same account confirmed: the scopes are declared again.
    account.answer('acct-1');
    await settle(() => declarations() > before);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("opens a paired task from Overview or a notification whatever this computer's context, as its own open allows", async () => {
    const previousFlags = useFeatureFlagsStore.getState().isEnabled;
    const previousContext = useWorkspaceContextStore.getState();
    // Context scoping on, with an organization selected.
    useFeatureFlagsStore.setState({
      isEnabled: (key) =>
        key === CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key,
    });
    useWorkspaceContextStore.setState((store) => ({
      hydrated: true,
      state: {
        ...store.state,
        context: { kind: 'organization', organizationId: 'org-elsewhere' },
      },
    }));
    try {
      // A paired task belongs to no context here: it opens at once.
      const openPaired = jest.fn();
      openInWorkspaceContext(qMac('proj-1'), openPaired);
      expect(openPaired).toHaveBeenCalledTimes(1);
      // A local project no context holds still opens nothing.
      const openLocal = jest.fn();
      openInWorkspaceContext('unknown-local-project', openLocal);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(openLocal).not.toHaveBeenCalled();
    } finally {
      useFeatureFlagsStore.setState({ isEnabled: previousFlags });
      useWorkspaceContextStore.setState({
        hydrated: previousContext.hydrated,
        state: previousContext.state,
      });
    }
  });

  it('reads a paired chat again on release when its held push was dropped past the bound', async () => {
    const host = scriptedPairedComputer();
    await setOneWindowSwitchForTest(true, host.fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => useChatStore.getState().chatStateSync[key]?.revision === 1,
    );
    const readsBefore = host.reads();

    account.hold();
    announceUnexplained();
    host.fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-dropped',
          occurredAt: '2026-11-27T18:00:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'message.upserted',
              chatId: 'chat-1',
              message: makeMessage('m-dropped', 'assistant', 'Dropped'),
            },
          ],
        },
      ],
    });
    // Enough later pushes to push that one out of the hold.
    for (let index = 0; index < 2000; index += 1)
      host.fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:queue-updated',
        args: [{ projectId: 'proj-1', worktreeId: 'wt-1' }],
      });
    host.snapshot = makeWireSnapshot({
      revision: 2,
      messages: [makeMessage('m-dropped', 'assistant', 'Dropped')],
    });

    account.answer('acct-1');
    await settle(
      () => useChatStore.getState().chatStateSync[key]?.revision === 2,
    );
    expect(host.reads()).toBeGreaterThan(readsBefore);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  // CAN-8345: a computer that announces `settings` takes a model or Auto
  // pick made here, on its own chat; nothing about it reaches this computer.
  const CONNECTED_WITH_SETTINGS: PairedComputerState = {
    ...CONNECTED_FULL,
    capabilities: [...CONNECTED_FULL.capabilities, 'settings'],
  };
  // The paired computer's own refusal (REMOTE_AUTO_PROVIDER_REFUSAL there).
  const AUTO_REFUSAL =
    'Auto would move this chat to another provider. Turn on Auto on that computer, or start a new chat.';

  function settingsFake(answer: {
    readonly modelChange?: (
      request: Record<string, unknown>,
    ) => boolean | Promise<boolean>;
    readonly patch?: (
      envelope: ChatCommandEnvelope,
    ) =>
      | Record<string, unknown>
      | undefined
      | Promise<Record<string, unknown> | undefined>;
    readonly state?: PairedComputerState;
  }): FakePairedComputersApi {
    return makeFakePairedComputersApi({
      initialState: answer.state ?? CONNECTED_WITH_SETTINGS,
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') return makeWireSnapshot();
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        if (channel === 'approval:resolved-default') return 'ask';
        if (channel === 'chat:model-change')
          return answer.modelChange?.(args[0] as Record<string, unknown>);
        if (channel === 'chat:command') {
          const envelope = args[0] as ChatCommandEnvelope;
          return Promise.resolve(answer.patch?.(envelope)).then((extra) => ({
            commandId: envelope.commandId,
            revision: 2,
            outcome: 'applied',
            ...extra,
          }));
        }
        return undefined;
      },
    });
  }

  async function openPairedChatTab(): Promise<{
    readonly key: string;
    readonly target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    };
  }> {
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    await resetAccountBaseline();
    useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
    await settle(
      () => (useChatStore.getState().worktreeChats[key]?.tabs.length ?? 0) > 0,
    );
    const chatId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
    if (chatId === undefined) throw new Error('the paired task has no chat');
    return {
      key,
      target: { projectId: qMac('proj-1'), worktreeId: qMac('wt-1'), chatId },
    };
  }

  it("says a paired model change its computer didn't answer in time couldn't be confirmed, and reads the chat again (CAN-8536)", async () => {
    const fake = settingsFake({
      modelChange: () => Promise.reject(pairedCallTimedOut()),
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { key, target } = await openPairedChatTab();
    const reads = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
    const readsBefore = reads();

    await expect(
      useChatStore.getState().setModelAndWait('remote-alias', target, 'claude'),
    ).resolves.toBe(false);
    // It may have changed there: nothing says it wasn't.
    expect(useChatStore.getState().chatStateNotices[key]).toEqual({
      kind: 'unconfirmed',
      message: 'Your view has been refreshed.',
    });
    await settle(() => reads() > readsBefore);
  });

  it("tells the caller a paired model change its computer didn't answer in time is unconfirmed, and a refusal not, so the switch dialog closes instead of offering a retry (CAN-8536)", async () => {
    let calls = 0;
    const fake = settingsFake({
      modelChange: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(pairedCallTimedOut()) : false;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { target } = await openPairedChatTab();
    let unconfirmed = 0;
    const options = {
      switchesProvider: true,
      onUnconfirmed: (): void => {
        unconfirmed += 1;
      },
    };

    await expect(
      useChatStore
        .getState()
        .setModelAndWait('remote-alias', target, 'claude', undefined, options),
    ).resolves.toBe(false);
    expect(unconfirmed).toBe(1);

    // A refusal is still only false: the dialog keeps its retry.
    await expect(
      useChatStore
        .getState()
        .setModelAndWait('remote-alias', target, 'claude', undefined, options),
    ).resolves.toBe(false);
    expect(unconfirmed).toBe(1);
  });

  it('drops a paired timeout that answers after its chat closed, keeping the notice another chat in that worktree shows and reading nothing (CAN-8536)', async () => {
    const timeouts: (() => void)[] = [];
    const fake = settingsFake({
      modelChange: () =>
        new Promise<boolean>((_resolve, reject) => {
          timeouts.push(() => {
            reject(pairedCallTimedOut());
          });
        }),
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { key, target } = await openPairedChatTab();
    const reads = (): number =>
      fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
    const otherNotice = {
      kind: 'command_failed',
      message: 'Try again.',
      title: 'Message not sent',
      chatId: 'chat-2',
    } as const;

    const pick = useChatStore.getState().setModelAndWait('held-model', target);
    await settle(() => timeouts.length === 1);
    // The chat closes while its change is out, and another chat in the
    // same worktree shows its own failure.
    act(() => {
      useChatStore.setState((state) => {
        const worktreeChat = state.worktreeChats[key];
        if (worktreeChat === undefined) return {};
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...worktreeChat,
              tabs: worktreeChat.tabs.map((tab) =>
                tab.id === target.chatId ? { ...tab, id: 'chat-2' } : tab,
              ),
            },
          },
          chatStateNotices: { ...state.chatStateNotices, [key]: otherNotice },
        };
      });
    });
    const readsBefore = reads();
    timeouts[0]?.();
    await act(async () => {
      await expect(pick).resolves.toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(useChatStore.getState().chatStateNotices[key]).toEqual(otherNotice);
    expect(reads()).toBe(readsBefore);
  });

  it('waits for an account check under way before showing a paired timeout, and shows nothing once another account is confirmed (CAN-8536)', async () => {
    const timeouts: (() => void)[] = [];
    const fake = settingsFake({
      modelChange: () =>
        new Promise<boolean>((_resolve, reject) => {
          timeouts.push(() => {
            reject(pairedCallTimedOut());
          });
        }),
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const account = heldAccountReads();
    guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
    const { key, target } = await openPairedChatTab();
    const notice = (): unknown => useChatStore.getState().chatStateNotices[key];
    // A pick out when a notice that doesn't say why starts an account
    // check, whose answer comes after the pick's deadline.
    const timeOutDuringCheck = async (index: number): Promise<void> => {
      const pick = useChatStore
        .getState()
        .setModelAndWait('held-model', target);
      await settle(() => timeouts.length === index + 1);
      account.hold();
      announceUnexplained();
      expect(isPairedAccountUnconfirmed()).toBe(true);
      timeouts[index]?.();
      await act(async () => {
        await expect(pick).resolves.toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(notice()).toBeUndefined();
    };

    // The same account: the notice shows once it is confirmed.
    await timeOutDuringCheck(0);
    account.answer('acct-1');
    await settle(() => notice() !== undefined);
    expect(notice()).toEqual({
      kind: 'unconfirmed',
      message: 'Your view has been refreshed.',
    });

    // Another account: nothing shows.
    act(() => {
      useChatStore.setState({ chatStateNotices: {} });
    });
    await timeOutDuringCheck(1);
    account.answer('acct-2');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(notice()).toBeUndefined();
  });

  it("changes a paired chat's model on that computer with only the pick, moves it to another provider only on a confirmed switch, and names a refusal under the chat", async () => {
    let answerHeld: ((taken: boolean) => void) | undefined;
    const fake = settingsFake({
      modelChange: (request) =>
        request.model === 'held-model'
          ? new Promise<boolean>((resolve) => {
              answerHeld = resolve;
            })
          : request.model !== 'codex-remote-1',
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { key, target } = await openPairedChatTab();
    const modelChanges = (): unknown[] =>
      fake.invokes
        .filter((call) => call.channel === 'chat:model-change')
        .map((call) => call.args);

    await expect(
      useChatStore.getState().setModelAndWait('remote-alias', target, 'claude'),
    ).resolves.toBe(true);
    // The paired computer's ids, the pick and its harness: never a harness
    // lock, which that computer takes from its saved chat.
    expect(modelChanges()).toEqual([
      [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          model: 'remote-alias',
          executionHarness: 'claude',
        },
      ],
    ]);

    // The switch dialog's Switch chat: the move is confirmed for the harness
    // the dialog showed (CAN-8352), and its transcript line stays on this side.
    await expect(
      useChatStore
        .getState()
        .setModelAndWait('claude-remote-only', target, 'claude', undefined, {
          switchesProvider: true,
          notice: { id: 'n-1', timestamp: 1, text: 'This chat switched.' },
        }),
    ).resolves.toBe(true);
    expect(modelChanges()[1]).toEqual([
      {
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        model: 'claude-remote-only',
        executionHarness: 'claude',
        providerSwitchConfirmed: true,
      },
    ]);

    // A pick the paired computer refuses says so under its chat.
    await expect(
      useChatStore.getState().setModelAndWait('codex-remote-1', target),
    ).resolves.toBe(false);
    expect(modelChanges()).toHaveLength(3);
    expect(useChatStore.getState().chatStateNotices[key]).toEqual({
      kind: 'command_failed',
      message: 'Try again.',
      title: 'Model not changed',
      chatId: target.chatId,
    });

    // A refusal that answers while this window confirms the account waits
    // for the check, then shows for the same account.
    act(() => {
      useChatStore.setState({ chatStateNotices: {} });
    });
    const sameAccount = useChatStore
      .getState()
      .setModelAndWait('held-model', target);
    await settle(() => answerHeld !== undefined);
    setPairedAccountUnconfirmed(true);
    answerHeld?.(false);
    const answeredSameAccount = answerHeld;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    setPairedAccountUnconfirmed(false);
    await act(async () => {
      await sameAccount;
    });
    expect(useChatStore.getState().chatStateNotices[key]?.title).toBe(
      'Model not changed',
    );

    // While a pick is out the picker takes no other write; a refusal that
    // answers during the check that finds another account writes nothing.
    act(() => {
      useChatStore.setState({ chatStateNotices: {} });
    });
    const held = useChatStore.getState().setModelAndWait('held-model', target);
    await settle(() => answerHeld !== answeredSameAccount);
    const chatKey = `${key}/${target.chatId}`;
    expect(pairedModelWriteInFlight(useChatStore.getState(), chatKey)).toBe(
      true,
    );
    setPairedAccountUnconfirmed(true);
    answerHeld?.(false);
    announceCanopyCloudAccountChanged('identity');
    setPairedAccountUnconfirmed(false);
    await act(async () => {
      await held;
    });
    expect(pairedModelWriteInFlight(useChatStore.getState(), chatKey)).toBe(
      false,
    );
    expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
    // This computer's own model change and command channels saw none of it.
    expect(
      localCalls.filter(
        (call) =>
          call.path === 'chat.changeModel' || call.path === 'chat.command',
      ),
    ).toEqual([]);
  });

  it('drops a paired refusal that answers after its chat closed, keeping the notice another chat in that worktree shows', async () => {
    const holders: ((value: unknown) => void)[] = [];
    const hold = <T,>(): Promise<T> =>
      new Promise<T>((resolve) => {
        holders.push(resolve as (value: unknown) => void);
      });
    const fake = settingsFake({
      modelChange: () => hold<boolean>(),
      patch: () => hold<Record<string, unknown>>(),
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { key, target } = await openPairedChatTab();
    const otherNotice = {
      kind: 'command_failed',
      message: 'Try again.',
      title: 'Message not sent',
      chatId: 'chat-2',
    } as const;
    // The chat closes while its change is out, and another chat in the
    // same worktree shows its own failure.
    const closeChatBehindAnother = (): void => {
      act(() => {
        useChatStore.setState((state) => {
          const worktreeChat = state.worktreeChats[key];
          if (worktreeChat === undefined) return {};
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...worktreeChat,
                tabs: worktreeChat.tabs.map((tab) =>
                  tab.id === target.chatId ? { ...tab, id: 'chat-2' } : tab,
                ),
              },
            },
            chatStateNotices: { ...state.chatStateNotices, [key]: otherNotice },
          };
        });
      });
    };

    // A model pick the paired computer refuses after the chat closed.
    const pick = useChatStore.getState().setModelAndWait('held-model', target);
    await settle(() => holders.length === 1);
    closeChatBehindAnother();
    holders[0]?.(false);
    await act(async () => {
      await expect(pick).resolves.toBe(false);
    });
    expect(useChatStore.getState().chatStateNotices[key]).toEqual(otherNotice);

    // An Auto change the paired computer refuses after the chat closed.
    act(() => {
      useChatStore.setState((state) => {
        const worktreeChat = state.worktreeChats[key];
        if (worktreeChat === undefined) return {};
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...worktreeChat,
              tabs: worktreeChat.tabs.map((tab) =>
                tab.id === 'chat-2' ? { ...tab, id: target.chatId } : tab,
              ),
            },
          },
          chatStateNotices: {},
        };
      });
    });
    const auto = useChatStore.getState().setModelSelectionMode('auto', target);
    await settle(() => holders.length === 2);
    closeChatBehindAnother();
    holders[1]?.({ outcome: 'rejected', reason: AUTO_REFUSAL });
    await act(async () => {
      await auto;
    });
    expect(useChatStore.getState().chatStateNotices[key]).toEqual(otherNotice);
  });

  it("turns a paired chat's Auto on through that computer's settings patch, showing only that computer's value and its refusal, and leaves Auto only by a model pick", async () => {
    const answers: ((extra: Record<string, unknown> | undefined) => void)[] =
      [];
    const fake = settingsFake({
      modelChange: () => false,
      patch: () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { key, target } = await openPairedChatTab();
    const patches = (): unknown[] =>
      fake.invokes
        .filter((call) => call.channel === 'chat:command')
        .map((call) => (call.args[0] as ChatCommandEnvelope).command);
    const autoShown = (): boolean =>
      useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === target.chatId)
        ?.modelSelectionMode === 'auto';
    const pending = (): boolean =>
      useChatStore.getState().pendingModelSelectionModes[
        `${key}/${target.chatId}`
      ] !== undefined;
    const answer = async (
      extra: Record<string, unknown> | undefined,
    ): Promise<void> => {
      await act(async () => {
        answers.shift()?.(extra);
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    };

    // While the patch is out the picker is pending and the chip keeps the
    // paired computer's value. Its refusal leaves that value, with its
    // reason under the chat.
    void useChatStore.getState().setModelSelectionMode('auto', target);
    await settle(() => answers.length === 1);
    expect(pending()).toBe(true);
    expect(
      pairedModelWriteInFlight(
        useChatStore.getState(),
        `${key}/${target.chatId}`,
      ),
    ).toBe(true);
    expect(autoShown()).toBe(false);
    await answer({ outcome: 'rejected', reason: AUTO_REFUSAL });
    expect(pending()).toBe(false);
    expect(autoShown()).toBe(false);
    expect(useChatStore.getState().chatStateNotices[key]).toEqual({
      kind: 'command_failed',
      message: AUTO_REFUSAL,
      title: 'Model not changed',
      chatId: target.chatId,
    });
    // The paired computer's words stay out of session replay; the title
    // stays recorded.
    const noticeHost = document.createElement('div');
    document.body.appendChild(noticeHost);
    const noticeRoot: Root = createRoot(noticeHost);
    act(() => {
      noticeRoot.render(
        createElement(ChatStateNotices, {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        }),
      );
    });
    const blocked = noticeHost.querySelector(`.${POSTHOG_REPLAY_BLOCK_CLASS}`);
    expect(blocked?.textContent).toBe(AUTO_REFUSAL);
    expect(noticeHost.textContent).toContain('Model not changed');
    expect(blocked?.textContent).not.toContain('Model not changed');
    act(() => {
      noticeRoot.unmount();
    });
    noticeHost.remove();

    // A push that lands while a patch is out shows as it is, and the late
    // refusal leaves it. A reason that isn't text is never shown. The chat
    // view's subscription delivers the paired computer's pushes.
    const offPushes = pairedComputerChatBackend().chat.onStateChanged(
      (event) => {
        useChatStore.getState().handleChatStateChanged(event);
      },
    );
    void useChatStore.getState().setModelSelectionMode('auto', target);
    await settle(() => answers.length === 1);
    fake.emitUpdate(MAC, {
      type: 'push',
      channel: 'chat:state-changed',
      args: [
        {
          schemaVersion: 1,
          eventId: 'ev-auto-on-there',
          occurredAt: '2026-11-30T05:00:00Z',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          baseRevision: 1,
          revision: 2,
          changes: [
            {
              type: 'tab.metadata_patched',
              tabId: 'chat-1',
              patch: { modelSelectionMode: 'auto' },
            },
          ],
        },
      ],
    });
    await settle(autoShown);
    expect(pending()).toBe(true);
    await answer({ outcome: 'rejected', reason: { text: AUTO_REFUSAL } });
    expect(autoShown()).toBe(true);
    expect(useChatStore.getState().chatStateNotices[key]).toEqual({
      kind: 'command_failed',
      message: 'Try again.',
      title: 'Model not changed',
      chatId: target.chatId,
    });

    // Leaving Auto is picking a model: an Auto-off call sends nothing, so
    // the composer's pick goes out as one model change, and the paired
    // computer's refusal leaves its Auto on.
    await act(async () => {
      void useChatStore.getState().setModelSelectionMode('manual', target);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(patches()).toHaveLength(2);
    await expect(
      useChatStore.getState().setModelAndWait('codex-remote-1', target),
    ).resolves.toBe(false);
    expect(pending()).toBe(false);
    expect(autoShown()).toBe(true);
    expect(
      fake.invokes.filter((call) => call.channel === 'chat:model-change'),
    ).toHaveLength(1);
    expect(patches()).toEqual([
      {
        type: 'chat.patch_tab_settings',
        tabId: 'chat-1',
        patch: { modelSelectionMode: 'auto' },
      },
      {
        type: 'chat.patch_tab_settings',
        tabId: 'chat-1',
        patch: { modelSelectionMode: 'auto' },
      },
    ]);
    offPushes();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  // CAN-8345: plugin editing stays closed for a paired chat until it can
  // pick from that computer's catalog (CAN-8379). Every plugin save goes
  // through saveChatPluginSelections, which refuses a paired chat before
  // any IPC.
  const CURSOR_CATALOG: ModelCatalog = [
    ...REMOTE_CATALOG,
    {
      id: 'cursor-remote',
      label: 'Cursor Remote',
      kind: 'model',
      provider: 'cursor',
      harness: 'cursor',
      available: true,
    },
  ];

  function cursorRowDisabled(
    availability: ReturnType<typeof pairedComputerProviderAvailability>,
    modelId = 'cursor-remote',
  ): boolean {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const catalog = pairedComputerPickerModels(
      CURSOR_CATALOG,
      'claude-remote-only',
    );
    for (const openSignal of [0, 1]) {
      act(() => {
        root.render(
          createElement(RemoteControlModelPicker, {
            catalog,
            currentModel: 'claude-remote-only',
            ...(availability === undefined
              ? {}
              : { providerAvailability: availability }),
            openSignal,
            onSelect: () => undefined,
          }),
        );
      });
    }
    const row = document.querySelector(`[data-model-id="${modelId}"]`);
    const disabled = row?.getAttribute('aria-disabled') === 'true';
    act(() => {
      root.unmount();
    });
    container.remove();
    if (row === null) throw new Error(`${modelId} is not listed`);
    return disabled;
  }

  it("opens a paired computer's managed-runtime models only as that computer reports them ready, from its validated report (CAN-8351)", () => {
    const availability = (): ReturnType<
      typeof pairedComputerProviderAvailability
    > =>
      pairedComputerProviderAvailability(
        usePairedComputerModelCatalogStore.getState(),
        qMac('proj-1'),
      );
    // Without a report, Cursor stays closed.
    expect(cursorRowDisabled(undefined)).toBe(true);
    // Only the managed runtimes count, as true or false: a native Claude or
    // Codex sign-out there never closes rows that AI Credits still run.
    const reported = readPairedProviderAvailability({
      claude: false,
      codex: false,
      cursor: true,
      copilot: 'yes',
      bogus: true,
    });
    expect(reported).toEqual({ cursor: true });
    expect(readPairedProviderAvailability('ready')).toBeUndefined();
    act(() => {
      publishPairedComputerProviderAvailability(MAC, reported);
    });
    expect(availability()).toEqual({ cursor: true });
    expect(cursorRowDisabled(availability())).toBe(false);
    expect(cursorRowDisabled(availability(), 'codex-remote-1')).toBe(false);
    // Another computer's chats never take it.
    expect(
      pairedComputerProviderAvailability(
        usePairedComputerModelCatalogStore.getState(),
        qLinux('proj-1'),
      ),
    ).toBeUndefined();
    act(() => {
      publishPairedComputerProviderAvailability(MAC, { cursor: false });
    });
    expect(cursorRowDisabled(availability())).toBe(true);
    // Forgotten (a failed or missing report): closed again.
    act(() => {
      publishPairedComputerProviderAvailability(MAC, undefined);
    });
    expect(availability()).toBeUndefined();
    expect(cursorRowDisabled(availability())).toBe(true);
  });

  it("forgets a paired computer's provider availability when another account signs in or the computer is unpaired (CAN-8351)", async () => {
    const fake = settingsFake({});
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const availability = (): ReturnType<
      typeof pairedComputerProviderAvailability
    > =>
      pairedComputerProviderAvailability(
        usePairedComputerModelCatalogStore.getState(),
        qMac('proj-1'),
      );
    await openPairedChatTab();
    act(() => {
      publishPairedComputerProviderAvailability(MAC, { cursor: true });
    });
    expect(availability()).toEqual({ cursor: true });

    // Another account signs in: nothing read for the earlier one stays.
    await act(async () => {
      announceCanopyCloudAccountChanged('identity');
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(availability()).toBeUndefined();

    // Set again, then the computer is unpaired: it goes with the pairing.
    await openPairedChatTab();
    act(() => {
      publishPairedComputerProviderAvailability(MAC, { cursor: true });
    });
    expect(availability()).toEqual({ cursor: true });
    await act(async () => {
      useRemoteControlStore.setState({
        hydrated: true,
        state: { ...pairedWithMac, hosts: [] },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(availability()).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  // CAN-8352: the paired computer's own projection of a task's catalog,
  // with each row's harness as that computer runs it.
  const ROUTED_CATALOG: ModelCatalog = [
    ...REMOTE_CATALOG,
    {
      id: 'gpt-remote',
      label: 'GPT Remote',
      kind: 'model',
      provider: 'codex',
      // That computer runs it on OpenCode, whatever its provider says.
      harness: 'opencode',
      available: true,
      harnessChoices: [
        { harness: 'codex', provider: 'codex' },
        { harness: 'opencode', provider: 'opencode' },
      ],
    },
    {
      id: 'llama-remote',
      label: 'Llama Remote',
      kind: 'model',
      provider: 'ollama',
      source: 'ollama',
      harness: 'claude',
      available: true,
      harnessChoices: [{ harness: 'claude', provider: 'ollama' }],
    },
  ];

  /** What the shared picker hands the paired composer for a row's click. */
  function pickedFromPicker(
    catalog: ModelCatalog,
    modelId: string,
    capturedHarness?: AgentExecutionHarness,
    currentModel = 'claude-remote-only',
  ): readonly unknown[] | undefined {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const onSelect = jest.fn<void, [modelId: string, harness?: string]>();
    for (const openSignal of [0, 1]) {
      act(() => {
        root.render(
          createElement(RemoteControlModelPicker, {
            catalog,
            currentModel,
            providerAvailability: { opencode: true },
            ...(capturedHarness === undefined ? {} : { capturedHarness }),
            openSignal,
            onSelect,
          }),
        );
      });
    }
    const row = document.querySelector<HTMLElement>(
      `[data-model-id="${modelId}"]`,
    );
    act(() => {
      row?.click();
    });
    act(() => {
      root.unmount();
    });
    container.remove();
    if (row === null) throw new Error(`${modelId} is not listed`);
    return onSelect.mock.calls[0];
  }

  it("decides a paired pick's switch dialog by the harness that computer runs it on, from that task's own catalog (CAN-8352)", () => {
    // The picker hands over the route the paired computer resolved: GPT
    // Remote on OpenCode, as that computer assigns it, not Codex by label.
    const gpt = pickedFromPicker(ROUTED_CATALOG, 'gpt-remote');
    expect(gpt).toEqual(['gpt-remote', 'opencode']);
    expect(pairedPickedRoute(ROUTED_CATALOG, 'gpt-remote', 'opencode')).toEqual(
      { provider: 'opencode', harness: 'opencode' },
    );
    // An Ollama model on Claude's harness is still Ollama's.
    const llama = pickedFromPicker(ROUTED_CATALOG, 'llama-remote');
    expect(llama).toEqual(['llama-remote', 'claude']);
    expect(pairedPickedRoute(ROUTED_CATALOG, 'llama-remote', 'claude')).toEqual(
      { provider: 'ollama', harness: 'claude' },
    );
    // A pick the picker hands over without a harness, as from a catalog
    // with no harness choices, runs on the row's own harness, and an
    // unlisted model has none to open the dialog by.
    expect(
      pairedPickedRoute(ROUTED_CATALOG, 'codex-remote-1', undefined),
    ).toEqual({ provider: 'codex', harness: 'codex' });
    expect(pairedPickedRoute(ROUTED_CATALOG, 'not-listed', undefined)).toEqual({
      provider: undefined,
      harness: undefined,
    });
  });

  it("keeps a paired OpenCode chat's picks on OpenCode, so a pick from All reaches that computer named for it (CAN-8352)", async () => {
    const catalog: ModelCatalog = [
      {
        id: 'gpt-mixed',
        label: 'GPT Mixed',
        kind: 'model',
        provider: 'codex',
        harness: 'codex',
        available: true,
        harnessChoices: [
          { harness: 'codex', provider: 'codex' },
          { harness: 'opencode', provider: 'opencode' },
        ],
      },
      {
        id: 'codex-only',
        label: 'Codex Only',
        kind: 'model',
        provider: 'codex',
        harness: 'codex',
        available: true,
        harnessChoices: [{ harness: 'codex', provider: 'codex' }],
      },
    ];
    // A chat that runs on OpenCode stays there; others switch providers
    // through the dialog, so nothing locks them.
    const locked = pairedPickerLockedHarness({ executionHarness: 'opencode' });
    expect(locked).toBe('opencode');
    expect(
      pairedPickerLockedHarness({ executionHarness: 'claude' }),
    ).toBeUndefined();
    // A pick from All runs on the row's OpenCode route, and a row with none
    // can't be picked.
    expect(pickedFromPicker(catalog, 'gpt-mixed', locked)).toEqual([
      'gpt-mixed',
      'opencode',
    ]);
    expect(pickedFromPicker(catalog, 'codex-only', locked)).toBeUndefined();
    const route = pairedPickedRoute(catalog, 'gpt-mixed', 'opencode');
    expect(route).toEqual({ provider: 'opencode', harness: 'opencode' });

    // The pick reaches the paired computer named for OpenCode.
    const fake = settingsFake({ modelChange: () => true });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { target } = await openPairedChatTab();
    await expect(
      useChatStore
        .getState()
        .setModelAndWait('gpt-mixed', target, route.harness),
    ).resolves.toBe(true);
    expect(
      fake.invokes
        .filter((call) => call.channel === 'chat:model-change')
        .map((call) => call.args),
    ).toEqual([
      [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          model: 'gpt-mixed',
          executionHarness: 'opencode',
        },
      ],
    ]);
  });

  it('keeps a hosted paired OpenCode chat on its hosted route for a model with a native entry under the same id (CAN-8352)', () => {
    const merged: ModelCatalog = [
      {
        id: 'gpt-current',
        label: 'GPT Current',
        kind: 'model',
        provider: 'codex',
        source: 'codex',
        harness: 'codex',
        available: true,
        harnessChoices: [
          { harness: 'codex', provider: 'codex' },
          { harness: 'opencode', provider: 'opencode' },
        ],
      },
      {
        id: 'opencode/gpt-native-current',
        label: 'GPT Native Current',
        kind: 'model',
        provider: 'opencode',
        source: 'opencode',
        harness: 'opencode',
        available: true,
      },
      {
        id: 'gpt-shared',
        label: 'GPT Shared',
        kind: 'model',
        provider: 'codex',
        source: 'codex',
        harness: 'codex',
        available: true,
        harnessChoices: [
          { harness: 'codex', provider: 'codex' },
          { harness: 'opencode', provider: 'opencode' },
        ],
      },
      {
        id: 'opencode/gpt-shared',
        label: 'GPT Shared',
        kind: 'model',
        provider: 'opencode',
        source: 'opencode',
        harness: 'opencode',
        available: true,
        canonicalModelId: 'gpt-shared',
      },
    ];
    // The chat runs on a hosted route: the pick takes the hosted route, not
    // the native entry its billing guard would refuse.
    expect(
      pickedFromPicker(merged, 'gpt-shared', 'opencode', 'gpt-current'),
    ).toEqual(['gpt-shared', 'opencode']);
    // A native OpenCode chat takes the native entry.
    expect(
      pickedFromPicker(
        merged,
        'gpt-shared',
        'opencode',
        'opencode/gpt-native-current',
      ),
    ).toEqual(['opencode/gpt-shared', 'opencode']);
  });

  it("confirms a paired switch from a catalog with no harness choices for the row's own harness, which that computer accepts (CAN-8352)", async () => {
    const fake = settingsFake({ modelChange: () => true });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { target } = await openPairedChatTab();
    // No row lists choices: the picker hands over the model alone.
    expect(pickedFromPicker(REMOTE_CATALOG, 'codex-remote-1')).toEqual([
      'codex-remote-1',
    ]);
    const route = pairedPickedRoute(
      REMOTE_CATALOG,
      'codex-remote-1',
      undefined,
    );
    expect(route).toEqual({ provider: 'codex', harness: 'codex' });
    // Switch chat names that harness, so the paired computer takes it.
    await expect(
      useChatStore
        .getState()
        .setModelAndWait('codex-remote-1', target, route.harness, undefined, {
          switchesProvider: true,
        }),
    ).resolves.toBe(true);
    expect(
      fake.invokes
        .filter((call) => call.channel === 'chat:model-change')
        .map((call) => call.args),
    ).toEqual([
      [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          model: 'codex-remote-1',
          executionHarness: 'codex',
          providerSwitchConfirmed: true,
        },
      ],
    ]);
  });

  it("offers the thinking levels of the route a paired chat runs on, so OpenCode's empty list never takes Codex's (CAN-8352)", () => {
    const catalog: ModelCatalog = [
      {
        id: 'gpt-remote',
        label: 'GPT Remote',
        kind: 'model',
        provider: 'codex',
        harness: 'codex',
        available: true,
        supportedThinkingLevels: ['low', 'high'],
        harnessChoices: [
          {
            harness: 'codex',
            provider: 'codex',
            supportedThinkingLevels: ['low', 'high'],
          },
          {
            harness: 'opencode',
            provider: 'opencode',
            supportedThinkingLevels: [],
          },
        ],
      },
    ];
    expect(
      pairedChatThinkingLevels(catalog, {
        model: 'gpt-remote',
        executionHarness: 'opencode',
      }),
    ).toEqual([]);
    expect(
      pairedChatThinkingLevels(catalog, {
        model: 'gpt-remote',
        executionHarness: 'codex',
      }),
    ).toEqual(['low', 'high']);
    // The computer stops listing the OpenCode route: a chat saved on it gets
    // OpenCode's own defaults, never the Codex row's levels.
    const withoutOpenCode: ModelCatalog = catalog.map((row) => ({
      ...row,
      harnessChoices: row.harnessChoices?.filter(
        (choice) => choice.harness !== 'opencode',
      ),
    }));
    expect(
      pairedChatThinkingLevels(withoutOpenCode, {
        model: 'gpt-remote',
        executionHarness: 'opencode',
      }),
    ).toEqual(
      getEffectiveSupportedThinkingLevelsForModel(undefined, false, 'opencode'),
    );
  });

  it("confirms a paired switch for the harness the dialog showed, even when that computer's catalog changes while it is open (CAN-8352)", async () => {
    const fake = settingsFake({ modelChange: () => true });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { target } = await openPairedChatTab();
    act(() => {
      publishCatalogFor(target, ROUTED_CATALOG);
    });
    // The dialog opens for GPT Remote on OpenCode.
    const [model, harness] =
      pickedFromPicker(ROUTED_CATALOG, 'gpt-remote') ?? [];
    expect(harness).toBe('opencode');
    // Meanwhile that computer assigns GPT Remote to Codex.
    act(() => {
      publishCatalogFor(
        target,
        ROUTED_CATALOG.map((row) =>
          row.id === 'gpt-remote' ? { ...row, harness: 'codex' } : row,
        ),
      );
    });
    // Switch chat sends the move as confirmed for OpenCode, the harness
    // the person agreed to; that computer runs the harness it is named.
    await expect(
      useChatStore
        .getState()
        .setModelAndWait(String(model), target, 'opencode', undefined, {
          switchesProvider: true,
        }),
    ).resolves.toBe(true);
    expect(
      fake.invokes
        .filter((call) => call.channel === 'chat:model-change')
        .map((call) => call.args),
    ).toEqual([
      [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          model: 'gpt-remote',
          executionHarness: 'opencode',
          providerSwitchConfirmed: true,
        },
      ],
    ]);
  });

  it("says what a paired chat's picker waits for, offers a retry when the read failed, and never shows a failed read as an empty list (CAN-8352)", () => {
    const retry = jest.fn();
    expect(pairedCatalogNotice(undefined, retry)).toEqual({
      title: "Waiting for the paired computer's models",
    });
    expect(pairedCatalogNotice(ROUTED_CATALOG, retry)).toBeUndefined();
    // An empty catalog says so, with a way out, rather than an empty list.
    expect(pairedCatalogNotice([], retry)).toEqual({
      title: 'The paired computer offers no models for this task',
      action: { label: 'Try again', onClick: retry },
    });
    const failed = pairedCatalogNotice('failed', retry);
    expect(failed?.title).toBe("Couldn't load the paired computer's models");

    // The shared picker shows it in place of the list, and its Try again
    // reads the task again.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    for (const openSignal of [0, 1]) {
      act(() => {
        root.render(
          createElement(RemoteControlModelPicker, {
            catalog: pairedComputerPickerModels(
              undefined,
              'claude-remote-only',
            ),
            currentModel: 'claude-remote-only',
            ...(failed === undefined ? {} : { emptyCatalog: failed }),
            openSignal,
            onSelect: () => undefined,
          }),
        );
      });
    }
    const empty = document.querySelector(
      '[data-testid="remote-control-chat-model-catalog-empty"]',
    );
    expect(empty?.textContent).toContain(
      "Couldn't load the paired computer's models",
    );
    act(() => {
      empty
        ?.querySelector<HTMLButtonElement>(
          '[data-testid="remote-control-chat-model-catalog-empty-action"]',
        )
        ?.click();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("forgets a paired task's catalog when another account signs in, an account notice needs checking, or the computer is unpaired (CAN-8352)", async () => {
    const fake = settingsFake({});
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const catalogOf = (target: {
      readonly projectId: string;
      readonly worktreeId: string;
    }): unknown =>
      pairedTaskCatalog(
        usePairedComputerModelCatalogStore.getState(),
        target.projectId,
        target.worktreeId,
      );
    let { target } = await openPairedChatTab();
    act(() => {
      publishCatalogFor(target, ROUTED_CATALOG);
    });
    expect(catalogOf(target)).toBe(ROUTED_CATALOG);

    // A notice that doesn't say why: read again once the account is checked.
    await act(async () => {
      announceCanopyCloudAccountChanged();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(catalogOf(target)).toBeUndefined();

    // Another account signs in: nothing read for the earlier one stays.
    act(() => {
      publishCatalogFor(target, ROUTED_CATALOG);
    });
    await act(async () => {
      announceCanopyCloudAccountChanged('identity');
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(catalogOf(target)).toBeUndefined();

    // The computer is unpaired: it goes with the pairing.
    ({ target } = await openPairedChatTab());
    act(() => {
      publishCatalogFor(target, ROUTED_CATALOG);
    });
    await act(async () => {
      useRemoteControlStore.setState({
        hydrated: true,
        state: { ...pairedWithMac, hosts: [] },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(catalogOf(target)).toBeUndefined();
    expect(localCallsWithPairedIds).toEqual([]);
  });

  it("keeps this computer's Plugins modal closed for a paired chat that may change plugins (CAN-8379)", () => {
    // That modal reads this computer's plugins and writes its selections.
    expect(
      localComposerPluginControls({
        canChangePluginSelections: true,
        cloud: false,
        paired: true,
      }).modal,
    ).toBe(false);
    expect(
      localComposerPluginControls({
        canChangePluginSelections: true,
        cloud: false,
        paired: false,
      }).modal,
    ).toBe(true);
  });

  it("keeps this computer's inline plugin pick off for a paired chat that may change plugins (CAN-8379)", () => {
    // The inline pick lists this computer's marketplaces and writes its
    // selection.
    expect(
      localComposerPluginControls({
        canChangePluginSelections: true,
        cloud: false,
        paired: true,
      }).inlinePick,
    ).toBe(false);
    expect(
      localComposerPluginControls({
        canChangePluginSelections: true,
        cloud: false,
        paired: false,
      }).inlinePick,
    ).toBe(true);
  });

  it("refuses a paired chat's plugin selections before any IPC, so neither computer sees them", async () => {
    const fake = settingsFake({});
    await setOneWindowSwitchForTest(true, fake.api);
    const savedLocally = jest.fn((req: { pluginSelections: unknown }) =>
      Promise.resolve({ pluginSelections: req.pluginSelections }),
    );
    const localChat = (window.api as unknown as { chat: object }).chat;
    guardLocalBridge({
      ...hostBridge,
      chat: { ...localChat, updatePlugins: savedLocally },
    });
    const { target } = await openPairedChatTab();
    const invokesBefore = fake.invokes.length;
    const pluginSelections = {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [{ marketplaceId: 'market-1', pluginName: 'plugin-1' }],
    };
    await expect(
      saveChatPluginSelections({ ...target, pluginSelections }),
    ).rejects.toMatchObject({ code: 'capability_unavailable' });
    expect(fake.invokes.slice(invokesBefore)).toEqual([]);
    expect(savedLocally).not.toHaveBeenCalled();
    expect(localCallsWithPairedIds).toEqual([]);

    // A chat on this computer still saves through this computer's main.
    const local = {
      projectId: 'storefront',
      worktreeId: 'csv-export',
      chatId: 'chat-local',
      pluginSelections,
    };
    await expect(saveChatPluginSelections(local)).resolves.toEqual({
      pluginSelections,
    });
    expect(savedLocally).toHaveBeenCalledWith(local);
  });

  it("opens the model picker and Auto only for a computer that announces settings, and sends no pick that computer doesn't serve or that another account's sign-in overtook", async () => {
    const localCaps = createDesktopCanopyClient().capabilities;
    const capsFor = (
      announced: readonly string[],
    ): ReturnType<typeof pairedComputerScopeCapabilities> =>
      pairedComputerScopeCapabilities(
        localCaps,
        announcedPairedComputerScopeOptions((capability) =>
          announced.includes(capability),
        ),
      );
    expect(capsFor(CONNECTED_FULL.capabilities).chatModelChange).toBe(false);
    expect(capsFor(CONNECTED_WITH_SETTINGS.capabilities).chatModelChange).toBe(
      true,
    );
    // Settings opens the picker alone: plugins wait for their own change.
    expect(
      capsFor(CONNECTED_WITH_SETTINGS.capabilities).chatPluginSelections,
    ).toBe(false);
    expect(capsFor(['settings'])).toBe(capsFor(['settings']));
    // The paired picker's Auto row shows while the paired computer has Auto
    // on, whatever this window's Auto allows, and offers turning it on only
    // where this window can change the chat and Auto is available here.
    const onSelectAuto = jest.fn();
    const availableHere = { selected: false, onSelect: onSelectAuto };
    expect(
      pairedPickerAutoOption({
        canChangeModel: false,
        hostAutoOn: true,
        available: undefined,
        onSelect: onSelectAuto,
      }),
    ).toEqual({ selected: true, onSelect: onSelectAuto });
    expect(
      pairedPickerAutoOption({
        canChangeModel: false,
        hostAutoOn: false,
        available: availableHere,
        onSelect: onSelectAuto,
      }),
    ).toBeUndefined();
    expect(
      pairedPickerAutoOption({
        canChangeModel: true,
        hostAutoOn: false,
        available: availableHere,
        onSelect: onSelectAuto,
      }),
    ).toBe(availableHere);
    expect(capsFor(['settings'])).not.toBe(capsFor(['send']));

    // A computer without settings is asked nothing.
    const fake = settingsFake({
      modelChange: () => true,
      state: CONNECTED_FULL,
    });
    await setOneWindowSwitchForTest(true, fake.api);
    guardLocalBridge(hostBridge);
    const { target } = await openPairedChatTab();
    await expect(
      useChatStore.getState().setModelAndWait('codex-remote-1', target),
    ).resolves.toBe(false);
    await act(async () => {
      await useChatStore.getState().setModelSelectionMode('auto', target);
    });
    expect(
      fake.invokes.filter(
        (call) =>
          call.channel === 'chat:model-change' ||
          call.channel === 'chat:command',
      ),
    ).toEqual([]);

    // A pick made before another account signed in never goes out.
    fake.emitState(MAC, CONNECTED_WITH_SETTINGS);
    const pressed = fenceFor(target.projectId);
    const overtaken = [
      changePairedComputerChatModel(pressed, {
        ...target,
        model: 'codex-remote-1',
        providerSwitchConfirmed: false,
      }),
      setPairedComputerChatModelSelectionMode(pressed, {
        ...target,
        mode: 'auto',
      }),
    ];
    announceCanopyCloudAccountChanged('identity');
    expect(
      (await Promise.allSettled(overtaken)).map((outcome) => outcome.status),
    ).toEqual(['rejected', 'rejected']);
    expect(
      fake.invokes.filter(
        (call) =>
          call.channel === 'chat:model-change' ||
          call.channel === 'chat:command',
      ),
    ).toEqual([]);
    expect(localCallsWithPairedIds).toEqual([]);
  });

  // CAN-8142, through CAN-8207: a computer that announces `modes` takes a
  // thinking level or a speed picked here, one setting per command, on its
  // own chat. Plan mode stays its own (CAN-8360).
  // CAN-8379: a computer that announces `settings` and `pluginCatalog` lets
  // this window pick its chat's plugins from its own catalog. Its ids are
  // that computer's: they go back only to it, in the chat's plugin patch.
  describe("a paired chat's plugins from that computer's catalog (CAN-8379)", () => {
    const CONNECTED_WITH_PLUGINS: PairedComputerState = {
      ...CONNECTED_WITH_SETTINGS,
      capabilities: [...CONNECTED_WITH_SETTINGS.capabilities, 'pluginCatalog'],
    };
    // Its catalog names a marketplace and plugin this computer also has.
    const REMOTE_PLUGIN_CATALOG = {
      collections: [],
      skills: [],
      plugins: [
        {
          marketplaceId: 'local-market',
          pluginName: 'local-plugin',
          name: 'Local Plugin',
          description: 'Same ids as one installed here',
          marketplaceName: 'Market',
          claudeSupported: true,
          codexSupported: true,
        },
      ],
      mcpServers: [],
    };
    const PICKED = {
      collectionIds: ['col-1'],
      bundleIds: ['legacy-1'],
      unresolvedCapabilities: [],
      skillRefs: [
        {
          sourceId: 'src-1',
          skillName: 'skill-1',
          owner: { type: 'organization' as const, organizationId: 'org-1' },
        },
      ],
      pluginRefs: [
        { marketplaceId: 'local-market', pluginName: 'local-plugin' },
      ],
      mcpServerRefs: [{ serverId: 'srv-1', configId: 'cfg-1' }],
    };

    function pluginsFake(
      state: PairedComputerState,
      patch?: (envelope: ChatCommandEnvelope) => Record<string, unknown>,
    ): FakePairedComputersApi {
      return makeFakePairedComputersApi({
        initialState: state,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'plugin-catalog:list') return REMOTE_PLUGIN_CATALOG;
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
              ...patch?.(envelope),
            };
          }
          return undefined;
        },
      });
    }
    const pluginCalls = (fake: FakePairedComputersApi): unknown[] =>
      fake.invokes.filter(
        (call) =>
          call.channel === 'plugin-catalog:list' ||
          call.channel === 'chat:command',
      );
    const localPluginCalls = (): string[] =>
      localCalls
        .map((call) => call.path)
        .filter((path) => /plugin|skill|mcp|marketplace/i.test(path));

    it('opens the picker only where that computer announces settings and pluginCatalog, and reads the catalog only from it', async () => {
      const localCaps = createDesktopCanopyClient().capabilities;
      const capsFor = (announced: readonly string[]): boolean =>
        pairedComputerScopeCapabilities(
          localCaps,
          announcedPairedComputerScopeOptions((capability) =>
            announced.includes(capability),
          ),
        ).chatPluginSelections === true;
      expect(capsFor(['settings'])).toBe(false);
      expect(capsFor(['pluginCatalog'])).toBe(false);
      expect(capsFor(['settings', 'pluginCatalog'])).toBe(true);

      // A computer without pluginCatalog is asked nothing.
      const fake = pluginsFake(CONNECTED_WITH_SETTINGS);
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await openPairedChatTab();
      await expect(
        readPairedComputerPluginCatalog(qMac('proj-1')),
      ).rejects.toMatchObject({ code: 'capability_unavailable' });
      expect(pluginCalls(fake)).toEqual([]);

      fake.emitState(MAC, CONNECTED_WITH_PLUGINS);
      await expect(
        readPairedComputerPluginCatalog(qMac('proj-1')),
      ).resolves.toEqual({
        ...REMOTE_PLUGIN_CATALOG,
        plugins: REMOTE_PLUGIN_CATALOG.plugins.map((row) => ({
          ...row,
          harnessCompatibility: undefined,
        })),
      });
      expect(pluginCalls(fake)).toEqual([
        {
          deviceId: MAC,
          channel: 'plugin-catalog:list',
          args: [{ projectId: 'proj-1' }],
        },
      ]);
      expect(localPluginCalls()).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it("saves a pick only to that computer, in the hosted shape, even when its ids match this computer's plugins", async () => {
      const fake = pluginsFake(CONNECTED_WITH_PLUGINS);
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { target } = await openPairedChatTab();
      await readPairedComputerPluginCatalog(target.projectId);
      await act(async () => {
        await useChatStore
          .getState()
          .setPairedChatPluginSelections(target, PICKED);
      });
      const commands = fake.invokes.filter(
        (call) => call.channel === 'chat:command',
      );
      expect(commands).toHaveLength(1);
      expect(commands[0]?.deviceId).toBe(MAC);
      expect(commands[0]?.args[0]).toMatchObject({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        command: {
          type: 'chat.patch_tab_settings',
          tabId: 'chat-1',
          patch: {
            pluginSelections: {
              // A legacy bundle id folds into the collections.
              collectionIds: ['col-1', 'legacy-1'],
              skillRefs: [{ sourceId: 'src-1', skillName: 'skill-1' }],
              pluginRefs: [
                { marketplaceId: 'local-market', pluginName: 'local-plugin' },
              ],
              mcpServerRefs: [{ serverId: 'srv-1', configId: 'cfg-1' }],
            },
          },
        },
      });
      // Exactly those fields: no owner, legacy or try-it field goes out.
      const sentCommand = commands[0];
      if (sentCommand === undefined) throw new Error('nothing was sent');
      const patch = (
        sentCommand.args[0] as {
          command: { patch: { pluginSelections: Record<string, unknown> } };
        }
      ).command.patch;
      expect(Object.keys(patch)).toEqual(['pluginSelections']);
      expect(Object.keys(patch.pluginSelections).sort()).toEqual([
        'collectionIds',
        'mcpServerRefs',
        'pluginRefs',
        'skillRefs',
      ]);
      // Nothing local reads or writes plugins for it, though the ids match.
      expect(localPluginCalls()).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it("sends nothing for a pick another account's sign-in overtook, and shows a refusal under the chat", async () => {
      const REFUSAL = 'That computer no longer has this plugin.';
      const fake = pluginsFake(CONNECTED_WITH_PLUGINS, (envelope) =>
        (
          envelope.command as {
            patch: { pluginSelections: { collectionIds: string[] } };
          }
        ).patch.pluginSelections.collectionIds.includes('refused')
          ? { outcome: 'rejected', reason: REFUSAL }
          : {},
      );
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();

      await act(async () => {
        await expect(
          useChatStore.getState().setPairedChatPluginSelections(target, {
            ...PICKED,
            collectionIds: ['refused'],
          }),
        ).rejects.toThrow('Plugins not changed');
      });
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'command_failed',
        message: REFUSAL,
        title: 'Plugins not changed',
        chatId: target.chatId,
      });
      // A later Save that lands clears it.
      await act(async () => {
        await useChatStore
          .getState()
          .setPairedChatPluginSelections(target, PICKED);
      });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();

      const sent = fake.invokes.length;
      const pressed = fenceFor(target.projectId);
      const overtaken = setPairedComputerChatPluginSelections(pressed, {
        ...target,
        selections: PICKED,
      });
      announceCanopyCloudAccountChanged('identity');
      await expect(overtaken).rejects.toBeDefined();
      expect(
        fake.invokes
          .slice(sent)
          .filter((call) => call.channel === 'chat:command'),
      ).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('opens the picker on the selection that computer saved, offers no Save before that read, and keeps that selection on Save', async () => {
      const HOST_SELECTIONS = {
        collectionIds: ['col-1'],
        bundleIds: ['legacy-1'],
        skillRefs: [
          {
            sourceId: 'src-1',
            skillName: 'skill-1',
            owner: { type: 'organization', organizationId: 'org-1' },
          },
        ],
        pluginRefs: [
          { marketplaceId: 'local-market', pluginName: 'local-plugin' },
        ],
      };
      let stateRead: 'serve' | 'hold' | 'fail' = 'serve';
      const held: (() => void)[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: CONNECTED_WITH_PLUGINS,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') {
            const snapshot = makeWireSnapshot();
            snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
              ...tab,
              // Off the wire: whatever that computer saved.
              pluginSelections: HOST_SELECTIONS as typeof tab.pluginSelections,
            }));
            if (stateRead === 'fail')
              return Promise.reject(new Error('read failed'));
            if (stateRead === 'hold')
              return new Promise((resolve) => {
                held.push(() => resolve(snapshot));
              });
            return snapshot;
          }
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'plugin-catalog:list') return REMOTE_PLUGIN_CATALOG;
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      // That computer's selection never reaches this window's chat tab.
      expect(
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.pluginSelections,
      ).toBeUndefined();

      const container = document.createElement('div');
      document.body.appendChild(container);
      let root: Root = createRoot(container);
      const save = (): HTMLButtonElement | null =>
        document.querySelector<HTMLButtonElement>(
          '[data-testid="remote-control-plugins-save"]',
        );
      const commands = (): InvokeCall[] =>
        fake.invokes.filter((call) => call.channel === 'chat:command');
      stateRead = 'hold';
      act(() => {
        root.render(
          createElement(PairedChatPluginsPicker, {
            target,
            onClose: () => undefined,
          }),
        );
      });
      await settle(() => held.length === 1);
      expect(save()).toBeNull();
      await act(async () => {
        held.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      await settle(() => save() !== null);
      expect(save()?.disabled).toBe(false);
      act(() => save()?.click());
      await settle(() => commands().length === 1);
      const saved = commands()[0];
      if (saved === undefined) throw new Error('nothing was saved');
      expect(
        (
          saved.args[0] as {
            command: { patch: { pluginSelections: unknown } };
          }
        ).command.patch.pluginSelections,
      ).toEqual({
        collectionIds: ['col-1', 'legacy-1'],
        skillRefs: [{ sourceId: 'src-1', skillName: 'skill-1' }],
        pluginRefs: [
          { marketplaceId: 'local-market', pluginName: 'local-plugin' },
        ],
      });

      // A failed read offers no Save to make from an empty selection.
      act(() => root.unmount());
      root = createRoot(container);
      stateRead = 'fail';
      act(() => {
        root.render(
          createElement(PairedChatPluginsPicker, {
            target,
            onClose: () => undefined,
          }),
        );
      });
      await settle(() => save() !== null);
      expect(save()?.disabled).toBe(true);
      act(() => save()?.click());
      expect(commands()).toHaveLength(1);
      act(() => root.unmount());
      container.remove();
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('reads one ref per id pair, so owner variants never push a selection past the hosted limit', () => {
      // 60 connectors, each saved as a personal and an organization variant.
      const variants = Array.from({ length: 60 }, (_, index) => [
        { serverId: `server-${index}`, configId: 'default' },
        {
          serverId: `server-${index}`,
          configId: 'default',
          owner: { type: 'organization', organizationId: 'org-1' },
        },
      ]).flat();
      const read = pairedPluginSelections({
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: variants,
      });
      expect(read?.mcpServerRefs).toHaveLength(60);
    });

    it('reopened while a Save is in flight, reads only once that Save lands, so the next Save keeps it', async () => {
      // That computer's saved selection, replaced by each Save it applies.
      let stored: unknown = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      };
      const held: (() => void)[] = [];
      let reads = 0;
      const fake = makeFakePairedComputersApi({
        initialState: CONNECTED_WITH_PLUGINS,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') {
            reads += 1;
            const snapshot = makeWireSnapshot();
            snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
              ...tab,
              pluginSelections: stored as typeof tab.pluginSelections,
            }));
            return snapshot;
          }
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'plugin-catalog:list') return REMOTE_PLUGIN_CATALOG;
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return new Promise((resolve) => {
              held.push(() => {
                stored = (
                  envelope.command as { patch: { pluginSelections: unknown } }
                ).patch.pluginSelections;
                resolve({
                  commandId: envelope.commandId,
                  revision: 2,
                  outcome: 'applied',
                });
              });
            });
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { target } = await openPairedChatTab();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const save = (): HTMLButtonElement | null =>
        document.querySelector<HTMLButtonElement>(
          '[data-testid="remote-control-plugins-save"]',
        );
      const mount = (): Root => {
        const root = createRoot(container);
        act(() => {
          root.render(
            createElement(PairedChatPluginsPicker, {
              target,
              onClose: () => undefined,
            }),
          );
        });
        return root;
      };
      const sentSelections = (): unknown[] =>
        fake.invokes
          .filter((call) => call.channel === 'chat:command')
          .map(
            (call) =>
              (
                call.args[0] as {
                  command: { patch: { pluginSelections: unknown } };
                }
              ).command.patch.pluginSelections,
          );

      // Pick that computer's plugin and Save; the Save stays in flight.
      const first = mount();
      await settle(() => save() !== null);
      act(() =>
        document
          .querySelector<HTMLElement>(
            '[data-testid="remote-control-plugins-row-checkbox"]',
          )
          ?.click(),
      );
      act(() => save()?.click());
      await settle(() => held.length === 1);
      act(() => first.unmount());

      // Reopened meanwhile: nothing is read until that Save lands.
      const readsBefore = reads;
      const second = mount();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).toBe(readsBefore);
      await act(async () => {
        held.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      await settle(() => save() !== null && !save()?.disabled);
      expect(reads).toBe(readsBefore + 1);
      // The next Save starts from what the first one saved.
      act(() => save()?.click());
      await settle(() => held.length === 1);
      expect(sentSelections()[1]).toEqual(sentSelections()[0]);
      expect(sentSelections()[0]).toMatchObject({
        pluginRefs: [
          { marketplaceId: 'local-market', pluginName: 'local-plugin' },
        ],
      });
      await act(async () => {
        held.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      act(() => second.unmount());
      container.remove();
    });

    it("opens its picker in a popped-out chat's own window", async () => {
      const fake = pluginsFake(CONNECTED_WITH_PLUGINS);
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { target } = await openPairedChatTab();
      // The popped-out window's document.
      const popout = document.implementation.createHTMLDocument('pop-out');
      const container = popout.createElement('div');
      popout.body.appendChild(container);
      const root: Root = createRoot(container);
      act(() => {
        root.render(
          createElement(PairedChatPluginsPicker, {
            target,
            onClose: () => undefined,
            ownerDocument: popout,
          }),
        );
      });
      const saveIn = (doc: Document): Element | null =>
        doc.querySelector('[data-testid="remote-control-plugins-save"]');
      await settle(() => saveIn(popout) !== null);
      expect(saveIn(document)).toBeNull();
      act(() => root.unmount());
    });
  });

  describe('thinking level and speed (CAN-8142)', () => {
    const CONNECTED_WITH_MODES: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'modes'],
    };
    // The paired computer's own refusal for a chat its Claude terminal runs.
    const TERMINAL_REFUSAL =
      'This chat runs in a terminal on the other computer. Change it there.';
    // That computer's catalog lists the chat's model with two levels.
    const MODES_MODEL_SNAPSHOT: ModelRegistrySnapshot = {
      ...REMOTE_MODEL_SNAPSHOT,
      codex: [
        {
          id: 'codex-remote-1',
          label: 'Codex Remote',
          description: 'Paired Mac Codex',
          supportedThinkingLevels: ['low', 'high'],
        },
      ],
    };
    const MODES_CATALOG: ModelCatalog = REMOTE_CATALOG.map((row) =>
      row.id === 'codex-remote-1'
        ? { ...row, supportedThinkingLevels: ['low', 'high'] }
        : row,
    );

    // That computer's own refusal for a speed on a chat not on Codex.
    const SPEED_REFUSAL = 'Speed applies only to chats on Codex.';

    /** The chat as that computer holds it: on Codex unless told otherwise. */
    function modesSnapshot(
      providerType: 'codex' | 'claude',
      tabOverrides?: Record<string, unknown>,
    ): ChatStateSnapshot {
      const snapshot = makeWireSnapshot({ model: 'codex-remote-1' });
      snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
        ...tab,
        providerType,
        // Values off the wire: whatever the other computer sent.
        ...(tabOverrides as Partial<typeof tab> | undefined),
      }));
      return snapshot;
    }

    function modesFake(options?: {
      readonly state?: PairedComputerState;
      readonly providerType?: 'codex' | 'claude';
      readonly tab?: Record<string, unknown>;
      readonly answer?: (
        envelope: ChatCommandEnvelope,
      ) => Record<string, unknown> | undefined;
    }): FakePairedComputersApi {
      const providerType = options?.providerType ?? 'codex';
      return makeFakePairedComputersApi({
        initialState: options?.state ?? CONNECTED_WITH_MODES,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state')
            return modesSnapshot(providerType, options?.tab);
          if (channel === 'model-registry:get') return MODES_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            const command = envelope.command as {
              patch?: { modelConfig?: { speed?: unknown } };
            };
            // As that computer decides on the saved chat: a speed only on
            // Codex.
            const refused =
              command.patch?.modelConfig?.speed !== undefined &&
              providerType !== 'codex';
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: refused ? 'rejected' : 'applied',
              ...(refused ? { reason: SPEED_REFUSAL } : {}),
              ...options?.answer?.(envelope),
            };
          }
          return undefined;
        },
      });
    }

    const patchesSent = (fake: FakePairedComputersApi): unknown[] =>
      fake.invokes
        .filter((call) => call.channel === 'chat:command')
        .map((call) => (call.args[0] as ChatCommandEnvelope).command);

    async function flush(): Promise<void> {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }

    it('opens thinking and speed only for a computer that announces modes, and never plan mode', () => {
      const localCaps = createDesktopCanopyClient().capabilities;
      const capsFor = (
        announced: readonly string[],
      ): ReturnType<typeof pairedComputerScopeCapabilities> =>
        pairedComputerScopeCapabilities(
          localCaps,
          announcedPairedComputerScopeOptions((capability) =>
            announced.includes(capability),
          ),
        );
      const withoutModes = capsFor(CONNECTED_WITH_SETTINGS.capabilities);
      expect(withoutModes.chatThinkingLevel).toBe(false);
      expect(withoutModes.chatFastMode).toBe(false);
      const withModes = capsFor(CONNECTED_WITH_MODES.capabilities);
      expect(withModes.chatThinkingLevel).toBe(true);
      expect(withModes.chatFastMode).toBe(true);
      expect(withModes.chatWorkflows?.planMode).toBe(false);
      // Modes opens these two alone.
      expect(withModes.chatModelChange).toBe(false);
      expect(capsFor(['modes'])).toBe(capsFor(['modes']));
      expect(capsFor(['modes'])).not.toBe(capsFor(['settings']));
    });

    it('keeps the thinking levels the computer lists, absent as absent and a malformed list as none', () => {
      // The paired catalog is read with the web's one validator (CAN-8352).
      const levelsOf = (value?: unknown): unknown =>
        readModelCatalogPayload({
          availableModels: [
            {
              id: 'codex-remote-1',
              label: 'Codex Remote',
              kind: 'model',
              provider: 'codex',
              available: true,
              ...(value === undefined
                ? {}
                : { supportedThinkingLevels: value }),
            },
          ],
        })?.[0]?.supportedThinkingLevels;
      expect(levelsOf(['low', 'high'])).toEqual(['low', 'high']);
      // None sent: the harness's default levels apply.
      expect(levelsOf()).toBeUndefined();
      // An empty list means no thinking control, and so does a malformed
      // one, which fails safe rather than offering levels it can't vouch for.
      expect(levelsOf([])).toEqual([]);
      expect(levelsOf(['low', 'bogus'])).toEqual([]);
      expect(levelsOf('high')).toEqual([]);
    });

    it("sends a thinking level or a speed picked here as one setting, changing nothing here until that computer's push, and no cycle", async () => {
      const fake = modesFake();
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      publishCatalogFor(target, MODES_CATALOG);
      const shownTab = (): ChatTab | undefined =>
        useChatStore
          .getState()
          .worktreeChats[key]?.tabs.find((tab) => tab.id === target.chatId);
      const before = {
        thinkingLevel: shownTab()?.thinkingLevel,
        modelConfig: shownTab()?.modelConfig,
      };

      await act(async () => {
        await useChatStore.getState().setThinkingLevel('low', target);
      });
      await act(async () => {
        await useChatStore.getState().setSpeed('fast', target);
      });
      await settle(() => patchesSent(fake).length === 2);
      expect(patchesSent(fake)).toEqual([
        {
          type: 'chat.patch_tab_settings',
          tabId: 'chat-1',
          patch: { modelConfig: { thinkingLevel: 'low' } },
        },
        {
          type: 'chat.patch_tab_settings',
          tabId: 'chat-1',
          patch: { modelConfig: { speed: 'fast' } },
        },
      ]);
      // The thinking cycle (and its shortcut) stays inert for a paired chat
      // (CAN-8414): nothing is sent, and nothing changes here.
      act(() => {
        useChatStore.getState().cycleThinkingLevel(target);
      });
      await flush();
      expect(patchesSent(fake)).toHaveLength(2);
      // Nothing changed here: the paired computer's push shows its value.
      expect({
        thinkingLevel: shownTab()?.thinkingLevel,
        modelConfig: shownTab()?.modelConfig,
      }).toEqual(before);
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      expect(localClaudeTerminalCalls).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('offers the speed-only panel for a paired model that lists no effort levels but runs fast mode', () => {
      // Another computer's model, or a cloud one, that runs fast mode with
      // no effort levels: speed alone.
      expect(
        composerEffortControl({
          effortVisible: false,
          supportsFastMode: true,
          runsElsewhere: true,
        }),
      ).toBe('speed-only');
      expect(
        composerEffortControl({
          effortVisible: true,
          supportsFastMode: true,
          runsElsewhere: true,
        }),
      ).toBe('effort');
      // No fast mode, or this computer's own chat: no speed-only panel.
      expect(
        composerEffortControl({
          effortVisible: false,
          supportsFastMode: false,
          runsElsewhere: true,
        }),
      ).toBe('none');
      expect(
        composerEffortControl({
          effortVisible: false,
          supportsFastMode: true,
          runsElsewhere: false,
        }),
      ).toBe('none');
    });

    it("shows that computer's refusal of a speed on a chat not on Codex", async () => {
      const fake = modesFake({ providerType: 'claude' });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      await act(async () => {
        await useChatStore.getState().setSpeed('fast', target);
      });
      expect(patchesSent(fake)).toHaveLength(1);
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'command_failed',
        message: SPEED_REFUSAL,
        title: 'Change not saved',
        chatId: target.chatId,
      });
    });

    it("shows that computer's refusal under the chat", async () => {
      const fake = modesFake({
        answer: () => ({ outcome: 'rejected', reason: TERMINAL_REFUSAL }),
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      await act(async () => {
        await useChatStore.getState().setThinkingLevel('high', target);
      });
      expect(patchesSent(fake)).toHaveLength(1);
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'command_failed',
        message: TERMINAL_REFUSAL,
        title: 'Change not saved',
        chatId: target.chatId,
      });
    });

    it('clears its refusal once a later pick is saved, and a late answer to an earlier pick never brings it back', async () => {
      // Each pick waits for an answer the test gives.
      const answers: ((outcome: Record<string, unknown>) => void)[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: CONNECTED_WITH_MODES,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return modesSnapshot('codex');
          if (channel === 'model-registry:get') return MODES_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return new Promise((resolve) => {
              answers.push((outcome) =>
                resolve({
                  commandId: envelope.commandId,
                  revision: 2,
                  ...outcome,
                }),
              );
            });
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      const notice = (): unknown =>
        useChatStore.getState().chatStateNotices[key];
      const answer = async (
        index: number,
        outcome: Record<string, unknown>,
      ): Promise<void> => {
        await act(async () => {
          answers[index]?.(outcome);
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      };

      // Refused: the reason shows.
      void useChatStore.getState().setThinkingLevel('high', target);
      await settle(() => answers.length === 1);
      await answer(0, { outcome: 'rejected', reason: TERMINAL_REFUSAL });
      expect(notice()).toEqual({
        kind: 'command_failed',
        message: TERMINAL_REFUSAL,
        title: 'Change not saved',
        chatId: target.chatId,
      });

      // Two more picks; the later one is saved first and clears it, and the
      // earlier one's late refusal doesn't bring it back.
      void useChatStore.getState().setThinkingLevel('low', target);
      void useChatStore.getState().setThinkingLevel('high', target);
      await settle(() => answers.length === 3);
      await answer(2, { outcome: 'applied' });
      expect(notice()).toBeUndefined();
      await answer(1, { outcome: 'rejected', reason: TERMINAL_REFUSAL });
      expect(notice()).toBeUndefined();
    });

    it("offers the harness defaults for a paired model the computer lists no levels for, never this computer's catalog", () => {
      expect(pairedComputerOfferedThinkingLevels(undefined, 'codex')).toEqual(
        getEffectiveSupportedThinkingLevelsForModel(undefined, false, 'codex'),
      );
      expect(pairedComputerOfferedThinkingLevels(undefined, 'claude')).toEqual(
        getEffectiveSupportedThinkingLevelsForModel(undefined, false, 'claude'),
      );
      // Listed, the computer's own list; listed empty, no levels.
      expect(pairedComputerOfferedThinkingLevels(['low'], 'codex')).toEqual([
        'low',
      ]);
      expect(pairedComputerOfferedThinkingLevels([], 'codex')).toEqual([]);
    });

    it('keeps a refusal that waited on the account check from showing once a later pick is out', async () => {
      const answers: ((outcome: Record<string, unknown>) => void)[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: CONNECTED_WITH_MODES,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return modesSnapshot('codex');
          if (channel === 'model-registry:get') return MODES_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return new Promise((resolve) => {
              answers.push((outcome) =>
                resolve({
                  commandId: envelope.commandId,
                  revision: 2,
                  ...outcome,
                }),
              );
            });
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      const notice = (): unknown =>
        useChatStore.getState().chatStateNotices[key];

      // The first pick is out; the account check starts before its refusal
      // arrives, so the refusal waits on it.
      void useChatStore.getState().setThinkingLevel('high', target);
      await settle(() => answers.length === 1);
      setPairedAccountUnconfirmed(true);
      await act(async () => {
        answers[0]?.({ outcome: 'rejected', reason: TERMINAL_REFUSAL });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      // A later pick, made while the check runs, goes out once it settles.
      void useChatStore.getState().setThinkingLevel('low', target);
      setPairedAccountUnconfirmed(false);
      await settle(() => answers.length === 2);
      // The earlier refusal doesn't show for the later pick.
      expect(notice()).toBeUndefined();
      await act(async () => {
        answers[1]?.({ outcome: 'applied' });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(notice()).toBeUndefined();
    });

    it('offers the levels of the harness that runs the chat, and an empty list for one this window does not know', async () => {
      // A model from Ollama's catalog that the chat runs on Codex.
      const fake = modesFake({
        tab: {
          model: 'ollama-remote-only',
          providerType: 'ollama',
          capturedHarness: 'codex',
          // At Codex's top level: Ollama's list would step on to Max.
          thinkingLevel: 'xhigh',
          modelConfig: { thinkingLevel: 'xhigh' },
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { key, target } = await openPairedChatTab();
      publishCatalogFor(target, MODES_CATALOG);
      const codexLevels = getEffectiveSupportedThinkingLevelsForModel(
        undefined,
        false,
        'codex',
      );
      const shownTab = useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find((tab) => tab.id === target.chatId);
      if (shownTab === undefined)
        throw new Error('the paired chat is not open');
      // The composer's one source: Codex's levels, never Ollama's Max.
      const offered = pairedChatThinkingLevels(MODES_CATALOG, shownTab);
      expect(offered).toEqual(codexLevels);
      expect(offered).not.toContain('max');

      // A harness this window doesn't know offers no levels, never a crash.
      expect(
        pairedComputerOfferedThinkingLevels(undefined, 'a-newer-harness'),
      ).toEqual([]);
      expect(
        pairedChatHarness({ providerType: 'ollama', capturedHarness: 'codex' }),
      ).toBe('codex');
      expect(pairedChatHarness({ providerType: 'a-newer-harness' })).toBe(
        undefined,
      );
    });

    it('asks a computer without modes nothing', async () => {
      const fake = modesFake({ state: CONNECTED_WITH_SETTINGS });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const { target } = await openPairedChatTab();
      await act(async () => {
        await useChatStore.getState().setThinkingLevel('high', target);
        await useChatStore.getState().setSpeed('fast', target);
      });
      await flush();
      expect(patchesSent(fake)).toEqual([]);
      expect(localClaudeTerminalCalls).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });
  });

  // CAN-8567: New chat for a task on another computer. That computer creates
  // the chat, with its own defaults, when it announces `createChat`; this
  // window drafts nothing, and opens the chat when that computer's push
  // brings it.
  describe('New chat (CAN-8567)', () => {
    const CONNECTED_WITH_CREATE: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'createChat'],
    };
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    const key = `${scope.projectId}/${scope.worktreeId}`;

    function createFake(options?: {
      readonly state?: PairedComputerState;
      readonly answer?: (
        envelope: ChatCommandEnvelope,
      ) => Record<string, unknown> | Promise<Record<string, unknown>>;
      /** The task has no chats yet. */
      readonly empty?: boolean;
      /** A read after a create includes the chat it created. */
      readonly readsCreated?: boolean;
    }): FakePairedComputersApi {
      let createdTabId: string | undefined;
      return makeFakePairedComputersApi({
        initialState: options?.state ?? CONNECTED_WITH_CREATE,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') {
            const snapshot = makeWireSnapshot();
            if (options?.readsCreated === true && createdTabId !== undefined)
              return {
                ...snapshot,
                revision: 3,
                tabsFile: {
                  ...snapshot.tabsFile,
                  revision: 3,
                  tabs: [
                    ...snapshot.tabsFile.tabs,
                    {
                      id: createdTabId,
                      kind: 'chat',
                      title: 'New chat',
                      providerType: 'claude',
                      model: 'claude-remote-only',
                      approvalMode: 'ask',
                      createdAt: '2026-12-01T17:00:00Z',
                      messages: [],
                    },
                  ],
                },
                runtimeByChatId: {
                  ...snapshot.runtimeByChatId,
                  [createdTabId]: { status: 'idle', queuedMessageIds: [] },
                },
              };
            if (options?.empty !== true) return snapshot;
            return {
              ...snapshot,
              tabsFile: { ...snapshot.tabsFile, activeTabId: '', tabs: [] },
              runtimeByChatId: {},
            };
          }
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            const command = envelope.command as { tabId?: unknown };
            if (typeof command.tabId === 'string') createdTabId = command.tabId;
            return Promise.resolve(options?.answer?.(envelope)).then(
              (extra) => ({
                commandId: envelope.commandId,
                revision: 2,
                outcome: 'applied',
                ...extra,
              }),
            );
          }
          return undefined;
        },
      });
    }

    const createsSent = (fake: FakePairedComputersApi): unknown[] =>
      fake.invokes
        .filter((call) => call.channel === 'chat:command')
        .map((call) => (call.args[0] as ChatCommandEnvelope).command);

    /** The id the window chose for its New chat, as that computer knows it. */
    function sentTabId(fake: FakePairedComputersApi): string {
      const command = createsSent(fake)[0] as { tabId?: unknown } | undefined;
      if (typeof command?.tabId !== 'string') throw new Error('no create');
      return command.tabId;
    }

    /** That computer's push of the chat it created. */
    function pushCreatedChat(
      fake: FakePairedComputersApi,
      tabId: string,
    ): void {
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: `ev-created-${tabId}`,
            occurredAt: '2026-12-01T17:00:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'tab.upserted',
                tab: {
                  id: tabId,
                  kind: 'chat',
                  title: 'New chat',
                  providerType: 'claude',
                  model: 'claude-remote-only',
                  approvalMode: 'ask',
                  createdAt: '2026-12-01T17:00:00Z',
                  messages: [],
                },
              },
            ],
          },
        ],
      });
    }

    const tabIds = (): string[] =>
      (useChatStore.getState().worktreeChats[key]?.tabs ?? []).map(
        (tab) => tab.id,
      );

    let stopPushes: (() => void) | undefined;
    afterEach(() => {
      stopPushes?.();
      stopPushes = undefined;
      usePanelLayoutStore.getState().disposeLayout(key);
    });

    async function openWith(
      fake: FakePairedComputersApi,
      options?: { readonly empty?: boolean },
    ): Promise<void> {
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      if (options?.empty === true) {
        await resetAccountBaseline();
        useChatStore
          .getState()
          .openPairedChat(scope.projectId, scope.worktreeId);
        await useChatStore
          .getState()
          .hydrateChatScopeRevisioned(scope.projectId, scope.worktreeId);
        await settle(
          () => useChatStore.getState().worktreeChats[key] !== undefined,
        );
      } else {
        await openPairedChatTab();
      }
      stopPushes = pairedComputerChatBackend().chat.onStateChanged((event) => {
        useChatStore.getState().handleChatStateChanged(event);
      });
    }

    it('opens New chat only for a computer that announces createChat, and never renaming or closing its chats', async () => {
      const localCaps = createDesktopCanopyClient().capabilities;
      const capsFor = (
        announced: readonly string[],
      ): ReturnType<typeof pairedComputerScopeCapabilities> =>
        pairedComputerScopeCapabilities(
          localCaps,
          announcedPairedComputerScopeOptions((capability) =>
            announced.includes(capability),
          ),
        );
      expect(capsFor(CONNECTED_FULL.capabilities).chatTabCreation).toBe(false);
      const withCreate = capsFor(CONNECTED_WITH_CREATE.capabilities);
      expect(withCreate.chatTabCreation).toBe(true);
      expect(withCreate.chatTabManagement).toBe(false);
      expect(withCreate.chatRootTabLifecycle).toBe(false);

      // The table's one capability-conditional row follows the computer.
      const fake = createFake({ state: CONNECTED_FULL });
      await openWith(fake);
      expect(pairedTaskBlocksCommand('new-chat-tab', scope.projectId)).toBe(
        true,
      );
      act(() => {
        fake.emitState(MAC, CONNECTED_WITH_CREATE);
      });
      expect(pairedTaskBlocksCommand('new-chat-tab', scope.projectId)).toBe(
        false,
      );
      expect(pairedTaskBlocksCommand('close-chat-tab', scope.projectId)).toBe(
        true,
      );
    });

    it("asks that computer to create the chat, drafts nothing here, and opens it when that computer's push brings it", async () => {
      const fake = createFake();
      await openWith(fake);
      const before = tabIds();

      act(() => {
        createChatFromPress(scope);
      });
      await settle(() => createsSent(fake).length === 1);
      // Only the new chat's id: that computer gives it its own defaults.
      expect(createsSent(fake)).toEqual([
        { type: 'chat.create_tab', tabId: sentTabId(fake) },
      ]);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(tabIds()).toEqual(before);

      const chatId = qMac(sentTabId(fake));
      act(() => {
        pushCreatedChat(fake, sentTabId(fake));
      });
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.activeTabId === chatId,
      );
      expect(tabIds()).toEqual([...before, chatId]);
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('creates it on that computer from the new-tab shortcut, as for a task on this computer', async () => {
      const fake = createFake();
      await openWith(fake);
      expect(useChatStore.getState().selectedWorktree).toBeNull();
      useNavigationStore.setState({
        activePage: 'main',
        commandPaletteOpen: false,
      });
      act(() => {
        handleGlobalShortcutKeyDown({
          key: 't',
          code: '',
          ctrlKey: true,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          isComposing: false,
          preventDefault: () => undefined,
          target: document.body,
        });
      });
      await settle(() => createsSent(fake).length === 1);
      expect(useNavigationStore.getState().commandPaletteOpen).toBe(false);
    });

    it("places the chat's panel in the group whose + was pressed", async () => {
      const fake = createFake();
      await openWith(fake);
      const chatTabId = useChatStore.getState().worktreeChats[key]?.activeTabId;
      usePanelLayoutStore.getState().initializeLayout(key, {
        orientation: 'horizontal',
        groups: [
          { groupId: 'group-left', kind: 'chat', instance: { chatTabId } },
          { groupId: 'group-right', kind: 'file-explorer' },
        ],
        containerSize: { width: 1200, height: 800 },
      });

      act(() => {
        addChatPanelToGroup(key, 'group-right');
      });
      await settle(() => createsSent(fake).length === 1);
      const chatId = qMac(sentTabId(fake));
      act(() => {
        pushCreatedChat(fake, sentTabId(fake));
      });
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.activeTabId === chatId,
      );
      const group =
        usePanelLayoutStore.getState().layouts[key]?.groups['group-right'];
      expect(
        group?.tabs.some((tab) => tab.instance?.chatTabId === chatId),
      ).toBe(true);
    });

    it("shows that computer's refusal under the task, and opens nothing", async () => {
      const refusal = 'This task is archived on the other computer.';
      const fake = createFake({
        answer: () => ({ outcome: 'rejected', reason: refusal }),
      });
      await openWith(fake);
      const before = tabIds();
      act(() => {
        createChatFromPress(scope);
      });
      await settle(
        () => useChatStore.getState().chatStateNotices[key] !== undefined,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'command_failed',
        title: 'Chat not created',
        message: refusal,
      });
      expect(tabIds()).toEqual(before);
    });

    /** A push past a revision gap: the task is read again whole. */
    function pushGap(fake: FakePairedComputersApi): void {
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'ev-gap',
            occurredAt: '2026-12-01T17:00:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 2,
            revision: 3,
            changes: [],
          },
        ],
      });
    }

    it('opens a chat that comes in a read after a revision gap, not a push', async () => {
      const fake = createFake({ readsCreated: true });
      await openWith(fake);
      act(() => {
        createChatFromPress(scope);
      });
      await settle(() => createsSent(fake).length === 1);
      const chatId = qMac(sentTabId(fake));
      act(() => {
        pushGap(fake);
      });
      await settle(() => tabIds().includes(chatId));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(useChatStore.getState().worktreeChats[key]?.activeTabId).toBe(
        chatId,
      );
    });

    it('opens no chat that is removed before it can be opened', async () => {
      const fake = createFake();
      await openWith(fake);
      act(() => {
        createChatFromPress(scope);
      });
      await settle(() => createsSent(fake).length === 1);
      const tabId = sentTabId(fake);
      act(() => {
        pushCreatedChat(fake, tabId);
        fake.emitUpdate(MAC, {
          type: 'push',
          channel: 'chat:state-changed',
          args: [
            {
              schemaVersion: 1,
              eventId: `ev-removed-${tabId}`,
              occurredAt: '2026-12-01T17:00:01Z',
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              baseRevision: 2,
              revision: 3,
              changes: [{ type: 'tab.removed', tabId }],
            },
          ],
        });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(tabIds()).not.toContain(qMac(tabId));
      expect(useChatStore.getState().worktreeChats[key]?.activeTabId).not.toBe(
        qMac(tabId),
      );
    });

    it('writes no refusal for an account that changed after the fence check', async () => {
      const fake = createFake({
        answer: () => ({ outcome: 'rejected', reason: 'Busy.' }),
      });
      await openWith(fake);
      // The account changes in the same tick as the check that passed.
      const check = jest
        .spyOn(pairedCallTimeout, 'pairedNoticeFenceHolds')
        .mockImplementation((fence) => {
          const holds = fence.isCurrent();
          announceCanopyCloudAccountChanged('identity');
          return Promise.resolve(holds);
        });
      try {
        act(() => {
          createChatFromPress(scope);
        });
        await settle(() => check.mock.calls.length === 1);
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      } finally {
        check.mockRestore();
      }
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it("clears an earlier New chat's refusal when a retry's chat arrives", async () => {
      let creates = 0;
      const fake = createFake({
        answer: () => {
          creates += 1;
          return creates === 1
            ? { outcome: 'rejected', reason: 'Busy on the other computer.' }
            : {};
        },
      });
      await openWith(fake);
      act(() => {
        createChatFromPress(scope);
      });
      await settle(
        () => useChatStore.getState().chatStateNotices[key] !== undefined,
      );
      act(() => {
        createChatFromPress(scope);
      });
      await settle(() => createsSent(fake).length === 2);
      const retry = createsSent(fake)[1] as { tabId?: unknown };
      if (typeof retry.tabId !== 'string') throw new Error('no retry');
      const retryId = retry.tabId;
      act(() => {
        pushCreatedChat(fake, retryId);
      });
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.activeTabId ===
          qMac(retryId),
      );
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it.each([
      ['its answer never comes', true],
      ['it accepts but its push never brings the chat', false],
    ])(
      "says a New chat couldn't be confirmed when %s, and reads the task again (CAN-8536)",
      async (_case, timesOut) => {
        const fake = createFake({
          answer: () => (timesOut ? Promise.reject(pairedCallTimedOut()) : {}),
        });
        await openWith(fake);
        const reads = (): number =>
          fake.invokes.filter((call) => call.channel === 'chat:get-state')
            .length;
        const readsBefore = reads();
        jest.useFakeTimers();
        try {
          act(() => {
            createChatFromPress(scope);
          });
          await act(async () => {
            await jest.advanceTimersByTimeAsync(25);
          });
          expect(createsSent(fake)).toHaveLength(1);
          expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
          await act(async () => {
            await jest.advanceTimersByTimeAsync(PAIRED_CREATED_CHAT_ARRIVAL_MS);
          });
        } finally {
          jest.useRealTimers();
        }
        expect(useChatStore.getState().chatStateNotices[key]).toEqual({
          kind: 'unconfirmed',
          message: 'Your view has been refreshed.',
        });
        await settle(() => reads() > readsBefore);
      },
    );

    it("creates it on that computer from the palette's New chat", async () => {
      const fake = createFake();
      await openWith(fake);
      const command = buildBaseCommands(scope).find(
        (candidate) => candidate.id === 'new-chat-tab',
      );
      if (command === undefined) throw new Error('New chat is not listed');
      await act(async () => {
        await expect(command.execute()).resolves.toEqual({
          closePalette: true,
        });
      });
      await settle(() => createsSent(fake).length === 1);
    });

    it('places a chat whose push comes before a slow accepted answer, past the arrival window, with no notice', async () => {
      const fake = createFake({
        answer: () =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve({}),
              PAIRED_CREATED_CHAT_ARRIVAL_MS + 5_000,
            );
          }),
      });
      await openWith(fake);
      const chatTabId = useChatStore.getState().worktreeChats[key]?.activeTabId;
      usePanelLayoutStore.getState().initializeLayout(key, {
        orientation: 'horizontal',
        groups: [
          { groupId: 'group-left', kind: 'chat', instance: { chatTabId } },
          { groupId: 'group-right', kind: 'file-explorer' },
        ],
        containerSize: { width: 1200, height: 800 },
      });
      jest.useFakeTimers();
      try {
        act(() => {
          addChatPanelToGroup(key, 'group-right');
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(
            PAIRED_CREATED_CHAT_ARRIVAL_MS + 2_000,
          );
        });
        act(() => {
          pushCreatedChat(fake, sentTabId(fake));
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5_000);
        });
      } finally {
        jest.useRealTimers();
      }
      const chatId = qMac(sentTabId(fake));
      const group =
        usePanelLayoutStore.getState().layouts[key]?.groups['group-right'];
      expect(
        group?.tabs.some((tab) => tab.instance?.chatTabId === chatId),
      ).toBe(true);
      expect(useChatStore.getState().worktreeChats[key]?.activeTabId).toBe(
        chatId,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it("says a task's first New chat couldn't be confirmed when its push never comes, and reads the task again", async () => {
      const fake = createFake({ empty: true });
      await openWith(fake, { empty: true });
      expect(tabIds()).toEqual([]);
      const reads = (): number =>
        fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
      const readsBefore = reads();
      jest.useFakeTimers();
      try {
        act(() => {
          createChatFromPress(scope);
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(
            PAIRED_CREATED_CHAT_ARRIVAL_MS + 25,
          );
        });
      } finally {
        jest.useRealTimers();
      }
      expect(createsSent(fake)).toHaveLength(1);
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'unconfirmed',
        message: 'Your view has been refreshed.',
      });
      await settle(() => reads() > readsBefore);
    });

    it('opens a chat whose create answer was lost once its push brings it, with no notice', async () => {
      const fake = createFake({
        answer: () => Promise.reject(pairedCallTimedOut()),
      });
      await openWith(fake);
      act(() => {
        createChatFromPress(scope);
      });
      await settle(() => createsSent(fake).length === 1);
      const chatId = qMac(sentTabId(fake));
      act(() => {
        pushCreatedChat(fake, sentTabId(fake));
      });
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.activeTabId === chatId,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('sends nothing from a New chat pressed before another account signed in', async () => {
      const fake = createFake();
      await openWith(fake);
      act(() => {
        createChatFromPress(scope);
        announceCanopyCloudAccountChanged('identity');
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(createsSent(fake)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('sends nothing from a createTab no one pressed New chat for, such as replacing a closed panel', async () => {
      const fake = createFake();
      await openWith(fake);
      const before = tabIds();
      act(() => {
        useChatStore.getState().createTab(scope);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(createsSent(fake)).toEqual([]);
      expect(tabIds()).toEqual(before);
    });

    it('treats a session that closed after the create went out as unconfirmed, and opens the chat when its push comes', async () => {
      const fake = createFake({
        answer: () =>
          Promise.reject(
            new Error(
              'RpcClosedError: The connection to the other computer closed.',
            ),
          ),
      });
      await openWith(fake);
      act(() => {
        addChatPanelToGroup(key, 'group-1');
      });
      await settle(() => createsSent(fake).length === 1);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      const chatId = qMac(sentTabId(fake));
      act(() => {
        pushCreatedChat(fake, sentTabId(fake));
      });
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.activeTabId === chatId,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('asks a computer without createChat nothing, and drafts nothing here', async () => {
      const fake = createFake({ state: CONNECTED_FULL });
      await openWith(fake);
      const before = tabIds();
      act(() => {
        createChatFromPress(scope);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(createsSent(fake)).toEqual([]);
      expect(tabIds()).toEqual(before);
      expect(localCallsWithPairedIds).toEqual([]);
    });
  });

  // CAN-7769, folded in by CAN-8207: a task on another computer, opened in
  // this window through openPairedChat (so it is held in
  // pairedChatSelection with selectedWorktree empty), holds none of the
  // panels its support table keeps off, and none of the shortcuts, pickers
  // or palette entries of those panels does anything or calls this computer
  // with its ids. The same case for a task on this computer reaches them, so
  // the harness is known to get there.
  describe('panels and commands it hides (CAN-7769)', () => {
    const PAIRED_PROJECT = qMac('proj-1');
    const PAIRED_WORKTREE = qMac('wt-1');
    const PAIRED_KEY = `${PAIRED_PROJECT}/${PAIRED_WORKTREE}`;
    const LOCAL_PROJECT = 'project-1';
    const LOCAL_WORKTREE = 'worktree-1';
    const GROUP_ID = 'group-1';
    const BROWSER_ID = 'browser-1';

    interface RecordedCall {
      readonly path: string;
      readonly args: readonly unknown[];
    }
    const calls: RecordedCall[] = [];

    /**
     * This window's bridge, recording every call: a member the paired
     * chat's bridge serves runs as it does, a subscription (`on…`) returns
     * its unsubscribe, and any other resolves with nothing.
     */
    function recording(
      base: unknown,
      path: string,
      // One proxy per member, as the real bridge has one object per member:
      // the paired backend keeps a hold only while its API is the same one.
      members = new Map<string, unknown>(),
    ): unknown {
      const known = members.get(path);
      if (known !== undefined) return known;
      const call = (...args: unknown[]): unknown => {
        calls.push({ path, args });
        if (typeof base === 'function')
          return Reflect.apply(base, undefined, args);
        return /\.on[A-Z]\w*$/.test(path)
          ? (): void => undefined
          : Promise.resolve(undefined);
      };
      const proxy = new Proxy(call, {
        get: (_target, key): unknown =>
          typeof key === 'string' && key !== 'then'
            ? recording(
                typeof base === 'object' && base !== null
                  ? Reflect.get(base, key)
                  : undefined,
                `${path}.${key}`,
                members,
              )
            : undefined,
      });
      members.set(path, proxy);
      return proxy;
    }

    /** Recorded calls that name the paired computer, besides its own bridge. */
    const callsNamingThePairedComputer = (): RecordedCall[] =>
      calls.filter(
        (call) =>
          !call.path.startsWith('api.pairedComputers') &&
          JSON.stringify(call.args).includes(MAC),
      );

    const createTab = jest.fn();

    function seedBrowser(key: string): void {
      useBrowserStore.setState({
        worktrees: {
          [key]: {
            browserOrder: [BROWSER_ID],
            activeBrowserId: BROWSER_ID,
            browsers: {},
            live: new Set<string>(),
            hydrated: true,
          },
        },
      });
    }

    function resetNavigation(): void {
      useNavigationStore.setState({
        activePage: 'main',
        commandPaletteOpen: false,
        fileSearchPaletteOpen: false,
        prPickerOpen: false,
        settingsOpen: false,
        appAdvisorQuickPromptOpen: false,
      });
    }

    /** Opens the paired task as the sidebar does, behind a recording bridge. */
    async function openPairedTask(fake = pairedFake()): Promise<void> {
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      useChatStore.getState().openPairedChat(PAIRED_PROJECT, PAIRED_WORKTREE);
      await settle(
        () => useChatStore.getState().worktreeChats[PAIRED_KEY] !== undefined,
      );
      const bridge: unknown = window.api;
      Object.defineProperty(window, 'api', {
        value: recording(bridge, 'api'),
        configurable: true,
        writable: true,
      });
      useChatStore.setState({ createTab });
      resetNavigation();
      seedBrowser(PAIRED_KEY);
      expect(useChatStore.getState().selectedWorktree).toBeNull();
      expect(useChatStore.getState().pairedChatSelection).toEqual({
        projectId: PAIRED_PROJECT,
        worktreeId: PAIRED_WORKTREE,
      });
    }

    function showLocalTask(): void {
      Object.defineProperty(window, 'api', {
        value: recording(undefined, 'api'),
        configurable: true,
        writable: true,
      });
      useChatStore.setState({
        selectedWorktree: {
          projectId: LOCAL_PROJECT,
          worktreeId: LOCAL_WORKTREE,
        },
        pairedChatSelection: null,
        createTab,
      });
      resetNavigation();
      seedBrowser(`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`);
    }

    /** The binding each instance-bound kind needs to be added. */
    const INSTANCE: Partial<
      Record<PanelKind, Readonly<Record<string, string>>>
    > = {
      'file-diff': { fileTabId: 'file-tab-1', filePath: 'src/index.ts' },
      'activity-card': { sectionId: 'changes' },
      browser: { browserId: BROWSER_ID },
    };

    function openLayout(worktreeKey: string, chatTabId = 'chat-1'): void {
      usePanelLayoutStore.getState().disposeLayout(worktreeKey);
      usePanelLayoutStore.getState().initializeLayout(worktreeKey, {
        orientation: 'horizontal',
        groups: [
          {
            groupId: GROUP_ID,
            kind: 'chat',
            instance: { chatTabId },
          },
        ],
        containerSize: { width: 1200, height: 800 },
      });
    }

    function addTab(worktreeKey: string, kind: PanelKind): string | null {
      const instance = INSTANCE[kind];
      return usePanelLayoutStore
        .getState()
        .addTab(worktreeKey, GROUP_ID, kind, {
          ...(instance !== undefined ? { instance } : {}),
        });
    }

    function tabKinds(worktreeKey: string): PanelKind[] {
      return Object.values(
        usePanelLayoutStore.getState().layouts[worktreeKey]?.groups ?? {},
      ).flatMap((group) => group.tabs.map((tab) => tab.kind));
    }

    function element(attribute: 'browser' | 'terminal'): HTMLElement {
      const node = document.createElement('div');
      if (attribute === 'browser')
        node.setAttribute('data-browser-surface', '');
      else node.className = 'canopy-terminal-host';
      document.body.append(node);
      return node;
    }

    interface KeyChord {
      readonly key: string;
      readonly code?: string;
      readonly shiftKey?: boolean;
    }

    function press(
      chord: KeyChord,
      target: EventTarget | null = document.body,
    ): void {
      handleGlobalShortcutKeyDown({
        key: chord.key,
        code: chord.code ?? '',
        ctrlKey: true,
        metaKey: false,
        shiftKey: chord.shiftKey ?? false,
        altKey: false,
        isComposing: false,
        preventDefault: () => undefined,
        target,
      });
    }

    /** What each blocked command does from its shortcut, and how to see it ran. */
    interface ShortcutCase {
      readonly run: (projectId: string, worktreeId: string) => void;
      readonly reached: () => boolean;
    }

    const SHORTCUTS: Partial<Record<CommandId, ShortcutCase>> = {
      'open-file-search-palette': {
        run: () => press({ key: 'p' }),
        reached: () => useNavigationStore.getState().fileSearchPaletteOpen,
      },
      'open-current-pr': {
        run: () => press({ key: 'g', shiftKey: true }),
        reached: () => jest.mocked(openCurrentWorktreePr).mock.calls.length > 0,
      },
      'open-terminal': {
        run: () => press({ key: '`', code: 'Backquote' }),
        reached: () => jest.mocked(requestTerminalSpawn).mock.calls.length > 0,
      },
      'new-terminal-tab': {
        run: (projectId, worktreeId) =>
          runNewTabShortcut({
            projectId,
            worktreeId,
            target: element('terminal'),
            createChatTab: () => undefined,
          }),
        reached: () => jest.mocked(requestTerminalSpawn).mock.calls.length > 0,
      },
      'new-browser-tab': {
        run: (projectId, worktreeId) =>
          runNewTabShortcut({
            projectId,
            worktreeId,
            target: element('browser'),
            createChatTab: () => undefined,
          }),
        reached: () =>
          Object.values(useBrowserStore.getState().worktrees).some(
            (entry) => entry.browserOrder.length > 1,
          ),
      },
      'focus-browser-address-bar': {
        run: () => press({ key: 'l' }, element('browser')),
        reached: () =>
          jest.mocked(requestBrowserUrlFocus).mock.calls.length > 0,
      },
      'browser-history-back': {
        run: () => press({ key: 'ArrowLeft' }, element('browser')),
        reached: () => calls.some((call) => call.path === 'api.browser.back'),
      },
      'browser-history-forward': {
        run: () => press({ key: 'ArrowRight' }, element('browser')),
        reached: () =>
          calls.some((call) => call.path === 'api.browser.forward'),
      },
    };
    const shortcutCases = Object.entries(SHORTCUTS);
    const features = Object.entries(PAIRED_COMPUTER_FEATURES);
    const hiddenFeatures = features.filter(([, support]) => !support.supported);

    beforeAll(() => {
      ensureScopePanelRules();
    });

    beforeEach(() => {
      calls.length = 0;
      jest.mocked(requestTerminalSpawn).mockClear();
      jest.mocked(requestBrowserUrlFocus).mockClear();
      jest.mocked(openCurrentWorktreePr).mockClear();
      createTab.mockClear();
      document.body.replaceChildren();
    });

    afterEach(() => {
      useBrowserStore.setState({ worktrees: {} });
      usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
      usePanelLayoutStore
        .getState()
        .disposeLayout(`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`);
    });

    it('names a task on another computer by its qualified project id only', () => {
      expect(isPairedComputerTask(PAIRED_PROJECT)).toBe(true);
      expect(isPairedComputerTask(LOCAL_PROJECT)).toBe(false);
      expect(isPairedComputerTask(null)).toBe(false);
    });

    it.each(hiddenFeatures)(
      'refuses a new %s tab for it and adds one for a task on this computer',
      async (_feature, support) => {
        expect(support.supported).toBe(false);
        await openPairedTask();
        const local = `${LOCAL_PROJECT}/${LOCAL_WORKTREE}`;
        openLayout(local);
        openLayout(PAIRED_KEY);
        for (const kind of support.panelKinds) {
          expect({ kind, added: addTab(local, kind) !== null }).toEqual({
            kind,
            added: true,
          });
          expect({ kind, added: addTab(PAIRED_KEY, kind) !== null }).toEqual({
            kind,
            added: false,
          });
        }
        expect(
          tabKinds(PAIRED_KEY).filter((kind) =>
            PAIRED_COMPUTER_HIDDEN_PANEL_KINDS.has(kind),
          ),
        ).toEqual([]);
      },
    );

    it('drops every hidden tab from a saved layout restored for it, and keeps them for a task on this computer', async () => {
      await openPairedTask();
      const local = `${LOCAL_PROJECT}/${LOCAL_WORKTREE}`;
      openLayout(local);
      for (const kind of PAIRED_COMPUTER_HIDDEN_PANEL_KINDS)
        addTab(local, kind);
      const saved = usePanelLayoutStore.getState().serializeLayout(local);
      expect(saved).not.toBeNull();
      expect(new Set(tabKinds(local))).toEqual(
        new Set<PanelKind>(['chat', ...PAIRED_COMPUTER_HIDDEN_PANEL_KINDS]),
      );

      usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
      expect(
        usePanelLayoutStore.getState().restoreLayout(PAIRED_KEY, saved),
      ).toBe(true);
      expect(tabKinds(PAIRED_KEY)).toEqual(['chat']);

      const restoredLocal = `${LOCAL_PROJECT}/worktree-restored`;
      expect(
        usePanelLayoutStore.getState().restoreLayout(restoredLocal, saved),
      ).toBe(true);
      expect(new Set(tabKinds(restoredLocal))).toEqual(
        new Set(tabKinds(local)),
      );
      usePanelLayoutStore.getState().disposeLayout(restoredLocal);
    });

    it('hides the table kinds even when the task on another computer reports every capability this computer has', async () => {
      // Stage 2 turns a panel on in the table, not by a capability alone.
      await openPairedTask();
      const capabilities = jest
        .spyOn(ipcCanopyClient, 'capabilitiesFor')
        .mockImplementation(() => ipcCanopyClient.capabilities);
      try {
        openLayout(PAIRED_KEY);
        for (const kind of PAIRED_COMPUTER_HIDDEN_PANEL_KINDS)
          expect({ kind, added: addTab(PAIRED_KEY, kind) !== null }).toEqual({
            kind,
            added: false,
          });
        removeScopeUnavailablePanels(PAIRED_KEY);
        expect(tabKinds(PAIRED_KEY)).toEqual(['chat']);
      } finally {
        capabilities.mockRestore();
      }
    });

    describe('its Activity (CAN-7777)', () => {
      /**
       * The sections its chats carry, which read nothing on that computer,
       * and its background processes, whose live status that computer serves
       * under `activityReads` (part 4b; an older one says to update it).
       */
      const SERVED = ['summary', 'todo', 'background-processes'];

      const pairedCapabilities = (): ReturnType<
        typeof pairedComputerScopeCapabilities
      > =>
        ipcCanopyClient.capabilitiesFor?.(PAIRED_PROJECT) ??
        ipcCanopyClient.capabilities;

      it('adds the Activity tab and a card of a section it serves, as for a task on this computer', async () => {
        await openPairedTask();
        openLayout(PAIRED_KEY);
        expect(
          usePanelLayoutStore
            .getState()
            .addTab(PAIRED_KEY, GROUP_ID, 'activity-section'),
        ).not.toBeNull();
        expect(
          usePanelLayoutStore
            .getState()
            .addTab(PAIRED_KEY, GROUP_ID, 'activity-card', {
              instance: { sectionId: 'todo' },
            }),
        ).not.toBeNull();
        expect(tabKinds(PAIRED_KEY)).toEqual([
          'chat',
          'activity-section',
          'activity-card',
        ]);
      });

      it('serves only the sections its chats carry, never one that reads a checkout, settings or projects', async () => {
        await openPairedTask();
        const capabilities = pairedCapabilities();
        const served = ACTIVITY_SECTIONS.map((section) => section.id).filter(
          (id) => scopeServesActivitySection(capabilities, id),
        );
        expect(served.sort()).toEqual([...SERVED].sort());
        const local = ipcCanopyClient.capabilities;
        for (const id of SERVED)
          expect(scopeServesActivitySection(local, id)).toBe(true);
      });

      it("carries its chats' agent tasks to this window, well-formed rows only", () => {
        const rows: unknown[] = [
          { id: 't1', content: 'Read the routing module', status: 'completed' },
          { id: 't2', content: 'Add the route', status: 'in_progress' },
          { id: 't3', content: 'Bad status', status: 'deleted' },
          { id: 4, content: 'Bad id', status: 'pending' },
          'not a row',
        ];
        const tabs = qualifyTabsFile(MAC, {
          version: 1,
          activeTabId: 'chat-todo',
          tabs: [
            {
              id: 'chat-todo',
              title: 'Chat',
              messages: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              transcript: {
                format: 'complete-message-jsonl-v1',
                committedMessageCount: 0,
                committedByteLength: 0,
                transcriptRevision: 1,
                hasActiveSidecar: false,
                ...({
                  todos: rows,
                  taskTodos: [{ id: 'k1', content: 'Task', status: 'pending' }],
                } as Record<string, unknown>),
              },
            },
          ],
        });
        const transcript = tabs.tabs[0]?.transcript;
        expect(transcript?.todos).toEqual([
          { id: 't1', content: 'Read the routing module', status: 'completed' },
          { id: 't2', content: 'Add the route', status: 'in_progress' },
        ]);
        expect(transcript?.taskTodos).toEqual([
          { id: 'k1', content: 'Task', status: 'pending' },
        ]);
      });

      it('its Agent tasks card shows the agent tasks of its active chat', async () => {
        await openPairedTask();
        const chats = useChatStore.getState().worktreeChats[PAIRED_KEY];
        const activeTabId = chats?.activeTabId;
        expect(activeTabId).toBeDefined();
        useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [PAIRED_KEY]: {
              ...state.worktreeChats[PAIRED_KEY],
              tabs: (state.worktreeChats[PAIRED_KEY]?.tabs ?? []).map((tab) =>
                tab.id === activeTabId
                  ? {
                      ...tab,
                      currentTodos: [
                        {
                          id: 't1',
                          content: 'Add the settings page route',
                          status: 'in_progress',
                        },
                      ],
                    }
                  : tab,
              ),
            },
          },
        }));
        const section = ACTIVITY_SECTIONS.find((entry) => entry.id === 'todo');
        expect(section).toBeDefined();
        const container = document.createElement('div');
        document.body.append(container);
        const root: Root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              section?.render({
                projectId: PAIRED_PROJECT,
                worktreeId: PAIRED_WORKTREE,
              }) ?? null,
            );
            await Promise.resolve();
          });
          expect(container.textContent).toContain(
            'Add the settings page route',
          );
          // Its text is that computer's conversation: kept out of replay.
          const row = Array.from(
            container.querySelectorAll(
              '[data-testid="activity-todo-item"] span',
            ),
          ).find((node) => node.textContent === 'Add the settings page route');
          expect(row?.classList.contains(POSTHOG_REPLAY_BLOCK_CLASS)).toBe(
            true,
          );
        } finally {
          act(() => root.unmount());
        }
      });

      it('offers no Plans card for it and reads no plans from this computer with its ids, while a task on this computer keeps it', async () => {
        await openPairedTask();
        const sections: Record<string, string | null> = {};
        function Menu({ worktreeKey }: { worktreeKey: string }): null {
          const section = usePlansAddMenuSection({
            worktreeKey,
            groupId: GROUP_ID,
            onSelect: () => undefined,
            onClose: () => undefined,
          });
          sections[worktreeKey] = section === null ? null : 'offered';
          return null;
        }
        const local = `${LOCAL_PROJECT}/${LOCAL_WORKTREE}`;
        const container = document.createElement('div');
        document.body.append(container);
        const root: Root = createRoot(container);
        calls.length = 0;
        try {
          await act(async () => {
            root.render(
              createElement(
                'div',
                null,
                createElement(Menu, { worktreeKey: PAIRED_KEY }),
                createElement(Menu, { worktreeKey: local }),
              ),
            );
            await Promise.resolve();
          });
          expect(sections).toEqual({ [PAIRED_KEY]: null, [local]: 'offered' });
          expect(callsNamingThePairedComputer()).toEqual([]);
          expect(localCallsWithPairedIds).toEqual([]);
        } finally {
          act(() => root.unmount());
        }
      });

      it("keeps a background process's text out of replay, running or finished", () => {
        const base = {
          chatId: qMac('chat-1'),
          toolName: 'Bash',
          kind: 'bash' as const,
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          outputLines: [],
          canStop: false,
        };
        const tasks = [
          {
            ...base,
            id: 'bg-1',
            toolUseId: 't1',
            taskId: 'k1',
            description: 'pnpm run dev',
            status: 'running' as const,
          },
          {
            ...base,
            id: 'bg-2',
            toolUseId: 't2',
            taskId: 'k2',
            description: 'pnpm test',
            status: 'completed' as const,
          },
        ].map(backgroundProcessToTask);
        const container = document.createElement('div');
        document.body.append(container);
        const root: Root = createRoot(container);
        try {
          act(() => root.render(<BackgroundTasksList tasks={tasks} />));
          const toggle = container.querySelector(
            '[data-testid="activity-bg-stopped-toggle"]',
          );
          if (toggle instanceof HTMLElement) act(() => toggle.click());
          for (const label of ['pnpm run dev', 'pnpm test']) {
            const node = Array.from(container.querySelectorAll('div')).find(
              (element) => element.textContent === label,
            );
            expect({
              label,
              blocked: node?.classList.contains(POSTHOG_REPLAY_BLOCK_CLASS),
            }).toEqual({ label, blocked: true });
          }
        } finally {
          act(() => root.unmount());
        }
      });

      it("keeps that computer's background work and every section it can't serve out of its Activity, and asks this computer nothing with its ids", async () => {
        await openPairedTask();
        const previous = useActivityStore.getState().bgProcesses;
        useActivityStore.setState({
          bgProcesses: {
            ...previous,
            [PAIRED_KEY]: [
              {
                id: 'bg-1',
                chatId: qMac('chat-1'),
                toolUseId: 'tool-1',
                taskId: 'task-1',
                toolName: 'Bash',
                kind: 'bash',
                description: 'pnpm run dev on the other computer',
                status: 'running',
                startedAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                outputLines: [],
                canStop: false,
              },
              {
                id: 'bg-2',
                chatId: qMac('chat-1'),
                toolUseId: 'tool-2',
                taskId: 'task-2',
                toolName: 'Bash',
                kind: 'bash',
                description: 'pnpm test on the other computer',
                status: 'completed',
                startedAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                outputLines: [],
                canStop: false,
              },
            ],
          },
        });
        // App Advisor's watchers, already read: the Hooks model follows them.
        const { watchers, loading, hydrated } =
          useAppAdvisorWatchersStore.getState();
        useAppAdvisorWatchersStore.setState({
          watchers: [],
          loading: false,
          hydrated: true,
        });
        // This computer's MCP servers, recording every read.
        const mcpReads: unknown[] = [];
        const previousMcpServers = Reflect.get(window, 'mcpServers');
        Object.defineProperty(window, 'mcpServers', {
          value: {
            onAuthChanged: (): (() => void) => {
              mcpReads.push('onAuthChanged');
              return () => undefined;
            },
            listDetected: (request: unknown): Promise<unknown> => {
              mcpReads.push(request);
              return Promise.resolve({ servers: [], warnings: [] });
            },
          },
          configurable: true,
          writable: true,
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root: Root = createRoot(container);
        const adapter: SharedActivityPanelAdapterProps = {
          worktreeSelection: {
            projectId: PAIRED_PROJECT,
            worktreeId: PAIRED_WORKTREE,
          },
        };
        const subscribeBridge = jest.spyOn(
          useAppAdvisorWatchersStore.getState(),
          'subscribeBridge',
        );
        calls.length = 0;
        try {
          await act(async () => {
            root.render(
              createElement(CanopyClientProvider, {
                client: createDesktopCanopyClient(),
                children: <SharedActivityPanelAdapter {...adapter} />,
              }),
            );
            await Promise.resolve();
          });
          // Titles follow the window's title case, so compare in lower case.
          const text = (container.textContent ?? '').toLowerCase();
          // Its processes' status lives only on that computer, which here
          // doesn't announce `activityReads`: the section says to update it
          // and none shows as running (part 4b).
          expect(text).toContain('agent background processes');
          expect(text).toContain('update mac to see this here');
          expect(text).not.toContain('pnpm run dev on the other computer');
          // Its summary, likewise served from that computer, shows as
          // needing the same update (part 4b-2).
          expect(text).toContain('summary');
          for (const title of [
            'Changed Files',
            'Plans',
            'Pull Request',
            'Scripts',
            'Hooks',
            'MCP Servers',
          ])
            expect({
              title,
              shown: text.includes(title.toLowerCase()),
            }).toEqual({
              title,
              shown: false,
            });
          expect(callsNamingThePairedComputer()).toEqual([]);
          expect(localCallsWithPairedIds).toEqual([]);
          // It serves no MCP servers section, so this computer's MCP model
          // never runs for it: no subscription and no read.
          expect(mcpReads).toEqual([]);
          // Nor its Hooks model: no App Advisor watcher subscription.
          expect(subscribeBridge).not.toHaveBeenCalled();
        } finally {
          subscribeBridge.mockRestore();
          act(() => root.unmount());
          useActivityStore.setState({ bgProcesses: previous });
          useAppAdvisorWatchersStore.setState({ watchers, loading, hydrated });
          Object.defineProperty(window, 'mcpServers', {
            value: previousMcpServers,
            configurable: true,
            writable: true,
          });
        }
      });

      // CAN-7777 part 4b: a computer that announces `activityReads` serves
      // its task's summary and its chats' live background tasks; this
      // window reads them over Remote Control, never from this computer.
      describe('read from that computer (activityReads)', () => {
        const runningProcess = (
          id: string,
          taskId: string,
          description: string,
        ): BackgroundProcess => ({
          id,
          chatId: qMac('chat-1'),
          toolUseId: `tool-${id}`,
          taskId,
          toolName: 'Bash',
          kind: 'bash',
          description,
          status: 'running',
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          outputLines: [],
          canStop: false,
        });

        /** CONNECTED_FULL's capabilities, which predate `activityReads`. */
        const OLDER_HOST = [
          'approvals',
          'chats',
          'composer',
          'send',
          'sidebar',
        ];

        function activityFake(
          onInvoke: (channel: string, args: unknown[]) => unknown,
          capabilities: readonly string[] = [...OLDER_HOST, 'activityReads'],
        ): FakePairedComputersApi {
          return makeFakePairedComputersApi({
            initialState: {
              status: 'connected',
              version: { protocolVersion: 26, appVersion: '1.25.0' },
              capabilities: [...capabilities],
            },
            onInvoke: (_deviceId, channel, args) => {
              if (channel === 'chat:get-state') return makeWireSnapshot();
              if (channel === 'model-registry:get')
                return REMOTE_MODEL_SNAPSHOT;
              if (channel === 'approval:pending-requests') return [];
              if (channel === 'approval:resolved-default') return 'ask';
              return onInvoke(channel, args);
            },
          });
        }

        async function renderActivity(): Promise<{
          readonly text: () => string;
          readonly masked: () => (string | null)[];
          readonly unmount: () => void;
        }> {
          const container = document.createElement('div');
          document.body.append(container);
          const root: Root = createRoot(container);
          await act(async () => {
            root.render(
              createElement(CanopyClientProvider, {
                client: createDesktopCanopyClient(),
                children: (
                  <SharedActivityPanelAdapter
                    worktreeSelection={{
                      projectId: PAIRED_PROJECT,
                      worktreeId: PAIRED_WORKTREE,
                    }}
                  />
                ),
              }),
            );
            await Promise.resolve();
          });
          return {
            text: () => (container.textContent ?? '').toLowerCase(),
            masked: () =>
              Array.from(
                container.querySelectorAll(`.${POSTHOG_REPLAY_MASK_CLASS}`),
                (node) => node.textContent,
              ),
            unmount: () => {
              act(() => root.unmount());
              container.remove();
            },
          };
        }

        const activityReads = (
          fake: FakePairedComputersApi,
          channels: readonly string[] = [
            'worktree-summary:load',
            'activity:list-live-bg-tasks',
            'tracked-plans:list',
          ],
        ): InvokeCall[] =>
          fake.invokes.filter((call) => channels.includes(call.channel));
        /** Each read names the task by that computer's own ids, and only it. */
        const TASK_READ = {
          deviceId: MAC,
          args: [{ projectId: 'proj-1', worktreeId: 'wt-1' }],
        };

        it("shows its background processes from its transcripts, takes that computer's live tasks only into the mirror, and polls nothing here", async () => {
          const previous = useActivityStore.getState().bgProcesses;
          // Its reply is untrusted: an extra field, an oversized text, too
          // many tasks, a malformed chat and another computer's chat id.
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks'
              ? {
                  chats: {
                    'chat-1': {
                      sessionActive: true,
                      liveTasks: [
                        {
                          taskId: 'task-1',
                          status: 'running',
                          description: 'x'.repeat(10_000),
                          outputFile: '/etc/passwd',
                        },
                        ...Array.from({ length: 300 }, (_, index) => ({
                          taskId: `extra-${index}`,
                        })),
                      ],
                      injected: true,
                    },
                    'chat-x': 'not a chat',
                    [qLinux('chat-9')]: { sessionActive: true, liveTasks: [] },
                  },
                }
              : undefined,
          );
          // Earlier tests' paired processes would be read again on connect.
          useActivityStore.setState({ bgProcesses: {} });
          await openPairedTask(fake);
          useActivityStore.setState({
            bgProcesses: {
              [PAIRED_KEY]: [
                runningProcess('bg-1', 'task-1', 'pnpm run dev there'),
                runningProcess('bg-2', 'task-2', 'pnpm test there'),
              ],
            },
          });
          calls.length = 0;
          const view = await renderActivity();
          try {
            // Its chats' transcripts rebuilt both as running. That computer
            // says only task-1 still runs: the mirror takes it, these rows
            // don't, and nothing it sends adds a row.
            await act(async () => {
              await useActivityStore
                .getState()
                .resolveBackgroundProcesses(PAIRED_PROJECT, PAIRED_WORKTREE, [
                  qMac('chat-1'),
                ]);
            });
            const rows = (): [string, string][] =>
              (useActivityStore.getState().bgProcesses[PAIRED_KEY] ?? []).map(
                (row) => [row.id, row.status],
              );
            const TRANSCRIPT_ROWS = [
              ['bg-1', 'running'],
              ['bg-2', 'running'],
            ];
            expect(rows()).toEqual(TRANSCRIPT_ROWS);
            // Only its own fields cross, bounded; malformed or foreign chats
            // are dropped.
            const mirror = useLiveBackgroundTaskStore.getState().byChat;
            const chat1 =
              mirror[
                liveBackgroundTaskKey(
                  PAIRED_PROJECT,
                  PAIRED_WORKTREE,
                  qMac('chat-1'),
                )
              ];
            expect(chat1?.liveTasks).toHaveLength(200);
            expect(chat1?.liveTasks[0]).toEqual({
              taskId: 'task-1',
              status: 'running',
              description: 'x'.repeat(512),
            });
            expect(
              Object.keys(mirror).filter((key) => key.includes(LINUX)),
            ).toEqual([]);
            expect(
              Object.keys(mirror).filter((key) => key.includes('chat-x')),
            ).toEqual([]);
            expect(view.text()).toContain('agent background processes');
            expect(view.text()).toContain('pnpm run dev there');
            expect(view.text()).toContain('live status not available yet');
            expect(
              activityReads(fake, ['activity:list-live-bg-tasks']),
            ).toContainEqual({
              ...TASK_READ,
              channel: 'activity:list-live-bg-tasks',
            });
            for (const call of activityReads(fake))
              expect(call).toEqual({ ...TASK_READ, channel: call.channel });
            // A push for another chat, a task this window didn't declare or a
            // malformed one changes nothing here.
            for (const push of [
              {
                projectId: 'proj-1',
                worktreeId: 'wt-1',
                chatId: 'chat-2',
                sessionActive: false,
                liveTasks: [],
              },
              {
                projectId: 'proj-1',
                worktreeId: 'wt-other',
                chatId: 'chat-1',
                sessionActive: true,
                liveTasks: [{ taskId: 'task-9' }],
              },
            ])
              act(() =>
                fake.emitUpdate(MAC, {
                  type: 'push',
                  channel: 'activity:live-bg-tasks-changed',
                  args: [push],
                }),
              );
            act(() =>
              fake.emitUpdate(MAC, {
                type: 'push',
                channel: 'activity:live-bg-tasks-changed',
                args: [
                  { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' },
                ],
              }),
            );
            expect(rows()).toEqual(TRANSCRIPT_ROWS);
            expect(
              Object.keys(useLiveBackgroundTaskStore.getState().byChat).filter(
                (key) => key.includes('wt-other'),
              ),
            ).toEqual([]);
            // Its push ends the chat's session: the mirror drops it, and the
            // rows stay as the transcript left them.
            act(() =>
              fake.emitUpdate(MAC, {
                type: 'push',
                channel: 'activity:live-bg-tasks-changed',
                args: [
                  {
                    projectId: 'proj-1',
                    worktreeId: 'wt-1',
                    chatId: 'chat-1',
                    sessionActive: false,
                    liveTasks: [],
                  },
                ],
              }),
            );
            expect(
              useLiveBackgroundTaskStore.getState().byChat[
                liveBackgroundTaskKey(
                  PAIRED_PROJECT,
                  PAIRED_WORKTREE,
                  qMac('chat-1'),
                )
              ],
            ).toBeUndefined();
            expect(rows()).toEqual(TRANSCRIPT_ROWS);
            // No output polling, observability read or live-task read here
            // with its ids.
            expect(callsNamingThePairedComputer()).toEqual([]);
            expect(localCallsWithPairedIds).toEqual([]);
            // Its live tasks leave this window with its pairing or account.
            act(() =>
              fake.emitUpdate(MAC, {
                type: 'push',
                channel: 'activity:live-bg-tasks-changed',
                args: [
                  {
                    projectId: 'proj-1',
                    worktreeId: 'wt-1',
                    chatId: 'chat-1',
                    sessionActive: true,
                    liveTasks: [{ taskId: 'task-3' }],
                  },
                ],
              }),
            );
            const pairedLiveKeys = (): string[] =>
              Object.keys(useLiveBackgroundTaskStore.getState().byChat).filter(
                (key) => key.includes(MAC),
              );
            expect(pairedLiveKeys()).not.toEqual([]);
            expect(rows()).toEqual(TRANSCRIPT_ROWS);
            clearPairedComputers('every-computer');
            expect(pairedLiveKeys()).toEqual([]);
            // So do its Activity rows, and nothing else of its Activity stays.
            const activity = useActivityStore.getState();
            for (const record of [
              activity.bgProcesses,
              activity.toolUses,
              activity.changedFiles,
              activity.worktreeSummaries,
            ])
              expect(
                Object.keys(record).filter((key) => key.includes(MAC)),
              ).toEqual([]);
          } finally {
            view.unmount();
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        /** A reply the test settles when it chooses. */
        function deferred(): {
          readonly promise: Promise<unknown>;
          readonly resolve: (value: unknown) => void;
        } {
          let resolve: (value: unknown) => void = () => undefined;
          const promise = new Promise<unknown>((done) => {
            resolve = done;
          });
          return { promise, resolve };
        }
        const liveChat = (
          ...taskIds: string[]
        ): {
          sessionActive: boolean;
          liveTasks: { taskId: string; taskType: string; status: string }[];
        } => ({
          sessionActive: true,
          liveTasks: taskIds.map((taskId) => ({
            taskId,
            taskType: 'local_agent',
            status: 'running',
          })),
        });
        const pairedChatKey = (chatId: string): string =>
          liveBackgroundTaskKey(PAIRED_PROJECT, PAIRED_WORKTREE, qMac(chatId));
        const pairedMirrorKeys = (): string[] =>
          Object.keys(useLiveBackgroundTaskStore.getState().byChat).filter(
            (key) => key.startsWith(`${PAIRED_PROJECT}/${PAIRED_WORKTREE}/`),
          );
        const readPaired = (): Promise<unknown> =>
          useLiveBackgroundTaskStore
            .getState()
            .refreshWorktree(PAIRED_PROJECT, PAIRED_WORKTREE);
        const pushLive = (
          fake: FakePairedComputersApi,
          push: Record<string, unknown>,
        ): void =>
          act(() =>
            fake.emitUpdate(MAC, {
              type: 'push',
              channel: 'activity:live-bg-tasks-changed',
              args: [{ projectId: 'proj-1', worktreeId: 'wt-1', ...push }],
            }),
          );

        it('keeps its live tasks as that computer reports them, and they never hold a close here', async () => {
          let reply: unknown = {
            chats: {
              'chat-1': liveChat('task-1'),
              'chat-2': liveChat('task-2'),
            },
          };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          expect(pairedMirrorKeys().sort()).toEqual(
            [pairedChatKey('chat-1'), pairedChatKey('chat-2')].sort(),
          );
          // chat-2's session ended there, and task-3 starts while the next
          // read is out: the older reply neither keeps chat-2 nor hides task-3.
          const late = deferred();
          reply = late.promise;
          const read = readPaired();
          pushLive(fake, { chatId: 'chat-1', ...liveChat('task-1', 'task-3') });
          late.resolve({ chats: { 'chat-1': liveChat('task-1') } });
          await act(async () => {
            await read;
          });
          const state = useLiveBackgroundTaskStore.getState();
          expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
          expect(
            state.byChat[pairedChatKey('chat-1')]?.liveTasks.map(
              (task) => task.taskId,
            ),
          ).toEqual(['task-1', 'task-3']);
          // Its agents run on that computer: nothing here waits on them.
          expect(
            state.hydratedWorktrees[`${PAIRED_PROJECT}/${PAIRED_WORKTREE}`],
          ).toBeUndefined();
          expect(
            selectChatProviderBlocksClose(
              state,
              PAIRED_PROJECT,
              PAIRED_WORKTREE,
              qMac('chat-1'),
            ),
          ).toBe(false);
          expect(
            selectWorktreeProviderBlocksClose(
              state,
              PAIRED_PROJECT,
              PAIRED_WORKTREE,
            ),
          ).toBe(false);
          expect(
            selectWorkspaceProviderBlocksClose(state, PAIRED_PROJECT),
          ).toBe(false);
          // Nor its tab: the tab keeps its close button.
          expect(selectChatTabProviderBlocksClose(state, qMac('chat-1'))).toBe(
            false,
          );
          expect(callsNamingThePairedComputer()).toEqual([]);
          expect(localCallsWithPairedIds).toEqual([]);
        });

        it('drops a reply that comes back after unpairing or another account', async () => {
          // Each late reply goes to the one read it was made for.
          let late: ReturnType<typeof deferred> | null = null;
          const fake = activityFake((channel) => {
            if (channel !== 'activity:list-live-bg-tasks') return undefined;
            const reply = late?.promise ?? { chats: {} };
            late = null;
            return reply;
          });
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          for (const retire of [
            (): void => advancePairedDeviceReadFence(MAC),
            advancePairedReadFence,
          ]) {
            const reply = deferred();
            late = reply;
            const read = readPaired();
            retire();
            reply.resolve({ chats: { 'chat-1': liveChat('task-1') } });
            await act(async () => {
              await read;
            });
            expect(pairedMirrorKeys()).toEqual([]);
          }
        });

        it('keeps nothing from a read that a teardown overtook after that computer answered, and reads a new pairing as usual', async () => {
          let reply: unknown = { chats: {} };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          for (const retire of [
            // Another account signs in.
            (): void => {
              advancePairedReadFence();
              clearPairedComputers('every-computer');
            },
            // That computer is unpaired.
            (): void => {
              advancePairedDeviceReadFence(MAC);
              clearPairedComputers({ deviceIds: new Set([MAC]) });
            },
          ]) {
            // The teardown lands once its answer has passed the fences.
            reply = {
              get chats(): unknown {
                retire();
                return { 'chat-1': liveChat('task-1') };
              },
            };
            await act(async () => {
              await readPaired();
            });
            expect(pairedMirrorKeys()).toEqual([]);
            // The fence holds that read only: a new pairing reads as usual.
            reply = { chats: { 'chat-2': liveChat('task-2') } };
            await openPairedTask(fake);
            await act(async () => {
              await readPaired();
            });
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-2')]);
          }
        });

        it('drops a bad chat id alone, and keeps no more of its chats than one reply carries', async () => {
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks'
              ? {
                  chats: {
                    'chat-a/b': liveChat('task-0'),
                    ['c'.repeat(257)]: liveChat('task-0'),
                    'chat-1': liveChat('task-1'),
                  },
                }
              : undefined,
          );
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
          pushLive(fake, { chatId: 'chat-c/d', ...liveChat('task-0') });
          pushLive(fake, { chatId: 'c'.repeat(257), ...liveChat('task-0') });
          expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
          for (let index = 0; index < 250; index += 1)
            pushLive(fake, { chatId: `chat-p${index}`, ...liveChat('task-p') });
          expect(pairedMirrorKeys()).toHaveLength(200);
          // A chat it already has still changes.
          pushLive(fake, {
            chatId: 'chat-1',
            sessionActive: false,
            liveTasks: [],
          });
          expect(pairedMirrorKeys()).toHaveLength(199);
        });

        describe('says when a capped read may be missing live tasks (CAN-8846)', () => {
          const chatsOf = (
            count: number,
            tasksEach = 1,
          ): Record<string, ReturnType<typeof liveChat>> =>
            Object.fromEntries(
              Array.from({ length: count }, (_, chat) => [
                `chat-${chat}`,
                liveChat(
                  ...Array.from(
                    { length: tasksEach },
                    (_, task) => `task-${chat}-${task}`,
                  ),
                ),
              ]),
            );
          const readTyped = (): ReturnType<
            ReturnType<
              typeof useLiveBackgroundTaskStore.getState
            >['refreshWorktree']
          > =>
            useLiveBackgroundTaskStore
              .getState()
              .refreshWorktree(PAIRED_PROJECT, PAIRED_WORKTREE);

          it("marks a reply that reaches this window's caps, and leaves one below them unmarked", async () => {
            let reply: unknown = { chats: chatsOf(201) };
            const fake = activityFake((channel) =>
              channel === 'activity:list-live-bg-tasks' ? reply : undefined,
            );
            await openPairedTask(fake);
            // More than 200 chats: a chat it dropped may still run there.
            const pastChats = await act(() => readTyped());
            expect(pastChats).toMatchObject({ truncatedChats: true });
            // Exactly 200 entries, one of them malformed: 199 chats are kept,
            // and that computer may have stopped its list at 200.
            reply = { chats: { ...chatsOf(199), 'chat-bad': 'not a chat' } };
            const atChats = await act(() => readTyped());
            expect(atChats).toMatchObject({ truncatedChats: true });
            // 200 tasks in one chat: only that chat is marked.
            reply = { chats: { 'chat-1': chatsOf(1, 200)['chat-0'] } };
            const atTasks = await act(() => readTyped());
            expect(atTasks).not.toHaveProperty('truncatedChats');
            expect(atTasks).toMatchObject({
              chats: { [qMac('chat-1')]: { truncated: true } },
            });
            // Below both caps nothing is marked.
            reply = {
              chats: {
                ...chatsOf(198),
                'chat-busy': chatsOf(1, 199)['chat-0'],
              },
            };
            const belowCaps = await act(() => readTyped());
            expect(belowCaps).not.toHaveProperty('truncatedChats');
            expect(
              Object.values(belowCaps?.chats ?? {}).filter(
                (chat) => chat.truncated !== undefined,
              ),
            ).toEqual([]);
          });

          it("marks a read whose merge reaches this window's own bounds", async () => {
            // A push during the read takes a 199-chat reply to 200 chats.
            const late = deferred();
            let reply: unknown = late.promise;
            const fake = activityFake((channel) =>
              channel === 'activity:list-live-bg-tasks' ? reply : undefined,
            );
            await openPairedTask(fake);
            // Start from an empty mirror for this task.
            reply = { chats: {} };
            await act(() => readTyped());
            reply = late.promise;
            const pending = readTyped();
            pushLive(fake, { chatId: 'chat-new', ...liveChat('task-new') });
            late.resolve({ chats: chatsOf(199) });
            const atChats = await act(() => pending);
            expect(pairedMirrorKeys()).toHaveLength(200);
            expect(atChats).toMatchObject({ truncatedChats: true });
            // Five full chats reach the 1,000-task bound exactly.
            reply = { chats: chatsOf(5, 200) };
            const atTasks = await act(() => readTyped());
            expect(pairedMirrorKeys()).toHaveLength(5);
            expect(atTasks).toMatchObject({ truncatedChats: true });
            // Below it, a sixth chat that would pass it is dropped.
            reply = { chats: chatsOf(6, 199) };
            const dropped = await act(() => readTyped());
            expect(pairedMirrorKeys()).toHaveLength(5);
            expect(dropped).toMatchObject({ truncatedChats: true });
            // A read below every bound is unmarked.
            reply = { chats: chatsOf(3, 2) };
            const below = await act(() => readTyped());
            expect(below).not.toHaveProperty('truncatedChats');
          });

          it("never marks this computer's own read, which no cap here limits", async () => {
            const local = {
              chats: {
                ...chatsOf(250),
                'chat-busy': chatsOf(1, 300)['chat-0'],
              },
            };
            guardLocalBridge({
              ...hostBridge,
              activity: { listLiveBgTasks: () => Promise.resolve(local) },
            });
            const previous = useLiveBackgroundTaskStore.getState();
            try {
              const read = await act(() =>
                useLiveBackgroundTaskStore
                  .getState()
                  .refreshWorktree('proj-local', 'wt-local'),
              );
              // Every chat as main reported it: no flag on the reply or on
              // any chat, and nothing dropped.
              expect(read).toEqual(local);
            } finally {
              useLiveBackgroundTaskStore.setState({
                byChat: previous.byChat,
                hydratedWorktrees: previous.hydratedWorktrees,
              });
            }
          });
        });

        it('reads its live tasks again after a reconnect, even with no Activity row', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          useActivityStore.setState({ bgProcesses: {} });
          let reply: unknown = { chats: { 'chat-1': liveChat('task-1') } };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          try {
            await act(async () => {
              await readPaired();
            });
            // Its live task is in the mirror only.
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
            expect(useActivityStore.getState().bgProcesses[PAIRED_KEY]).toBe(
              undefined,
            );
            // Its session there ended while this window was cut off.
            reply = { chats: {} };
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            await settle(() => pairedMirrorKeys().length === 0);
          } finally {
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it('reads its live tasks again once the account is confirmed after a reconnect during the check, and only while that computer is connected', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          useActivityStore.setState({ bgProcesses: {} });
          let reply: unknown = { chats: { 'chat-1': liveChat('task-1') } };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          const idle = (): Promise<void> =>
            act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
            });
          const { refreshWorktree } = useLiveBackgroundTaskStore.getState();
          const reread = jest.spyOn(
            useLiveBackgroundTaskStore.getState(),
            'refreshWorktree',
          );
          try {
            await act(async () => {
              await readPaired();
            });
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
            // It reconnects while the account is being checked, and its
            // session there had ended: that reread is dropped.
            setPairedAccountUnconfirmed(true);
            reply = { chats: {} };
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            await idle();
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
            // The same account is confirmed: it's read again.
            act(() => setPairedAccountUnconfirmed(false));
            await settle(() => pairedMirrorKeys().length === 0);
            // One back during a check but cut off again by the time the
            // account is confirmed is not read.
            reply = { chats: { 'chat-1': liveChat('task-1') } };
            await act(async () => {
              await readPaired();
            });
            setPairedAccountUnconfirmed(true);
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            act(() => fake.emitState(MAC, { status: 'connecting' }));
            reread.mockClear();
            act(() => setPairedAccountUnconfirmed(false));
            await idle();
            expect(reread).not.toHaveBeenCalled();
          } finally {
            reread.mockRestore();
            // The store copied the spy into every later state.
            useLiveBackgroundTaskStore.setState({ refreshWorktree });
            setPairedAccountUnconfirmed(false);
            // That computer is back, so later cases find it connected.
            act(() =>
              fake.emitState(MAC, {
                status: 'connected',
                version: { protocolVersion: 26, appVersion: '1.25.0' },
                capabilities: [...OLDER_HOST, 'activityReads'],
              }),
            );
            await idle();
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it('lets the reread after the account check replace the pushes held during it', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          useActivityStore.setState({ bgProcesses: {} });
          let reply: unknown = { chats: { 'chat-1': liveChat('task-1') } };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          try {
            await act(async () => {
              await readPaired();
            });
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
            // Back during the account check, with a push from before its
            // task ended held meanwhile; that computer now reports none.
            setPairedAccountUnconfirmed(true);
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            pushLive(fake, { chatId: 'chat-1', ...liveChat('task-1') });
            reply = { chats: {} };
            // Its held pushes replay first, then the reread replaces them.
            act(() => setPairedAccountUnconfirmed(false));
            await settle(() => pairedMirrorKeys().length === 0);
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
            });
            expect(pairedMirrorKeys()).toEqual([]);
          } finally {
            setPairedAccountUnconfirmed(false);
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it('reads its live tasks again once the account is confirmed when a push held during the check was dropped', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          useActivityStore.setState({ bgProcesses: {} });
          let reply: unknown = { chats: { 'chat-1': liveChat('task-1') } };
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks' ? reply : undefined,
          );
          await openPairedTask(fake);
          try {
            await act(async () => {
              await readPaired();
            });
            expect(pairedMirrorKeys()).toEqual([pairedChatKey('chat-1')]);
            // Connected throughout, but during the account check its
            // session-ended push is held and then dropped under 2,000 more.
            reply = { chats: {} };
            setPairedAccountUnconfirmed(true);
            act(() => {
              const ended = { sessionActive: false, liveTasks: [] };
              fake.emitUpdate(MAC, {
                type: 'push',
                channel: 'activity:live-bg-tasks-changed',
                args: [
                  {
                    projectId: 'proj-1',
                    worktreeId: 'wt-1',
                    chatId: 'chat-1',
                    ...ended,
                  },
                ],
              });
              for (let index = 0; index < 2_000; index += 1)
                fake.emitUpdate(MAC, {
                  type: 'push',
                  channel: 'activity:live-bg-tasks-changed',
                  args: [
                    {
                      projectId: 'proj-1',
                      worktreeId: 'wt-1',
                      chatId: 'chat-x',
                      ...ended,
                    },
                  ],
                });
            });
            act(() => setPairedAccountUnconfirmed(false));
            await settle(() => pairedMirrorKeys().length === 0);
          } finally {
            setPairedAccountUnconfirmed(false);
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        /** A summary as that computer sends it, with `fields` over it. */
        const hostSummary = (
          fields: Record<string, unknown> = {},
        ): Record<string, unknown> => ({
          title: 'Wire the paired summary',
          description: 'What this task did.',
          highlights: ['Reads it from that computer'],
          generatedAt: '2026-12-03T00:00:00.000Z',
          turnCountAtGeneration: 3,
          lastFullRefreshAt: '2026-12-03T00:00:00.000Z',
          lastFullRefreshTurnCount: 3,
          ...fields,
        });
        const storedSummary = (): unknown =>
          useActivityStore.getState().worktreeSummaries[PAIRED_KEY];
        const pushSummary = (
          fake: FakePairedComputersApi,
          channel: string,
          fields: Record<string, unknown>,
        ): void =>
          act(() =>
            fake.emitUpdate(MAC, {
              type: 'push',
              channel,
              args: [{ projectId: 'proj-1', worktreeId: 'wt-1', ...fields }],
            }),
          );
        const resetSummaries = (): void =>
          useActivityStore.setState({
            worktreeSummaries: {},
            summaryGenerating: {},
          });

        it('reads its summary from that computer, bounded, keeps it current from its pushes, and offers no Refresh', async () => {
          resetSummaries();
          const fake = activityFake((channel) =>
            channel === 'worktree-summary:load'
              ? hostSummary({
                  title: 't'.repeat(600),
                  description: 'd'.repeat(5_000),
                  highlights: Array.from({ length: 60 }, (_, i) => `h${i}`),
                  repos: [{ name: 'canopy', description: 'app', extra: 1 }],
                  secret: 'kept there',
                })
              : undefined,
          );
          await openPairedTask(fake);
          calls.length = 0;
          const view = await renderActivity();
          try {
            // Opening its Activity reads it, by that computer's own ids.
            await settle(() => storedSummary() !== undefined);
            expect(
              activityReads(fake, ['worktree-summary:load'])[0],
            ).toMatchObject(TASK_READ);
            expect(storedSummary()).toEqual({
              ...hostSummary(),
              title: 't'.repeat(512),
              description: 'd'.repeat(4_000),
              highlights: Array.from({ length: 50 }, (_, i) => `h${i}`),
              repos: [{ name: 'canopy', description: 'app' }],
            });
            // The Activity panel shows it.
            await settle(() => view.text().includes('t'.repeat(40)));
            // Read-only: no Refresh or Generate, and none goes out.
            expect(
              document.querySelector('[aria-label="Refresh summary"]'),
            ).toBeNull();
            expect(
              document.querySelector(
                '[data-testid="activity-summary-generate"]',
              ),
            ).toBeNull();
            const invokes = fake.invokes.length;
            await act(async () => {
              await useActivityStore
                .getState()
                .refreshWorktreeSummary(PAIRED_PROJECT, PAIRED_WORKTREE);
            });
            expect(fake.invokes.length).toBe(invokes);
            // Nor does this computer's own summary IPC run for it.
            expect(
              calls.filter((call) =>
                /(load|refresh)WorktreeSummar/.test(call.path),
              ),
            ).toEqual([]);
            // Its pushes keep it current; a foreign or malformed one is dropped.
            pushSummary(fake, 'worktree-summary:updated', {
              summary: hostSummary({ title: 'Newer' }),
            });
            expect(storedSummary()).toMatchObject({ title: 'Newer' });
            pushSummary(fake, 'worktree-summary:updated', {
              summary: { title: 3 },
            });
            pushSummary(fake, 'worktree-summary:updated', {
              worktreeId: 'wt-other',
              summary: hostSummary({ title: 'Not this task' }),
            });
            expect(storedSummary()).toMatchObject({ title: 'Newer' });
            expect(
              Object.keys(useActivityStore.getState().worktreeSummaries),
            ).toEqual([PAIRED_KEY]);
            pushSummary(fake, 'worktree-summary:generating', {
              generating: true,
            });
            expect(
              useActivityStore.getState().summaryGenerating[PAIRED_KEY],
            ).toBe(true);
            // Read-only while that computer generates: no Refresh, idle or
            // busy, and its header says it's generating.
            await settle(() => view.text().includes('generating…'));
            expect(
              document.querySelector('[aria-label^="Refresh"]'),
            ).toBeNull();
            // With no summary saved yet, its first generation shows too.
            act(() => resetSummaries());
            await settle(() => !view.text().includes('generating…'));
            pushSummary(fake, 'worktree-summary:generating', {
              generating: true,
            });
            await settle(() => view.text().includes('generating…'));
            expect(
              document.querySelector('[aria-label^="Refresh"]'),
            ).toBeNull();
          } finally {
            view.unmount();
            resetSummaries();
          }
        });

        it('keeps nothing from a summary read a teardown overtook, and reads it again after a reconnect or the account check, only while connected', async () => {
          resetSummaries();
          let reply: unknown = hostSummary({ title: 'A' });
          const fake = activityFake((channel) =>
            channel === 'worktree-summary:load' ? reply : undefined,
          );
          await openPairedTask(fake);
          const { loadWorktreeSummary } = useActivityStore.getState();
          const load = (): Promise<void> =>
            act(async () => {
              await useActivityStore
                .getState()
                .loadWorktreeSummary(PAIRED_PROJECT, PAIRED_WORKTREE);
            });
          const idle = (): Promise<void> =>
            act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
            });
          try {
            await load();
            expect(storedSummary()).toMatchObject({ title: 'A' });
            // That computer is unpaired once its answer passed the fences.
            reply = {
              ...hostSummary({ title: 'B' }),
              get highlights(): unknown {
                advancePairedDeviceReadFence(MAC);
                clearPairedComputers({ deviceIds: new Set([MAC]) });
                return [];
              },
            };
            await load();
            expect(storedSummary()).toBeUndefined();
            // A new pairing reads it as usual, and again after a reconnect.
            reply = hostSummary({ title: 'C' });
            await openPairedTask(fake);
            // A generating flag for a summary not read yet is cleared on a
            // reconnect too, when the disconnect lost its end.
            pushSummary(fake, 'worktree-summary:generating', {
              generating: true,
            });
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            expect(
              useActivityStore.getState().summaryGenerating[PAIRED_KEY],
            ).toBe(false);
            await load();
            expect(storedSummary()).toMatchObject({ title: 'C' });
            // A read that a newer push from it overtook writes nothing.
            const late = deferred();
            reply = late.promise;
            const pending = useActivityStore
              .getState()
              .loadWorktreeSummary(PAIRED_PROJECT, PAIRED_WORKTREE);
            pushSummary(fake, 'worktree-summary:updated', {
              summary: hostSummary({ title: 'Pushed' }),
            });
            late.resolve(hostSummary({ title: 'Older' }));
            await act(async () => {
              await pending;
            });
            expect(storedSummary()).toMatchObject({ title: 'Pushed' });
            // Of two reads out at once, only the later one writes, whichever
            // reply comes back last.
            const first = deferred();
            const second = deferred();
            reply = first.promise;
            const earlier = useActivityStore
              .getState()
              .loadWorktreeSummary(PAIRED_PROJECT, PAIRED_WORKTREE);
            await idle();
            reply = second.promise;
            const later = useActivityStore
              .getState()
              .loadWorktreeSummary(PAIRED_PROJECT, PAIRED_WORKTREE);
            await idle();
            second.resolve(hostSummary({ title: 'Later' }));
            await act(async () => {
              await later;
            });
            first.resolve(hostSummary({ title: 'Earlier' }));
            await act(async () => {
              await earlier;
            });
            expect(storedSummary()).toMatchObject({ title: 'Later' });
            // A generating flag whose end a disconnect lost is cleared when
            // it's read again.
            pushSummary(fake, 'worktree-summary:generating', {
              generating: true,
            });
            reply = hostSummary({ title: 'D' });
            act(() => fake.emitUpdate(MAC, { type: 'reconnected' }));
            await settle(
              () => (storedSummary() as { title?: string })?.title === 'D',
            );
            expect(
              useActivityStore.getState().summaryGenerating[PAIRED_KEY],
            ).toBe(false);
            // A read refused during the account check is read again once
            // the same account is confirmed.
            // A generating push held during the check keeps its flag once
            // replayed: the reread then doesn't clear it.
            setPairedAccountUnconfirmed(true);
            pushSummary(fake, 'worktree-summary:generating', {
              generating: true,
            });
            reply = hostSummary({ title: 'E' });
            await load();
            expect(storedSummary()).toMatchObject({ title: 'D' });
            act(() => setPairedAccountUnconfirmed(false));
            await settle(
              () => (storedSummary() as { title?: string })?.title === 'E',
            );
            expect(
              useActivityStore.getState().summaryGenerating[PAIRED_KEY],
            ).toBe(true);
            // Not while that computer is cut off.
            act(() => fake.emitState(MAC, { status: 'connecting' }));
            reply = hostSummary({ title: 'F' });
            const reread = jest.spyOn(
              useActivityStore.getState(),
              'loadWorktreeSummary',
            );
            setPairedAccountUnconfirmed(true);
            act(() => setPairedAccountUnconfirmed(false));
            await idle();
            expect(reread).not.toHaveBeenCalled();
            expect(storedSummary()).toMatchObject({ title: 'E' });
          } finally {
            // The store copied any spy into every later state.
            useActivityStore.setState({ loadWorktreeSummary });
            setPairedAccountUnconfirmed(false);
            act(() =>
              fake.emitState(MAC, {
                status: 'connected',
                version: { protocolVersion: 26, appVersion: '1.25.0' },
                capabilities: [...OLDER_HOST, 'activityReads'],
              }),
            );
            await idle();
            resetSummaries();
          }
        });

        it('reads its summary on its standalone Summary card too, with no Activity panel open', async () => {
          resetSummaries();
          const fake = activityFake((channel) =>
            channel === 'worktree-summary:load' ? hostSummary() : undefined,
          );
          await openPairedTask(fake);
          const container = document.createElement('div');
          document.body.append(container);
          const root: Root = createRoot(container);
          try {
            await act(async () => {
              root.render(
                <SummarySection
                  projectId={PAIRED_PROJECT}
                  worktreeId={PAIRED_WORKTREE}
                />,
              );
              await Promise.resolve();
            });
            await settle(() =>
              (container.textContent ?? '').includes('Wire the paired summary'),
            );
            expect(
              container.querySelector('[aria-label="Refresh summary"]'),
            ).toBeNull();
          } finally {
            act(() => root.unmount());
            container.remove();
            resetSummaries();
          }
        });

        it('says an older computer needs an update on its Summary, in the panel and on its standalone card', async () => {
          resetSummaries();
          const fake = activityFake(() => undefined, OLDER_HOST);
          await openPairedTask(fake);
          const view = await renderActivity();
          const container = document.createElement('div');
          document.body.append(container);
          const root: Root = createRoot(container);
          try {
            await act(async () => {
              root.render(
                <SummarySection
                  projectId={PAIRED_PROJECT}
                  worktreeId={PAIRED_WORKTREE}
                />,
              );
              await Promise.resolve();
            });
            const card = (container.textContent ?? '').toLowerCase();
            for (const text of [view.text(), card]) {
              expect(text).toContain('update needed');
              expect(text).toContain('update mac to see this here');
            }
            // It's asked nothing.
            expect(activityReads(fake, ['worktree-summary:load'])).toEqual([]);
          } finally {
            act(() => root.unmount());
            container.remove();
            view.unmount();
          }
        });

        /** A fake whose next live-task reply is the one the test sets. */
        function lateReplyFake(): {
          readonly fake: FakePairedComputersApi;
          readonly next: () => ReturnType<typeof deferred>;
        } {
          let late: ReturnType<typeof deferred> | null = null;
          const fake = activityFake((channel) => {
            if (channel !== 'activity:list-live-bg-tasks') return undefined;
            const reply = late?.promise ?? { chats: {} };
            late = null;
            return reply;
          });
          return {
            fake,
            next: () => {
              late = deferred();
              return late;
            },
          };
        }
        it('keeps no more than 200 chats once pushes during a read are merged, and drops a read its pushes overran', async () => {
          const { fake, next } = lateReplyFake();
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          const replyChats = (
            prefix: string,
            count: number,
          ): Record<string, unknown> =>
            Object.fromEntries(
              Array.from({ length: count }, (_, index) => [
                `${prefix}${index}`,
                liveChat('task-r'),
              ]),
            );
          // A 200-chat reply, and a new chat pushed while it was out.
          let reply = next();
          let read = readPaired();
          pushLive(fake, { chatId: 'chat-new', ...liveChat('task-n') });
          reply.resolve({ chats: replyChats('chat-r', 200) });
          await act(async () => {
            await read;
          });
          expect(pairedMirrorKeys()).toHaveLength(200);
          // The newer pushed chat is the one the cap keeps.
          expect(pairedMirrorKeys()).toContain(pairedChatKey('chat-new'));
          // Pushes for 201 chats while a read is out: that reply is dropped.
          for (const chatId of pairedMirrorKeys())
            pushLive(fake, {
              chatId: chatId.split(':').pop(),
              sessionActive: false,
              liveTasks: [],
            });
          reply = next();
          read = readPaired();
          for (let index = 0; index < 201; index += 1)
            pushLive(fake, {
              chatId: `chat-x${index}`,
              sessionActive: false,
              liveTasks: [],
            });
          reply.resolve({ chats: { 'chat-late': liveChat('task-l') } });
          await act(async () => {
            await read;
          });
          expect(pairedMirrorKeys()).toEqual([]);
        });

        it('writes nothing for a read that a teardown fenced off', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          useActivityStore.setState({ bgProcesses: {} });
          const { fake, next } = lateReplyFake();
          await openPairedTask(fake);
          try {
            const reply = next();
            let resolved: Promise<void> = Promise.resolve();
            act(() => {
              resolved = useActivityStore
                .getState()
                .resolveBackgroundProcesses(PAIRED_PROJECT, PAIRED_WORKTREE, [
                  qMac('chat-1'),
                ]);
            });
            advancePairedDeviceReadFence(MAC);
            clearPairedComputers('every-computer');
            reply.resolve({ chats: { 'chat-1': liveChat('task-1') } });
            await act(async () => {
              await resolved;
            });
            expect(
              Object.keys(useActivityStore.getState().bgProcesses).filter(
                (key) => key.includes(MAC),
              ),
            ).toEqual([]);
          } finally {
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it('says the same on its standalone Background Processes card, served or from an older computer', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          const rows = [
            runningProcess('bg-1', 'task-1', 'pnpm run dev there'),
            runningProcess('bg-2', 'task-2', 'pnpm test there'),
          ];
          try {
            for (const [capabilities, says, hides] of [
              [
                [...OLDER_HOST, 'activityReads'],
                ['live status not available yet', 'pnpm run dev there'],
                '2 active',
              ],
              [
                OLDER_HOST,
                ['update needed', 'update mac to see this here'],
                'pnpm run dev there',
              ],
            ] as const) {
              await openPairedTask(activityFake(() => undefined, capabilities));
              useActivityStore.setState({
                bgProcesses: { ...previous, [PAIRED_KEY]: rows },
              });
              const container = document.createElement('div');
              document.body.append(container);
              const root: Root = createRoot(container);
              await act(async () => {
                root.render(
                  <BackgroundProcessesSection
                    projectId={PAIRED_PROJECT}
                    worktreeId={PAIRED_WORKTREE}
                    processes={rows}
                  />,
                );
                await Promise.resolve();
              });
              const text = (container.textContent ?? '').toLowerCase();
              act(() => root.unmount());
              container.remove();
              for (const line of says) expect(text).toContain(line);
              expect(text).not.toContain(hides);
            }
          } finally {
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it('keeps no more than 1,000 of its live tasks, from replies or pushes', async () => {
          const ids = (prefix: string, count: number): string[] =>
            Array.from({ length: count }, (_, index) => `${prefix}${index}`);
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks'
              ? {
                  chats: Object.fromEntries(
                    Array.from({ length: 8 }, (_, index) => [
                      `chat-${index}`,
                      liveChat(...ids(`task-${index}-`, 150)),
                    ]),
                  ),
                }
              : undefined,
          );
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          const heldTasks = (): number =>
            Object.entries(useLiveBackgroundTaskStore.getState().byChat)
              .filter(([key]) => key.startsWith(`${PAIRED_KEY}/`))
              .reduce((total, [, entry]) => total + entry.liveTasks.length, 0);
          // Six chats of 150 fit; the seventh and eighth would pass 1,000.
          expect(pairedMirrorKeys()).toHaveLength(6);
          expect(heldTasks()).toBe(900);
          // A push past the budget is refused; what's held stays.
          pushLive(fake, { chatId: 'chat-x', ...liveChat(...ids('x-', 150)) });
          expect(pairedMirrorKeys()).not.toContain(pairedChatKey('chat-x'));
          pushLive(fake, { chatId: 'chat-y', ...liveChat(...ids('y-', 100)) });
          expect(pairedMirrorKeys()).toContain(pairedChatKey('chat-y'));
          expect(heldTasks()).toBe(1_000);
        });

        it("holds no more than 1,000 of its live tasks in a read's pushes either, and none for a chat that ended", async () => {
          const ids = (prefix: string, count: number): string[] =>
            Array.from({ length: count }, (_, index) => `${prefix}${index}`);
          const sortedKeys = (...chatIds: string[]): string[] =>
            chatIds.map(pairedChatKey).sort();
          const { fake, next } = lateReplyFake();
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          // Pushes while a read is out pass 1,000 tasks: a second read
          // emptied the mirror between them, so each push fit there.
          let reply = next();
          let read = readPaired();
          for (let index = 0; index < 6; index += 1)
            pushLive(fake, {
              chatId: `chat-d${index}`,
              ...liveChat(...ids(`d${index}-`, 150)),
            });
          await act(async () => {
            await readPaired();
          });
          expect(pairedMirrorKeys()).toEqual([]);
          for (const chatId of ['chat-e0', 'chat-e1'])
            pushLive(fake, { chatId, ...liveChat(...ids(`${chatId}-`, 150)) });
          reply.resolve({ chats: { 'chat-late': liveChat('task-l') } });
          await act(async () => {
            await read;
          });
          // That read is dropped, and the pushes stand.
          expect(pairedMirrorKeys().sort()).toEqual(
            sortedKeys('chat-e0', 'chat-e1'),
          );
          // Chats that ended carry no tasks into a read's pushes, whatever
          // that computer sends with them.
          reply = next();
          read = readPaired();
          for (let index = 0; index < 6; index += 1)
            pushLive(fake, {
              chatId: `chat-z${index}`,
              sessionActive: false,
              liveTasks: liveChat(...ids(`z${index}-`, 200)).liveTasks,
            });
          pushLive(fake, { chatId: 'chat-y', ...liveChat('task-y') });
          reply.resolve({ chats: { 'chat-late': liveChat('task-l') } });
          await act(async () => {
            await read;
          });
          expect(pairedMirrorKeys().sort()).toEqual(
            sortedKeys('chat-late', 'chat-y'),
          );
        });

        it('offers no Stop in its transcript, which only its own computer could act on', () => {
          const target = {
            projectId: PAIRED_PROJECT,
            worktreeId: PAIRED_WORKTREE,
            chatId: qMac('chat-1'),
          };
          expect(
            deriveNativeTaskStopTarget({
              readOnly: false,
              target,
              lockedHarness: 'claude',
            }),
          ).toBeNull();
          // A local task's Stop is unchanged.
          const local = {
            projectId: 'proj-local',
            worktreeId: 'wt-local',
            chatId: 'chat-1',
          };
          expect(
            deriveNativeTaskStopTarget({
              readOnly: false,
              target: local,
              lockedHarness: 'claude',
            }),
          ).toEqual(local);
        });

        it('offers App Advisor no Stop for its background work, which only its own computer could act on', async () => {
          const previous = useActivityStore.getState().bgProcesses;
          const fake = activityFake((channel) =>
            channel === 'activity:list-live-bg-tasks'
              ? { chats: { 'chat-2': liveChat('task-live') } }
              : undefined,
          );
          await openPairedTask(fake);
          await act(async () => {
            await readPaired();
          });
          useActivityStore.setState({
            bgProcesses: {
              ...previous,
              [PAIRED_KEY]: [
                {
                  ...runningProcess('bg-1', 'task-1', 'pnpm run dev there'),
                  canStop: true,
                },
              ],
            },
          });
          try {
            const scope = {
              projectId: PAIRED_PROJECT,
              worktreeId: PAIRED_WORKTREE,
            };
            const listed = await dispatchAppAction({
              requestId: 'list-paired-background-work',
              source: 'assistant',
              action: {
                type: 'worktree-chat.list_background_processes',
                ...scope,
              },
            });
            expect(listed).toMatchObject({
              ok: true,
              result: {
                processes: [
                  { taskId: 'task-1', canStop: false },
                  { taskId: 'task-live', canStop: false },
                ],
              },
            });
            for (const [chatId, taskId] of [
              [qMac('chat-1'), 'task-1'],
              [qMac('chat-2'), 'task-live'],
            ]) {
              const stopped = await dispatchAppAction({
                requestId: `stop-paired-${taskId}`,
                source: 'assistant',
                action: {
                  type: 'worktree-chat.stop_background_process',
                  ...scope,
                  chatId,
                  taskId,
                },
              });
              expect(stopped).toMatchObject({
                ok: false,
                error: { code: 'surface_unavailable' },
              });
            }
          } finally {
            useActivityStore.setState({ bgProcesses: previous });
          }
        });

        it("asks an older computer nothing and says to update it, by this computer's name for it", async () => {
          const previous = useActivityStore.getState().bgProcesses;
          const fake = activityFake(() => undefined, OLDER_HOST);
          await openPairedTask(fake);
          // Its transcript shows a process, whose status this window can't know.
          useActivityStore.setState({
            bgProcesses: {
              ...previous,
              [PAIRED_KEY]: [
                runningProcess('bg-1', 'task-1', 'pnpm run dev there'),
              ],
            },
          });
          calls.length = 0;
          const view = await renderActivity();
          try {
            expect(view.text()).toContain('agent background processes');
            expect(view.text()).toContain('update mac to see this here');
            expect(view.text()).toContain('update needed');
            // Its name, from its hostname, stays out of session replay.
            expect(view.masked()).toContain('Mac');
            expect(view.text()).not.toContain('1 active');
            expect(activityReads(fake)).toEqual([]);
            expect(callsNamingThePairedComputer()).toEqual([]);
            expect(localCallsWithPairedIds).toEqual([]);
          } finally {
            view.unmount();
            useActivityStore.setState({ bgProcesses: previous });
          }
        });
      });
    });

    it('gives each feature it keeps off a panel or command, and a stage-2 ticket where one exists', () => {
      for (const [feature, support] of features) {
        expect(
          support.panelKinds.length + support.commands.length,
        ).toBeGreaterThan(0);
        // Features with no stage-2 ticket yet: the computer that owns the task
        // serves them only through its own window.
        if (
          [
            'scripts',
            'browser',
            'chatTabs',
            'worktrees',
            'ledger',
            'cost',
            'sessionBreakdown',
          ].includes(feature)
        )
          continue;
        expect(support.ticket).toMatch(/^CAN-\d+$/);
      }
    });

    it.each(shortcutCases)(
      'the %s shortcut does nothing for it and calls nothing with its ids',
      async (_command, shortcut) => {
        await openPairedTask();
        calls.length = 0;
        shortcut.run(PAIRED_PROJECT, PAIRED_WORKTREE);
        expect(shortcut.reached()).toBe(false);
        expect(callsNamingThePairedComputer()).toEqual([]);
        expect(localCallsWithPairedIds).toEqual([]);
      },
    );

    it.each(shortcutCases)(
      'the %s shortcut still works for a task on this computer',
      (_command, shortcut) => {
        showLocalTask();
        shortcut.run(LOCAL_PROJECT, LOCAL_WORKTREE);
        expect(shortcut.reached()).toBe(true);
      },
    );

    it('offers none of its hidden kinds in the add menu and new-tab picker, the always-added Browser row included', async () => {
      await openPairedTask();
      const kinds = (worktreeKey: string): PanelKind[] =>
        listAddablePanels(worktreeKey).map((entry) => entry.kind);
      const offeredLocally = kinds(`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`).filter(
        (kind) => PAIRED_COMPUTER_HIDDEN_PANEL_KINDS.has(kind),
      );
      expect(offeredLocally).toContain('browser');
      expect(offeredLocally).toContain('change-diagram');
      expect(
        kinds(PAIRED_KEY).filter((kind) =>
          PAIRED_COMPUTER_HIDDEN_PANEL_KINDS.has(kind),
        ),
      ).toEqual([]);
    });

    it('offers no File or Terminal row in the new-tab picker for it', async () => {
      await openPairedTask();
      const rows = (worktreeKey: string): string[] => {
        const host = document.createElement('div');
        document.body.append(host);
        const root = createRoot(host);
        act(() => {
          root.render(
            createElement(PanelSurfacePicker, {
              worktreeKey,
              groupId: GROUP_ID,
              addTab: () => undefined,
            }),
          );
        });
        const ids = [...host.querySelectorAll('[data-testid]')].map(
          (node) => node.getAttribute('data-testid') ?? '',
        );
        act(() => root.unmount());
        return ids.filter(
          (id) =>
            id === 'side-panel-empty-item-file' ||
            id === 'side-panel-empty-item-terminal',
        );
      };
      expect(rows(`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`)).toEqual([
        'side-panel-empty-item-file',
        'side-panel-empty-item-terminal',
      ]);
      expect(rows(PAIRED_KEY)).toEqual([]);
    });

    it('lists none of them in the command palette for it', async () => {
      showLocalTask();
      const local = buildBaseCommands({
        projectId: LOCAL_PROJECT,
        worktreeId: LOCAL_WORKTREE,
      }).map((command) => command.id);
      expect(
        local.filter((id) => PAIRED_COMPUTER_BLOCKED_COMMANDS.has(id)),
      ).not.toEqual([]);

      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      const paired = buildBaseCommands({
        projectId: PAIRED_PROJECT,
        worktreeId: PAIRED_WORKTREE,
      }).map((command) => command.id);
      expect(
        paired.filter((id) => PAIRED_COMPUTER_BLOCKED_COMMANDS.has(id)),
      ).toEqual([]);
    });

    it('refuses a palette entry listed before the window switched to it', async () => {
      showLocalTask();
      const listed = buildBaseCommands({
        projectId: LOCAL_PROJECT,
        worktreeId: LOCAL_WORKTREE,
      }).filter((command) => PAIRED_COMPUTER_BLOCKED_COMMANDS.has(command.id));
      expect(listed).not.toEqual([]);

      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      calls.length = 0;
      for (const command of listed) {
        await expect(command.execute()).resolves.toEqual({
          closePalette: false,
          error: PAIRED_COMPUTER_COMMAND_UNAVAILABLE_MESSAGE,
        });
      }
      expect(openCurrentWorktreePr).not.toHaveBeenCalled();
      expect(useNavigationStore.getState().fileSearchPaletteOpen).toBe(false);
      expect(callsNamingThePairedComputer()).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    // CAN-8568: the shortcuts, palette and Usage panel act on the task the
    // window shows, also when it is on another computer.
    it('splits its layout from the panel shortcut, like a task on this computer', async () => {
      await openPairedTask();
      openLayout(PAIRED_KEY);
      useNavigationStore.setState({ activePage: 'main' });
      const groups = (): number =>
        Object.keys(
          usePanelLayoutStore.getState().layouts[PAIRED_KEY]?.groups ?? {},
        ).length;
      expect(groups()).toBe(1);
      press({ key: '\\' });
      expect(groups()).toBe(2);
      expect(callsNamingThePairedComputer()).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('creates no chat tab from the new-tab shortcut for it, as a task on this computer does', async () => {
      showLocalTask();
      openLayout(`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`);
      useNavigationStore.setState({ activePage: 'main' });
      press({ key: 't' });
      expect(createTab).toHaveBeenCalledTimes(1);

      createTab.mockClear();
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      openLayout(PAIRED_KEY);
      useNavigationStore.setState({ activePage: 'main' });
      useChatStore.setState({ createTab });
      press({ key: 't' });
      expect(createTab).not.toHaveBeenCalled();
      // It offers the "new ..." commands instead of doing nothing.
      expect(useNavigationStore.getState().commandPaletteOpen).toBe(true);
    });

    /** The paired task's hydrated active chat, as its panel binds it. */
    function pairedChatId(): string {
      const id = useChatStore.getState().worktreeChats[PAIRED_KEY]?.activeTabId;
      if (!id) throw new Error('no paired chat');
      return id;
    }

    it('keeps its last chat panel open on the close-tab shortcut, which would ask the other computer for a replacement', async () => {
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      openLayout(PAIRED_KEY, pairedChatId());
      useNavigationStore.setState({ activePage: 'main' });
      calls.length = 0;
      press({ key: 'w' });
      expect(tabKinds(PAIRED_KEY)).toEqual(['chat']);
      expect(createTab).not.toHaveBeenCalled();
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('keeps a group holding its chat on Close Group, which would ask the other computer to close the chat', async () => {
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      const chatId = pairedChatId();
      openLayout(PAIRED_KEY, chatId);
      useNavigationStore.setState({ activePage: 'main' });
      // Split, then focus the chat's group again and close it.
      press({ key: '\\' });
      usePanelLayoutStore.getState().focusGroup(PAIRED_KEY, GROUP_ID);
      // The palette doesn't offer it there either.
      expect(
        buildPanelCommands(
          { projectId: PAIRED_PROJECT, worktreeId: PAIRED_WORKTREE },
          getPanelLayoutViewModel(PAIRED_KEY),
        ).map((command) => command.id),
      ).not.toContain('panel-close-group');
      calls.length = 0;
      press({ key: 'w', shiftKey: true });
      const layout = usePanelLayoutStore.getState().layouts[PAIRED_KEY];
      expect(Object.keys(layout?.groups ?? {})).toHaveLength(2);
      expect(
        layout?.groups[GROUP_ID]?.tabs.map((tab) => tab.instance?.chatTabId),
      ).toEqual([chatId]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('lists and runs the panel commands for it from the palette', async () => {
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      openLayout(PAIRED_KEY);
      const shown = { projectId: PAIRED_PROJECT, worktreeId: PAIRED_WORKTREE };
      const split = buildPanelCommands(
        shown,
        getPanelLayoutViewModel(PAIRED_KEY),
      ).find((command) => command.id === 'panel-split-right');
      if (!split) throw new Error('no Split Right for it');
      expect(await Promise.resolve(split.execute())).toEqual({
        closePalette: true,
      });
      expect(
        Object.keys(
          usePanelLayoutStore.getState().layouts[PAIRED_KEY]?.groups ?? {},
        ),
      ).toHaveLength(2);
    });

    it('gives the palette its task and active chat, so only the table drops its commands', async () => {
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      const availability = getPaletteCommandAvailability(null, null);
      expect(availability.hasNormalSelectedWorktree).toBe(true);
      expect(availability.hasActiveChatTab).toBe(
        useChatStore.getState().worktreeChats[PAIRED_KEY]?.activeTabId !==
          undefined,
      );
      expect(availability.shownTaskProjectId).toBe(PAIRED_PROJECT);
    });

    it("shows its Usage panel's active chat as running on the other computer, with none of this computer's usage", async () => {
      useChatStore.setState({ selectedWorktree: null });
      await openPairedTask();
      // This computer's own account, which the panel must not show for it.
      const observability = useObservabilityStore.getState();
      const automations = useAutomationsStore.getState();
      useAutomationsStore.setState({
        subscribeBridge: () => (): void => undefined,
        hydrate: () => Promise.resolve(),
      });
      useObservabilityStore.setState({
        initialize: () => Promise.resolve(),
        usage: {
          updatedAt: new Date(0).toISOString(),
          providers: [
            {
              provider: 'codex',
              authState: 'authenticated',
              hasRemainingLimits: true,
              accountEmail: 'local-account@example.com',
              subscriptionLabel: 'Local plan',
            },
            {
              provider: 'claude',
              authState: 'authenticated',
              hasRemainingLimits: true,
              accountEmail: 'local-claude@example.com',
              subscriptionLabel: 'Local Claude plan',
            },
          ],
        },
      });
      // The 'all' view is this computer's usage by design, so the fixture is
      // known to render there.
      const allHost = document.createElement('div');
      document.body.append(allHost);
      const allRoot = createRoot(allHost);
      act(() => {
        allRoot.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: renderPanelContent({
              panelId: 'usage-all',
              kind: 'usage',
              instance: { variant: 'all' },
              isActive: true,
              isVisible: true,
            }),
          }),
        );
      });
      await settle(() =>
        (allHost.textContent ?? '').includes('local-claude@example.com'),
      );
      expect(allHost.textContent).toContain('local-claude@example.com');
      act(() => allRoot.unmount());
      allHost.remove();
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: renderPanelContent({
              panelId: 'usage-1',
              kind: 'usage',
              instance: { variant: 'active-chat' },
              isActive: true,
              isVisible: true,
            }),
          }),
        );
      });
      await settle(
        () => host.querySelector('[data-testid="usage-panel"]') !== null,
      );
      try {
        expect(
          host.querySelector('[data-testid="usage-panel-paired-chat"]'),
        ).not.toBeNull();
        expect(
          host.querySelector('[data-testid="usage-panel-cloud-chat"]'),
        ).toBeNull();
        expect(host.textContent).not.toContain('local-account@example.com');
        expect(host.textContent).not.toContain('local-claude@example.com');
        expect(host.textContent).not.toContain('AI Credits');
        // It names no billing source: the other computer may route the chat
        // through an account or AI Credits.
        expect(host.textContent).toContain(
          "This chat runs on the other computer. Its usage isn't available here.",
        );
        // Nor this computer's update time and Refresh.
        expect(
          host.querySelector('[data-testid="usage-updated-line"]'),
        ).toBeNull();
      } finally {
        act(() => root.unmount());
        host.remove();
        useObservabilityStore.setState({
          initialize: observability.initialize,
          usage: observability.usage,
        });
        useAutomationsStore.setState({
          subscribeBridge: automations.subscribeBridge,
          hydrate: automations.hydrate,
        });
      }
    });

    it('covers every blocked command by a shortcut case or the palette', async () => {
      // A local task with an active chat lists the commands that need one.
      await openPairedTask();
      const chats = useChatStore.getState().worktreeChats[PAIRED_KEY];
      showLocalTask();
      if (chats)
        useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [`${LOCAL_PROJECT}/${LOCAL_WORKTREE}`]: chats,
          },
        }));
      const inPalette = new Set<string>(
        buildBaseCommands({
          projectId: LOCAL_PROJECT,
          worktreeId: LOCAL_WORKTREE,
        }).map((command) => command.id),
      );
      for (const command of PAIRED_COMPUTER_BLOCKED_COMMANDS) {
        expect({
          command,
          covered: SHORTCUTS[command] !== undefined || inPalette.has(command),
        }).toEqual({ command, covered: true });
      }
    });
  });

  describe('read and attention markers on the other computer (CAN-7866)', () => {
    const PAIRED_PROJECT = qMac('proj-1');
    const PAIRED_WORKTREE = qMac('wt-1');
    const PAIRED_KEY = `${PAIRED_PROJECT}/${PAIRED_WORKTREE}`;
    const CHAT_GROUP = 'chat-group';
    const SERVES_READ_STATE: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'readState'],
    };

    const transcriptAt = (
      transcriptRevision: number,
    ): NonNullable<ChatTab['transcript']> => ({
      format: 'complete-message-jsonl-v1' as const,
      committedMessageCount: 1,
      committedByteLength: 100,
      transcriptRevision,
      hasActiveSidecar: false,
    });

    /**
     * The chat as the other computer holds it: unread, raised 3 times; with
     * `secondChat`, a second unread chat beside it, raised twice.
     */
    function raisedSnapshot(
      markerRevision: unknown,
      secondChat: boolean,
      transcriptRevision: unknown = 7,
      unread = true,
      revision = 1,
    ): ChatStateSnapshot {
      const snapshot = makeWireSnapshot({ revision });
      const [tab] = snapshot.tabsFile.tabs;
      if (tab === undefined) throw new Error('the snapshot has no chat');
      snapshot.tabsFile.tabs = [
        {
          ...tab,
          unread,
          // A value off the wire: whatever the other computer sent.
          ...({ markerRevision } as { markerRevision?: number }),
          transcript: transcriptAt(transcriptRevision as number),
        },
        ...(secondChat
          ? [
              {
                ...tab,
                id: 'chat-2',
                title: 'Second remote chat',
                unread: true,
                markerRevision: 2,
                transcript: transcriptAt(5),
              },
            ]
          : []),
      ];
      return snapshot;
    }

    interface ReadStateHost {
      readonly fake: FakePairedComputersApi;
      /** Every read-state command the other computer received, in order. */
      readonly received: Record<string, unknown>[];
      /** What it answers each one. */
      answer: ChatCommandOutcome;
      /** The chat's revision there, which each push moves. */
      revision: number;
      /** The chats whose transcript head this window read (CAN-8362). */
      readonly headReads: string[];
      /** The transcript head it answers a read with. */
      head: number;
      /** Whether its chat is unread there, as a state read answers. */
      unread: boolean;
      /** Its state reads, counted (CAN-8515). */
      stateReads: number;
      /** Runs as each read-state command arrives, before it is answered. */
      onCommand?: () => void;
      /** The revision a Mark as unread commits at; the next one if unset. */
      unreadCommit?: number;
      /** What a Mark as unread is answered with, when not at once. */
      unreadAnswer?: Promise<ChatCommandResult>;
      /** Holds or fails the next state read until it settles (CAN-8537). */
      nextRead?: Promise<void>;
      /** Its state reads carry no rows, as for a chat not active there. */
      bodyless?: boolean;
      /** The chat's transcript revision its state reads report. */
      transcriptRevision?: number;
    }

    function readStateHost(options?: {
      readonly state?: PairedComputerState;
      readonly markerRevision?: unknown;
      readonly answer?: ChatCommandOutcome;
      readonly secondChat?: boolean;
      readonly transcriptRevision?: unknown;
    }): ReadStateHost {
      const host: ReadStateHost = {
        received: [],
        answer: options?.answer ?? 'applied',
        revision: 1,
        headReads: [],
        head: 9,
        unread: true,
        stateReads: 0,
        fake: makeFakePairedComputersApi({
          initialState: options?.state ?? SERVES_READ_STATE,
          onInvoke: (_deviceId, channel, args) => {
            if (channel === 'chat:get-state') {
              host.stateReads += 1;
              // Read as it stands when asked.
              const snapshot = raisedSnapshot(
                options !== undefined && 'markerRevision' in options
                  ? options.markerRevision
                  : 3,
                options?.secondChat === true,
                host.transcriptRevision ??
                  (options !== undefined && 'transcriptRevision' in options
                    ? options.transcriptRevision
                    : 7),
                host.unread,
                host.revision,
              );
              if (host.bodyless === true)
                snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
                  ...tab,
                  messages: [],
                  transcriptLoaded: false,
                }));
              const gate = host.nextRead;
              host.nextRead = undefined;
              // Answered when the gate opens.
              return gate === undefined ? snapshot : gate.then(() => snapshot);
            }
            if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
            if (channel === 'approval:pending-requests') return [];
            if (channel === 'approval:resolved-default') return 'ask';
            if (channel === 'chat:get-transcript-page') {
              host.headReads.push(
                String((args[0] as { chatId: string }).chatId),
              );
              return {
                messages: [],
                totalMessages: 0,
                transcriptRevision: host.head,
              };
            }
            if (channel === 'chat:command') {
              const envelope = args[0] as ChatCommandEnvelope;
              const command = envelope.command as Record<string, unknown>;
              if (
                command.type === 'chat.mark_unread' &&
                host.unreadAnswer !== undefined
              ) {
                host.received.push(command);
                return host.unreadAnswer;
              }
              // Tab activation is this window's own and never crosses.
              if (command.type !== 'chat.activate_tab') {
                host.received.push(command);
                host.onCommand?.();
              }
              return {
                commandId: envelope.commandId,
                revision:
                  command.type === 'chat.mark_unread'
                    ? (host.unreadCommit ?? host.revision + 1)
                    : host.revision,
                outcome: host.answer,
              } satisfies ChatCommandResult;
            }
            return undefined;
          },
        }),
      };
      return host;
    }

    const shownTab = (): ChatTab | undefined => {
      const chats = useChatStore.getState().worktreeChats[PAIRED_KEY];
      return chats?.tabs.find((tab) => tab.id === chats.activeTabId);
    };

    let stopPushes: (() => void) | null = null;
    let stopVisibleSync: (() => void) | null = null;

    /** The task's panels, as WorktreePart lays them out: its chat in view. */
    function layOutPanels(): void {
      usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
      usePanelLayoutStore.getState().initializeLayout(PAIRED_KEY, {
        orientation: 'horizontal',
        groups: [
          {
            groupId: CHAT_GROUP,
            kind: 'chat',
            instance: { chatTabId: qMac('chat-1') },
          },
        ],
        containerSize: { width: 1200, height: 800 },
      });
    }

    /**
     * Opens the paired task in this window, in view, as the sidebar does:
     * the chat loads, then the grid mounts and lays out its panels. With
     * `panels: false` the grid hasn't laid them out yet.
     */
    async function openInView(
      host: ReadStateHost,
      options?: { readonly panels?: boolean },
    ): Promise<void> {
      await setOneWindowSwitchForTest(true, host.fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      useNavigationStore.setState({ activePage: 'main', settingsOpen: false });
      // What the window's chat event subscription does with each push.
      stopPushes = pairedComputerChatBackend().chat.onStateChanged((event) => {
        useChatStore.getState().handleChatStateChanged(event);
      });
      stopVisibleSync = initializeVisibleContextSync();
      usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
      useChatStore.getState().openPairedChat(PAIRED_PROJECT, PAIRED_WORKTREE);
      await settle(
        () =>
          shownTab() !== undefined &&
          useChatStore.getState().chatStateSync[PAIRED_KEY]?.revision === 1,
      );
      if (options?.panels !== false)
        act(() => {
          layOutPanels();
        });
    }

    /** The other computer commits `changes` to the shown task. */
    async function pushFromTheOtherComputer(
      host: ReadStateHost,
      changes: ChatStateChangedEvent['changes'],
    ): Promise<void> {
      const baseRevision = host.revision;
      host.revision += 1;
      act(() => {
        host.fake.emitUpdate(MAC, {
          type: 'push',
          channel: 'chat:state-changed',
          args: [
            {
              schemaVersion: 1,
              eventId: `ev-${host.revision}`,
              occurredAt: '2026-11-30T06:00:00Z',
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              baseRevision,
              revision: host.revision,
              changes,
            },
          ],
        });
      });
      await settle(
        () =>
          useChatStore.getState().chatStateSync[PAIRED_KEY]?.revision ===
          host.revision,
      );
    }

    /** The other computer raises the shown chat's marker once more. */
    async function raiseOnTheOtherComputer(
      host: ReadStateHost,
      markerRevision: unknown,
    ): Promise<void> {
      await pushFromTheOtherComputer(host, [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: { unread: true, markerRevision } as { unread: boolean },
        },
      ]);
      await settle(() => shownTab()?.unread === true);
    }

    const acknowledgements = (
      attentionVersion: number,
      transcriptRevision: number,
      chatId = 'chat-1',
    ): Record<string, unknown>[] =>
      ['chat.mark_read', 'chat.dismiss_attention'].map((type) => ({
        type,
        chatId,
        attentionVersion,
        transcriptRevision,
      }));

    async function flush(): Promise<void> {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }

    afterEach(() => {
      stopPushes?.();
      stopPushes = null;
      stopVisibleSync?.();
      stopVisibleSync = null;
      useArchivedContainersStore.getState().closeOverview();
      useSharedContainerReplicasStore.getState().closePastShares();
      usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
      useNavigationStore.setState({ activePage: 'main', settingsOpen: false });
    });

    it('acknowledges a chat it opens with the marker and transcript it saw, once, and a later raise with the new marker', async () => {
      const host = readStateHost();
      await openInView(host);
      // Opening it in view is reading it, here and on the other computer.
      await settle(() => host.received.length === 2);
      expect(host.received).toEqual(acknowledgements(3, 7));
      expect(shownTab()?.unread).toBe(false);
      // Another view of the same marker and transcript sends nothing.
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(host.received).toHaveLength(2);

      // The other computer raises it again: this window shows it unread, and
      // its next view names the new marker.
      await raiseOnTheOtherComputer(host, 4);
      expect(shownTab()?.markerRevision).toBe(4);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
      expect(shownTab()?.unread).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('acknowledges a chat opened before its panels are laid out, once its panel shows it', async () => {
      const host = readStateHost();
      // The chat loads before the grid mounts and lays out its panels.
      await openInView(host, { panels: false });
      await flush();
      expect(host.received).toEqual([]);
      act(() => {
        layOutPanels();
      });
      await settle(() => host.received.length === 2);
      expect(host.received).toEqual(acknowledgements(3, 7));
      await flush();
      expect(host.received).toHaveLength(2);
    });

    it('acknowledges a paired chat the person switches to, as it was before the switch cleared it here', async () => {
      const host = readStateHost({ secondChat: true });
      await openInView(host);
      await settle(() => host.received.length === 2);
      // A click on its panel tab: the panel shows it, then the chat follows.
      usePanelLayoutStore.getState().addTab(PAIRED_KEY, CHAT_GROUP, 'chat', {
        instance: { chatTabId: qMac('chat-2') },
      });
      useChatStore.getState().switchTab(qMac('chat-2'));
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(2, 5, 'chat-2'));
      expect(shownTab()?.id).toBe(qMac('chat-2'));
      expect(shownTab()?.unread).toBe(false);
    });

    it("never acknowledges the main window's chat for a tab switch in a pop-out", async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      // Raised again while the main window shows it: the next view reads it.
      await raiseOnTheOtherComputer(host, 4);
      // A pop-out of another task on that computer switches its own tab.
      useChatStore.getState().switchTab(qMac('chat-9'), {
        projectId: PAIRED_PROJECT,
        worktreeId: qMac('wt-popout'),
      });
      await flush();
      expect(host.received).toHaveLength(2);
      expect(shownTab()?.unread).toBe(true);
    });

    it('sends nothing for a resize after a raise on the chat it already showed', async () => {
      const host = readStateHost({ secondChat: true });
      await openInView(host);
      await settle(() => host.received.length === 2);
      // A click on the second chat's panel tab: the panel shows it, then the
      // chat follows.
      usePanelLayoutStore.getState().addTab(PAIRED_KEY, CHAT_GROUP, 'chat', {
        instance: { chatTabId: qMac('chat-2') },
      });
      useChatStore.getState().switchTab(qMac('chat-2'));
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(2, 5, 'chat-2'));
      // The other computer raises it while it stays on screen here.
      await pushFromTheOtherComputer(host, [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-2',
          patch: { unread: true, markerRevision: 3 },
        },
      ]);
      act(() => {
        usePanelLayoutStore.getState().layoutContainer(PAIRED_KEY, 1000, 700);
      });
      await flush();
      expect(host.received).toHaveLength(4);
    });

    it('leaves a stale acknowledgement the other computer refuses, and the raise it missed comes back for the next view', async () => {
      const host = readStateHost({ answer: 'conflict' });
      await openInView(host);
      await settle(() => host.received.length === 2);
      await flush();
      // Refused as stale: nothing is retried, and no notice shows.
      expect(host.received).toEqual(acknowledgements(3, 7));
      expect(
        useChatStore.getState().chatStateNotices[PAIRED_KEY],
      ).toBeUndefined();

      host.answer = 'applied';
      await raiseOnTheOtherComputer(host, 5);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(5, 7));
    });

    it('sends no read state to a computer that does not serve it, and still clears this window', async () => {
      const host = readStateHost({ state: CONNECTED_FULL });
      await openInView(host);
      await flush();
      expect(shownTab()?.unread).toBe(false);
      expect(host.received).toEqual([]);
      expect(
        host.fake.invokes.filter((call) => call.channel === 'chat:command'),
      ).toEqual([]);
    });

    it('waits while the transcript it shows is behind, and acknowledges on the next view once it caught up', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      // A push that left the chat's rows out, with a raise: what shows here
      // is behind what the other computer committed.
      await pushFromTheOtherComputer(host, [
        { type: 'messages.omitted', chatId: 'chat-1' },
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: { unread: true, markerRevision: 4 },
        },
      ]);
      expect(shownTab()?.transcriptStale).toBe(true);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(host.received).toHaveLength(2);

      // Test setup: the catch-up read lands, as the window's catch-up does.
      act(() => {
        useChatStore.setState((state) => {
          const chats = state.worktreeChats[PAIRED_KEY];
          if (chats === undefined) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [PAIRED_KEY]: {
                ...chats,
                tabs: chats.tabs.map((tab) => {
                  const caughtUp = { ...tab };
                  delete caughtUp.transcriptStale;
                  return caughtUp;
                }),
              },
            },
          };
        });
      });
      await flush();
      expect(host.received).toHaveLength(2);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
    });

    it('sends nothing while the window is hidden, and acknowledges on the next view once it shows', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      await pushFromTheOtherComputer(host, [
        { type: 'messages.omitted', chatId: 'chat-1' },
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: { unread: true, markerRevision: 4 },
        },
      ]);
      // Test setup: the window is minimized.
      const visibility = Object.getOwnPropertyDescriptor(
        document,
        'visibilityState',
      );
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      try {
        // Test setup: the catch-up read lands while it is hidden.
        act(() => {
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[PAIRED_KEY];
            if (chats === undefined) return state;
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [PAIRED_KEY]: {
                  ...chats,
                  tabs: chats.tabs.map((tab) => {
                    const caughtUp = { ...tab };
                    delete caughtUp.transcriptStale;
                    return caughtUp;
                  }),
                },
              },
            };
          });
        });
        useChatStore.getState().acknowledgeSelectedWorktreeAttention();
        await flush();
        expect(host.received).toHaveLength(2);
      } finally {
        if (visibility === undefined)
          Reflect.deleteProperty(document, 'visibilityState');
        else Object.defineProperty(document, 'visibilityState', visibility);
      }
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
    });

    it('sends nothing while a maximized panel hides the chat, and acknowledges it once its panel shows', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      await raiseOnTheOtherComputer(host, 4);
      // An empty panel beside the chat, maximized: the chat stays the task's
      // active chat, but nothing shows it.
      const layouts = usePanelLayoutStore.getState();
      const empty = layouts.splitGroup(PAIRED_KEY, CHAT_GROUP, 'right');
      if (empty === null) throw new Error('the split made no panel');
      act(() => {
        usePanelLayoutStore.getState().maximizeGroup(PAIRED_KEY, empty, true);
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(host.received).toHaveLength(2);

      act(() => {
        usePanelLayoutStore.getState().maximizeGroup(PAIRED_KEY, empty, false);
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
    });

    it('waits while an archive page covers the chat, and acknowledges it on the next view after the page closes', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      await raiseOnTheOtherComputer(host, 4);

      act(() => {
        useArchivedContainersStore.getState().openOverview(PAIRED_PROJECT);
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(shownTab()?.unread).toBe(true);
      expect(host.received).toHaveLength(2);

      act(() => {
        useArchivedContainersStore.getState().closeOverview();
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
      expect(shownTab()?.unread).toBe(false);
    });

    it('keeps a local chat under an archive page unread until it is viewed again', async () => {
      await openInView(readStateHost());
      const pairedChats = useChatStore.getState().worktreeChats[PAIRED_KEY];
      if (pairedChats === undefined)
        throw new Error('the paired task is not open');
      // The same chat state, as a task on this computer.
      const localKey = 'storefront/csv-export';
      act(() => {
        useChatStore.setState((state) => ({
          selectedWorktree: {
            projectId: 'storefront',
            worktreeId: 'csv-export',
          },
          pairedChatSelection: null,
          worktreeChats: {
            ...state.worktreeChats,
            [localKey]: {
              ...pairedChats,
              tabs: pairedChats.tabs.map((tab) => ({
                ...tab,
                id: 'chat-local',
                unread: true,
              })),
              activeTabId: 'chat-local',
            },
          },
        }));
      });
      const localUnread = (): boolean =>
        useChatStore
          .getState()
          .worktreeChats[localKey]?.tabs.find((tab) => tab.id === 'chat-local')
          ?.unread === true;

      act(() => {
        useArchivedContainersStore.getState().openOverview('storefront');
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      expect(localUnread()).toBe(true);
      act(() => {
        useArchivedContainersStore.getState().closeOverview();
      });
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      expect(localUnread()).toBe(false);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('drops an acknowledgement while the account is checked, and sends it on the next view after the account is confirmed', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      await raiseOnTheOtherComputer(host, 4);
      host.received.length = 0;

      setPairedAccountUnconfirmed(true);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(shownTab()?.unread).toBe(false);
      expect(host.received).toEqual([]);

      setPairedAccountUnconfirmed(false);
      await flush();
      expect(host.received).toEqual([]);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 2);
      expect(host.received).toEqual(acknowledgements(4, 7));
    });

    it('owes a dropped acknowledgement to the next view when the chat was covered at confirm', async () => {
      const host = readStateHost();
      await openInView(host);
      await settle(() => host.received.length === 2);
      await raiseOnTheOtherComputer(host, 4);
      host.received.length = 0;

      setPairedAccountUnconfirmed(true);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      act(() => {
        useNavigationStore.setState({ settingsOpen: true });
      });
      setPairedAccountUnconfirmed(false);
      await flush();
      expect(host.received).toEqual([]);

      // Read here already, but still owed there: closing Settings sends it.
      expect(shownTab()?.unread).toBe(false);
      act(() => {
        useNavigationStore.setState({ settingsOpen: false });
      });
      await settle(() => host.received.length === 2);
      expect(host.received).toEqual(acknowledgements(4, 7));
    });

    it('sends nothing for a transcript revision that is not a whole number, and keeps the window up', async () => {
      // Valid JSON whose string conversion throws.
      const host = readStateHost({
        transcriptRevision: { toString: 1, valueOf: 1 },
      });
      await openInView(host);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await flush();
      expect(shownTab()?.unread).toBe(false);
      expect(host.received).toEqual([]);
    });

    it('keeps only a whole, non-negative marker revision from the other computer', async () => {
      const host = readStateHost({ markerRevision: 2.5 });
      await openInView(host);
      // A marker it never saw is named 0, which the other computer refuses
      // for a raised chat: its marker stays rather than clearing early.
      await settle(() => host.received.length === 2);
      expect(shownTab()?.markerRevision).toBeUndefined();
      expect(host.received).toEqual(acknowledgements(0, 7));

      await raiseOnTheOtherComputer(host, 6);
      expect(shownTab()?.markerRevision).toBe(6);
      for (const bad of [-1, '7', Number.MAX_SAFE_INTEGER + 1])
        await raiseOnTheOtherComputer(host, bad);
      expect(shownTab()?.markerRevision).toBe(6);
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
      await settle(() => host.received.length === 4);
      expect(host.received.slice(2)).toEqual(acknowledgements(6, 7));
    });

    describe('from every surface that reads a chat (CAN-8362)', () => {
      const tabOf = (chatId: string): ChatTab | undefined =>
        useChatStore
          .getState()
          .worktreeChats[PAIRED_KEY]?.tabs.find((tab) => tab.id === chatId);

      /** Test setup: the second chat is held as main hydrates a hidden tab. */
      function unloadSecondChat(): void {
        act(() => {
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[PAIRED_KEY];
            if (chats === undefined) return state;
            const tabs = chats.tabs.map((tab) =>
              tab.id === qMac('chat-2') ? evictChatTabTranscript(tab) : tab,
            );
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [PAIRED_KEY]: { ...chats, tabs },
              },
            };
          });
        });
      }

      /**
       * Every way this window reads the shown chat, each after the other
       * computer raised it again while nothing here showed it.
       */
      const surfaces: readonly [string, () => void][] = [
        // Store-level: no paired tab menu read item (CAN-8515) reaches this
        // yet.
        [
          'Mark as read, at the store',
          () =>
            chatReadStateServices(
              PAIRED_PROJECT,
              PAIRED_WORKTREE,
            )?.onSetChatUnread(qMac('chat-1'), false),
        ],
        [
          'the Code page entered',
          () => {
            useNavigationStore.setState({ activePage: 'main' });
            // What App does once the page's panels commit.
            acknowledgeWorktreeChatPageEntry('home', 'main');
          },
        ],
        [
          'the archive page over it closed',
          () => useArchivedContainersStore.getState().closeOverview(),
        ],
      ];

      it.each(surfaces)(
        'acknowledges the chat there, naming the marker and transcript it saw, with %s',
        async (surface, read) => {
          const host = readStateHost();
          await openInView(host);
          await settle(() => host.received.length === 2);
          // Out of view here: on another page, or under an archive page.
          act(() => {
            if (surface.startsWith('the archive'))
              useArchivedContainersStore
                .getState()
                .openOverview(PAIRED_PROJECT);
            else useNavigationStore.setState({ activePage: 'home' });
          });
          await raiseOnTheOtherComputer(host, 4);
          useChatStore.getState().acknowledgeSelectedWorktreeAttention();
          await flush();
          expect(host.received).toHaveLength(2);

          act(read);
          await settle(() => host.received.length === 4);
          expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
          expect(shownTab()?.unread).toBe(false);
          await flush();
          expect(host.received).toHaveLength(4);
          expect(host.headReads).toEqual([]);
        },
      );

      it('waits for a page that opens as the archive page closes, and acknowledges once nothing covers the chat', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        act(() => {
          useArchivedContainersStore.getState().openOverview(PAIRED_PROJECT);
        });
        await raiseOnTheOtherComputer(host, 4);
        // One action closes the archive page and opens Past shares.
        act(() => {
          useArchivedContainersStore.getState().closeOverview();
          useSharedContainerReplicasStore.getState().openPastShares();
        });
        await flush();
        expect(host.received).toHaveLength(2);
        expect(shownTab()?.unread).toBe(true);

        act(() => {
          useSharedContainerReplicasStore.getState().closePastShares();
        });
        await settle(() => host.received.length === 4);
        expect(host.received.slice(2)).toEqual(acknowledgements(4, 7));
      });

      // Store-level, as above: no UI reaches the explicit path yet.
      it.each([
        [
          'Mark as read, at the store',
          (): void =>
            chatReadStateServices(
              PAIRED_PROJECT,
              PAIRED_WORKTREE,
            )?.onSetChatUnread(qMac('chat-2'), false),
        ],
      ])(
        'acknowledges a chat not loaded here up to its transcript head at the mark, with %s',
        async (_surface, read) => {
          const host = readStateHost({ secondChat: true });
          await openInView(host);
          await settle(() => host.received.length === 2);
          unloadSecondChat();
          expect(tabOf(qMac('chat-2'))?.transcriptLoaded).toBe(false);

          act(read);
          // The head it read first: anything written after stays unread there.
          await settle(() => host.received.length === 4);
          expect(host.headReads).toEqual(['chat-2']);
          expect(host.received.slice(2)).toEqual(
            acknowledgements(2, 9, 'chat-2'),
          );
          expect(tabOf(qMac('chat-2'))?.unread).toBe(false);
        },
      );

      it("never reads the transcript head for a view, only for the person's own mark", async () => {
        const host = readStateHost({ secondChat: true });
        await openInView(host);
        await settle(() => host.received.length === 2);
        unloadSecondChat();
        // The shown chat falls behind what the other computer committed.
        await pushFromTheOtherComputer(host, [
          { type: 'messages.omitted', chatId: 'chat-1' },
          {
            type: 'tab.metadata_patched',
            tabId: 'chat-1',
            patch: { unread: true, markerRevision: 4 },
          },
        ]);
        // Every implicit read: a view, a tab selection, and a read that is
        // not the person's own mark, of the stale chat and of one not loaded.
        useChatStore.getState().acknowledgeSelectedWorktreeAttention();
        useChatStore.getState().acknowledgeShownPairedChat();
        useChatStore
          .getState()
          .markTargetRead(PAIRED_PROJECT, PAIRED_WORKTREE, {
            allTabs: true,
          });
        await flush();
        expect(host.headReads).toEqual([]);
        expect(host.received).toHaveLength(2);
      });

      it('has one module that sends a paired acknowledgement', () => {
        const rendererRoot = join(__dirname, '../../../..');
        const senders: string[] = [];
        const walk = (dir: string): void => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
              if (entry.name !== '__tests__') walk(path);
            } else if (
              /\.tsx?$/.test(entry.name) &&
              readFileSync(path, 'utf8').includes('dispatchPairedReadState(')
            )
              senders.push(relative(rendererRoot, path));
          }
        };
        walk(rendererRoot);
        expect(senders.sort()).toEqual([
          'stores/chat/paired-computer/index.ts',
          'stores/chat/slices/attention.ts',
        ]);
      });
    });

    describe("from a paired chat's tab menu (CAN-8515)", () => {
      /** The chat panel's id in the task's laid-out panels. */
      function chatPanelId(chatId: string): string {
        const group = usePanelLayoutStore
          .getState()
          .layouts[
            PAIRED_KEY
          ]?.viewModel.groups.find((candidate) => candidate.groupId === CHAT_GROUP);
        const tab = group?.tabs.find(
          (candidate) =>
            candidate.kind === 'chat' &&
            candidate.instance?.chatTabId === chatId,
        );
        if (tab === undefined) throw new Error('no panel shows the chat');
        return tab.panelId;
      }

      /** The panel grid's tab menu for the chat, with its read items. */
      function TabMenu(): ReturnType<typeof createElement> {
        const services = useChatReadStateServices({
          projectId: PAIRED_PROJECT,
          worktreeId: PAIRED_WORKTREE,
        });
        return createElement(PanelTabContextMenu, {
          layoutKey: PAIRED_KEY,
          target: {
            groupId: CHAT_GROUP,
            panelId: chatPanelId(qMac('chat-1')),
            x: 0,
            y: 0,
          },
          onClose: () => undefined,
          getChatReadState: services?.getChatReadState,
          onSetChatUnread: services?.onSetChatUnread,
        });
      }

      /** Opens the chat's tab menu, clicks `item` if given, and closes it. */
      function inTabMenu(item?: 'mark-read' | 'mark-unread'): {
        readonly markRead: boolean;
        readonly markUnread: boolean;
      } {
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
          act(() => {
            root.render(
              createElement(CanopyClientProvider, {
                client: createDesktopCanopyClient(),
                children: createElement(TabMenu),
              }),
            );
          });
          const find = (id: string): HTMLElement | null =>
            document.querySelector<HTMLElement>(
              `[data-testid="panel-tab-context-${id}"]`,
            );
          const shown = {
            markRead: find('mark-read') !== null,
            markUnread: find('mark-unread') !== null,
          };
          if (item !== undefined) {
            const element = find(item);
            if (element === null) throw new Error(`no ${item} item`);
            act(() => {
              element.click();
            });
          }
          return shown;
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
        }
      }

      it('marks the chat unread and then read on its computer from the tab menu', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        expect(inTabMenu('mark-unread')).toEqual({
          markRead: false,
          markUnread: true,
        });
        await settle(() => host.received.length === 3);
        expect(host.received[2]).toEqual({
          type: 'chat.mark_unread',
          chatId: 'chat-1',
          manual: true,
        });
        expect(shownTab()?.unread).toBe(true);
        // Until its raised marker arrives, a read would name the old one.
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
        // The other computer raises it, as its mark does.
        await raiseOnTheOtherComputer(host, 4);

        expect(inTabMenu('mark-read')).toEqual({
          markRead: true,
          markUnread: false,
        });
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
        expect(shownTab()?.unread).toBe(false);
        expect(
          useChatStore.getState().chatStateNotices[PAIRED_KEY],
        ).toBeUndefined();
      });

      it("keeps the read item hidden through a reply until the mark's own commit arrives", async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        // A reply commits before the mark does.
        host.unreadCommit = host.revision + 2;
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await flush();
        await raiseOnTheOtherComputer(host, 4);
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        await raiseOnTheOtherComputer(host, 5);
        expect(inTabMenu('mark-read')).toEqual({
          markRead: true,
          markUnread: false,
        });
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(5, 7));
      });

      it('offers Mark as read again when the link drops before the raised marker arrives', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
        // The mark committed at revision 2, and its push is lost in the drop.
        host.revision = 2;
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
          host.fake.emitUpdate(MAC, { type: 'reconnected' });
        });
        await flush();
        expect(inTabMenu()).toEqual({ markRead: true, markUnread: false });
      });

      it('keeps the read item hidden across a reconnect while the mark is out', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let answer: (result: ChatCommandResult) => void = () => undefined;
        host.unreadAnswer = new Promise((resolve) => {
          answer = resolve;
        });
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
          host.fake.emitUpdate(MAC, { type: 'reconnected' });
        });
        await flush();
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        answer({ commandId: 'mark', revision: 2, outcome: 'applied' });
        await raiseOnTheOtherComputer(host, 4);
        // Once the mark's answer lands, its commit is already installed.
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it("says a Mark as unread its computer didn't answer in time couldn't be confirmed, and offers the read item once the chat is read again", async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        // That computer applied it; its answer never came.
        host.revision = 2;
        options.markerRevision = 4;
        let answerRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerRead = resolve;
        });
        host.unreadAnswer = Promise.reject(pairedCallTimedOut());
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // It may have applied there, so nothing says it failed.
        await settle(
          () =>
            useChatStore.getState().chatStateNotices[PAIRED_KEY]?.kind ===
            'unconfirmed',
        );
        await flush();
        // Until the read is in, a read would name the old marker.
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        answerRead();
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('keeps the read item hidden past a read that was already out when the Mark as unread timed out (CAN-8537)', async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        let timeOut: (error: Error) => void = () => undefined;
        host.unreadAnswer = new Promise((_resolve, reject) => {
          timeOut = reject;
        });
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // A read goes out before that computer applies the mark, and is held.
        let answerEarlierRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerEarlierRead = resolve;
        });
        const reads = host.stateReads;
        act(() => {
          refreshChatScopeRevisioned(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await settle(() => host.stateReads === reads + 1);
        // That computer applies it, and its answer never comes.
        host.revision = 2;
        options.markerRevision = 4;
        timeOut(pairedCallTimedOut());
        await settle(
          () =>
            useChatStore.getState().chatStateNotices[PAIRED_KEY]?.kind ===
            'unconfirmed',
        );
        // The earlier read lands with the marker from before the mark.
        answerEarlierRead();
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('keeps the read item hidden when the read after an unanswered Mark as unread fails, until the next one is in (CAN-8537)', async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        host.revision = 2;
        options.markerRevision = 4;
        host.nextRead = Promise.reject(new Error('The read failed.'));
        host.unreadAnswer = Promise.reject(pairedCallTimedOut());
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await settle(
          () =>
            useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase ===
            'refresh_error',
        );
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
          host.fake.emitUpdate(MAC, { type: 'reconnected' });
        });
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('keeps the read item hidden while a session the mark lost is offline, until it resumes and reads the raised marker (CAN-8537)', async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        host.unreadAnswer = Promise.reject(new Error('The session closed.'));
        // The session is down, so the read after it fails too (CAN-8662).
        host.nextRead = Promise.reject(new Error('The session closed.'));
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await flush();
        host.revision = 2;
        options.markerRevision = 4;
        // Past the presence grace, the suspended session is offline; it
        // can still resume.
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'offline',
            message: null,
          });
        });
        await flush();
        act(() => {
          host.fake.emitState(MAC, SERVES_READ_STATE);
        });
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('keeps the read item hidden when the connection fails under the mark, until the reconnect reads its raised marker (CAN-8537)', async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        // That computer commits the mark, and the session closes before
        // its answer or push arrives.
        host.unreadAnswer = Promise.reject(new Error('The session closed.'));
        // The session is down, so the read after it fails too (CAN-8662).
        host.nextRead = Promise.reject(new Error('The session closed.'));
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // The chat is read again, and that read fails: neither releases the
        // hold nor says anything (CAN-8662).
        await settle(
          () =>
            useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase ===
            'refresh_error',
        );
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
        expect(
          useChatStore.getState().chatStateNotices[PAIRED_KEY],
        ).toBeUndefined();

        host.revision = 2;
        options.markerRevision = 4;
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
        });
        await flush();
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
        act(() => {
          host.fake.emitState(MAC, SERVES_READ_STATE);
          host.fake.emitUpdate(MAC, { type: 'reconnected' });
        });
        await settle(() => inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('releases a mark its connection lost once the link drops (CAN-8537)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        host.unreadAnswer = Promise.reject(new Error('The session closed.'));
        // The session is down, so the read after it fails too (CAN-8662).
        host.nextRead = Promise.reject(new Error('The session closed.'));
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await flush();
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        // The session ends: nothing is held for that computer while it's
        // gone, whether or not it comes back.
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'ended',
            message: null,
          });
        });
        expect(pendingPairedUnread.size).toBe(0);

        // A new session starts later.
        reopenPairedSession(PAIRED_PROJECT);
        host.fake.emitState(MAC, SERVES_READ_STATE);
        await act(async () => {
          await pairedComputerChatBackend().chat.getState({
            projectId: PAIRED_PROJECT,
            worktreeId: PAIRED_WORKTREE,
          });
        });
        await settle(() => inTabMenu().markRead);
      });

      /** What the window's catch-up does when its read lands: the chat is current again. */
      function catchUpLands(): void {
        act(() => {
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[PAIRED_KEY];
            if (chats === undefined) return state;
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [PAIRED_KEY]: {
                  ...chats,
                  tabs: chats.tabs.map((tab) => {
                    const caughtUp = { ...tab };
                    delete caughtUp.transcriptStale;
                    return caughtUp;
                  }),
                },
              },
            };
          });
        });
      }

      const phase = (): string | undefined =>
        useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase;

      it('reads a loaded chat again when a body-less snapshot lands past rows a catch-up refreshed during the read (CAN-8693)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        expect(shownTab()?.transcriptLoaded).not.toBe(false);
        // The reconnect's read is held, and that computer commits meanwhile:
        // its snapshot carries no rows, at a newer revision.
        let answerRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerRead = resolve;
        });
        host.bodyless = true;
        host.transcriptRevision = 9;
        // The session drops and comes back: one recovery read.
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
        });
        await settle(() => phase() === 'refreshing');
        // Test setup: a catch-up already in flight lands during the read.
        catchUpLands();
        answerRead();
        await settle(() => phase() === 'live');
        // Its rows are behind the snapshot: they're read again, page by page.
        expect(shownTab()?.transcriptStale).toBe(true);
      });

      it('reads a loaded chat again when Try again lands a body-less snapshot past rows caught up after a failed read (CAN-8693)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        host.nextRead = Promise.reject(new Error('The read failed.'));
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
        });
        await settle(() => phase() === 'refresh_error');
        // Test setup: catch-up runs while the read failed, and that computer
        // commits meanwhile.
        catchUpLands();
        host.bodyless = true;
        host.transcriptRevision = 9;
        act(() => {
          useChatStore
            .getState()
            .retryChatStateRefresh(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await settle(() => phase() === 'live');
        expect(shownTab()?.transcriptStale).toBe(true);
      });

      it('leaves a loaded chat current when a body-less snapshot lands at the revision its rows already have (CAN-8693)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        expect(shownTab()?.transcriptStale).not.toBe(true);
        host.bodyless = true;
        const reads = host.stateReads;
        act(() => {
          refreshChatScopeRevisioned(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await settle(() => host.stateReads > reads && phase() === 'live');
        // Nothing to catch up: no read starts for it.
        expect(shownTab()?.transcriptStale).not.toBe(true);
      });

      /** The scope's phase each time the shown chat first goes stale. */
      function watchStaleTransitions(): {
        readonly phases: (string | undefined)[];
        readonly stop: () => void;
      } {
        const phases: (string | undefined)[] = [];
        let wasStale = shownTab()?.transcriptStale === true;
        const stop = useChatStore.subscribe((state) => {
          const chats = state.worktreeChats[PAIRED_KEY];
          const tab = chats?.tabs.find((t) => t.id === chats.activeTabId);
          const stale = tab?.transcriptStale === true;
          if (stale && !wasStale)
            phases.push(state.chatStateSync[PAIRED_KEY]?.phase);
          wasStale = stale;
        });
        return { phases, stop };
      }

      it('marks loaded chats stale on a reconnect only once its read is under way, so catch-up waits for it (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let answerRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerRead = resolve;
        });
        const watch = watchStaleTransitions();
        act(() => {
          host.fake.emitState(MAC, { status: 'connecting' });
          host.fake.emitState(MAC, SERVES_READ_STATE);
        });
        await settle(() => watch.phases.length > 0);
        answerRead();
        await settle(() => phase() === 'live');
        watch.stop();
        expect(watch.phases).toEqual(['refreshing']);
      });

      it('marks the loaded chat stale when it reads a paired chat again after a timeout, once that read is under way (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let answerRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerRead = resolve;
        });
        const watch = watchStaleTransitions();
        host.unreadAnswer = Promise.reject(pairedCallTimedOut());
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await settle(() => phase() === 'refreshing');
        answerRead();
        await settle(() => phase() === 'live');
        watch.stop();
        // Its rows may lack a commit the re-read's snapshot covers.
        expect(watch.phases).toEqual(['refreshing']);
      });

      it('reads nothing after a paired timeout when that computer ended the session during the account check (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let timeOut: (error: Error) => void = () => undefined;
        host.unreadAnswer = new Promise((_resolve, reject) => {
          timeOut = reject;
        });
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // The re-read waits for the account check, and that computer ends
        // the session meanwhile.
        setPairedAccountUnconfirmed(true);
        timeOut(pairedCallTimedOut());
        await flush();
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'ended',
            message: null,
          });
        });
        await flush();
        const reads = host.stateReads;
        const holds = host.fake.held.length;
        act(() => {
          setPairedAccountUnconfirmed(false);
        });
        await flush();
        await flush();
        // Its choice to end the session stands: nothing is read again, no
        // hold is taken, and the chat isn't left refreshing or failed.
        expect(phase()).toBe('live');
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
      });

      /**
       * A paired timeout re-read under way, then that computer ends the
       * session and the read fails with it. Returns the holds and reads
       * taken before the end.
       */
      async function endSessionUnderReread(
        host: ReadStateHost,
      ): Promise<{ readonly holds: number; readonly reads: number }> {
        let failRead: (error: Error) => void = () => undefined;
        host.nextRead = new Promise((_resolve, reject) => {
          failRead = reject;
        });
        host.unreadAnswer = Promise.reject(pairedCallTimedOut());
        inTabMenu('mark-unread');
        await settle(
          () =>
            phase() === 'refreshing' && shownTab()?.transcriptStale === true,
        );
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'ended',
            message: null,
          });
        });
        const before = { holds: host.fake.held.length, reads: host.stateReads };
        failRead(new Error('The session ended.'));
        await settle(() => phase() !== 'refreshing');
        return before;
      }

      it('catches up nothing on its own once that computer ended the session under a paired re-read (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const chat = {
          projectId: PAIRED_PROJECT,
          worktreeId: PAIRED_WORKTREE,
          chatId: qMac('chat-1'),
        };
        const stopCatchUp = startStaleChatCatchUp({
          current: () => ({
            focused: [chat],
            warm: [],
            focusedRuns: [],
            observabilityEntries: false,
          }),
          subscribe: () => (): void => undefined,
          flush: () => Promise.resolve(),
        });
        try {
          const { holds, reads } = await endSessionUnderReread(host);
          await flush();
          await flush();
          // Its choice to end the session stands: the stale chat waits for
          // the person, with no hold and no read.
          expect(shownTab()?.transcriptStale).toBe(true);
          expect(host.fake.held.length).toBe(holds);
          expect(host.stateReads).toBe(reads);
          expect(host.headReads).toEqual([]);
        } finally {
          stopCatchUp();
        }
      });

      it('reads nothing when that computer ends the session while a catch-up waits for its interest to flush (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const chat = {
          projectId: PAIRED_PROJECT,
          worktreeId: PAIRED_WORKTREE,
          chatId: qMac('chat-1'),
        };
        let interestFlushed: () => void = () => undefined;
        const interestFlush = new Promise<void>((resolve) => {
          interestFlushed = resolve;
        });
        // Test setup: the shown chat falls behind on a live session.
        act(() => {
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[PAIRED_KEY];
            if (chats === undefined) return state;
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [PAIRED_KEY]: {
                  ...chats,
                  tabs: chats.tabs.map((tab) =>
                    tab.id === chat.chatId
                      ? { ...tab, transcriptStale: true }
                      : tab,
                  ),
                },
              },
            };
          });
        });
        const stopCatchUp = startStaleChatCatchUp({
          current: () => ({
            focused: [chat],
            warm: [],
            focusedRuns: [],
            observabilityEntries: false,
          }),
          subscribe: () => (): void => undefined,
          flush: () => interestFlush,
        });
        try {
          await settle(() => isStaleChatCatchUpRunning(chat));
          // That computer ends the session while the catch-up waits.
          act(() => {
            host.fake.emitState(MAC, {
              status: 'unavailable',
              reason: 'ended',
              message: null,
            });
          });
          const holds = host.fake.held.length;
          const reads = host.stateReads;
          interestFlushed();
          await flush();
          await flush();
          expect(host.fake.held.length).toBe(holds);
          expect(host.stateReads).toBe(reads);
          expect(host.headReads).toEqual([]);
        } finally {
          stopCatchUp();
        }
      });

      it('reads no page when that computer ends the session while a catch-up loads model defaults (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const chat = {
          projectId: PAIRED_PROJECT,
          worktreeId: PAIRED_WORKTREE,
          chatId: qMac('chat-1'),
        };
        // A re-read after a timeout fails on a live session: the chat is
        // stale, and catch-up must hydrate its scope before any page.
        host.nextRead = Promise.reject(new Error('The read failed.'));
        host.unreadAnswer = Promise.reject(pairedCallTimedOut());
        inTabMenu('mark-unread');
        await settle(
          () =>
            phase() === 'refresh_error' && shownTab()?.transcriptStale === true,
        );
        // Test setup: hydration's model defaults load slowly.
        const loadDefaults = useChatStore.getState().ensureModelDefaultsLoaded;
        let finishDefaults: (() => void) | undefined;
        useChatStore.setState({
          ensureModelDefaultsLoaded: () =>
            new Promise((resolve) => {
              finishDefaults = (): void => {
                void loadDefaults().then(resolve);
              };
            }),
        });
        const stopCatchUp = startStaleChatCatchUp({
          current: () => ({
            focused: [chat],
            warm: [],
            focusedRuns: [],
            observabilityEntries: false,
          }),
          subscribe: () => (): void => undefined,
          flush: () => Promise.resolve(),
        });
        try {
          await settle(() => finishDefaults !== undefined);
          // That computer ends the session while the defaults load.
          act(() => {
            host.fake.emitState(MAC, {
              status: 'unavailable',
              reason: 'ended',
              message: null,
            });
          });
          const holds = host.fake.held.length;
          const reads = host.stateReads;
          finishDefaults?.();
          await flush();
          await flush();
          expect(host.fake.held.length).toBe(holds);
          expect(host.stateReads).toBe(reads);
          expect(host.headReads).toEqual([]);
        } finally {
          stopCatchUp();
          useChatStore.setState({ ensureModelDefaultsLoaded: loadDefaults });
        }
      });

      it('reads nothing ahead for a stale unread chat once that computer ended the session (CAN-8698)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const { holds, reads } = await endSessionUnderReread(host);
        expect(shownTab()?.unread).toBe(true);
        let idle: (() => void) | undefined;
        const stopPrefetch = startChatPrefetch({
          getState: () => useChatStore.getState(),
          subscribe: (callback) => useChatStore.subscribe(() => callback()),
          focused: () => [],
          isCatchingUp: isStaleChatCatchUpRunning,
          hydrate: (projectId, worktreeId) =>
            useChatStore
              .getState()
              .hydrateChatScopeRevisioned(projectId, worktreeId),
          warmUp: () => Promise.resolve(),
          catchUp: catchUpStaleChat,
          flush: () => Promise.resolve(),
          scheduleIdle: (callback) => {
            idle = callback;
            return (): void => {
              idle = undefined;
            };
          },
          readAheadCloudTask: () => null,
        });
        try {
          // The window idles: prefetch reads its newest stale unread chat.
          act(() => {
            useChatStore.setState((state) => ({ ...state }));
          });
          expect(idle).toBeDefined();
          act(() => idle?.());
          await flush();
          await flush();
          expect(host.fake.held.length).toBe(holds);
          expect(host.stateReads).toBe(reads);
          expect(host.headReads).toEqual([]);
        } finally {
          stopPrefetch();
        }
      });

      /** That computer ends the session; this window's hold on it goes. */
      function hostEndsSession(host: ReadStateHost): void {
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'ended',
            message: null,
          });
        });
      }

      /** The person clicks Reconnect on the chat's ended notice. */
      function clickReconnect(): void {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        try {
          act(() => {
            root.render(
              createElement(ChatStateNotices, {
                projectId: PAIRED_PROJECT,
                worktreeId: PAIRED_WORKTREE,
              }),
            );
          });
          const button = container.querySelector<HTMLButtonElement>(
            '[data-testid="paired-computer-reconnect"]',
          );
          if (button === null) throw new Error('no Reconnect on the notice');
          act(() => {
            button.click();
          });
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
        }
      }

      it('reads nothing from a session its computer ended, even when the task is selected again, until the person clicks Reconnect (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        const holds = host.fake.held.length;
        const reads = host.stateReads;
        // Background reads: a state read and a transcript page.
        await expect(
          pairedComputerChatBackend().chat.getState({
            projectId: PAIRED_PROJECT,
            worktreeId: PAIRED_WORKTREE,
          }),
        ).rejects.toThrow();
        await expect(
          pairedComputerChatBackend().chat.getTranscriptPage({
            projectId: PAIRED_PROJECT,
            worktreeId: PAIRED_WORKTREE,
            chatId: qMac('chat-1'),
          }),
        ).rejects.toThrow();
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
        expect(host.headReads).toEqual([]);
        // Selecting the task again, by the person or the assistant, is not
        // a reopen.
        host.fake.emitState(MAC, SERVES_READ_STATE);
        act(() => {
          useChatStore
            .getState()
            .openPairedChat(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await act(async () => {
          await dispatchAppAction({
            requestId: 'select-ended-paired-task',
            source: 'assistant',
            action: {
              type: 'worktree.select',
              projectId: PAIRED_PROJECT,
              worktreeId: PAIRED_WORKTREE,
            },
          });
        });
        await flush();
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
        // The person clicks Reconnect: a new session reads it.
        clickReconnect();
        await settle(
          () => host.fake.held.length > holds && host.stateReads > reads,
        );
      });

      it('hands a send refused by an ended session back to the composer, and sends it once the person clicks Reconnect (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        const holds = host.fake.held.length;
        const target = {
          projectId: PAIRED_PROJECT,
          worktreeId: PAIRED_WORKTREE,
          chatId: qMac('chat-1'),
        };
        const send = (handedBack: () => boolean): Promise<void> =>
          useChatStore
            .getState()
            .sendMessage('typed as it ended', undefined, target, undefined, {
              pairedFence: fenceFor(PAIRED_PROJECT),
              onPreDispatchRejected: handedBack,
              onDispatchRejected: () => undefined,
            });
        const handedBack = jest.fn(() => true);
        await act(async () => {
          await send(handedBack);
        });
        // Nothing went, no session started, and its text is back in the
        // composer, not left in the chat.
        expect(handedBack).toHaveBeenCalled();
        expect(host.received.map((command) => command.type)).not.toContain(
          'chat.send_message',
        );
        expect(host.fake.held.length).toBe(holds);
        expect(
          shownTab()?.messages.some(
            (message) =>
              message.role === 'user' &&
              JSON.stringify(message).includes('typed as it ended'),
          ),
        ).toBe(false);
        // The person clicks Reconnect, and sends it.
        host.fake.emitState(MAC, SERVES_READ_STATE);
        clickReconnect();
        await settle(() => host.fake.held.length > holds && phase() === 'live');
        await act(async () => {
          await send(() => true);
        });
        expect(host.received.map((command) => command.type)).toContain(
          'chat.send_message',
        );
      });

      it('keeps a send refused by an ended session in the chat when the composer, edited meanwhile, cannot take it back (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        await act(async () => {
          await useChatStore.getState().sendMessage(
            'typed before the edit',
            undefined,
            {
              projectId: PAIRED_PROJECT,
              worktreeId: PAIRED_WORKTREE,
              chatId: qMac('chat-1'),
            },
            undefined,
            {
              pairedFence: fenceFor(PAIRED_PROJECT),
              onPreDispatchRejected: () => false,
              onDispatchRejected: () => undefined,
            },
          );
        });
        // Nothing went, and its text stays below as a failed send.
        expect(host.received.map((command) => command.type)).not.toContain(
          'chat.send_message',
        );
        expect(
          shownTab()?.messages.some(
            (message) =>
              message.role === 'user' &&
              JSON.stringify(message).includes('typed before the edit'),
          ),
        ).toBe(true);
        expect(shownTab()?.status).toBe('error');
      });

      it('reads nothing when the assistant retries a failed refresh, or a reconnect falls back to one, on a session its computer ended (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        // Its refresh is refused, so the scope shows a failed refresh.
        act(() => {
          refreshChatScopeRevisioned(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await settle(() => phase() === 'refresh_error');
        const holds = host.fake.held.length;
        const reads = host.stateReads;
        let retried: { readonly ok: boolean } | undefined;
        await act(async () => {
          retried = await dispatchAppAction({
            requestId: 'retry-ended-paired-refresh',
            source: 'assistant',
            action: {
              type: 'worktree-chat.retry_state_refresh',
              projectId: PAIRED_PROJECT,
              worktreeId: PAIRED_WORKTREE,
            },
          });
        });
        expect(retried?.ok).toBe(true);
        // A reconnect's recovery for a scope it no longer tracks falls back
        // to the same retry.
        act(() => {
          useChatStore
            .getState()
            .recoverChatScopeAfterReconnect(
              PAIRED_PROJECT,
              qMac('wt-untracked'),
            );
        });
        await flush();
        await flush();
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
        expect(host.headReads).toEqual([]);
      });

      it('keeps an ended paired computer closed when the person leaves a chat whose Reconnect was refused and comes back: no read, and its ended notice still offers Reconnect (CAN-8757)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        const holds = host.fake.held.length;
        const reads = host.stateReads;
        // The person clicks Reconnect, and that hold is refused.
        const hold = jest
          .spyOn(host.fake.api, 'hold')
          .mockRejectedValueOnce(new Error('Remote Control is off.'));
        try {
          clickReconnect();
          await flush();
        } finally {
          hold.mockRestore();
        }
        // The person leaves for a task on this computer, then comes back.
        act(() => {
          useChatStore.setState({
            selectedWorktree: {
              projectId: 'storefront',
              worktreeId: 'csv-export',
            },
            pairedChatSelection: null,
          });
        });
        host.fake.emitState(MAC, SERVES_READ_STATE);
        act(() => {
          useChatStore
            .getState()
            .openPairedChat(PAIRED_PROJECT, PAIRED_WORKTREE);
        });
        await flush();
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
        // The ended notice still offers Reconnect, and the click reads it.
        clickReconnect();
        await settle(
          () => host.fake.held.length > holds && host.stateReads > reads,
        );
      });

      it('reads a paired chat whose first load failed once the person clicks Reconnect after its computer ended the session (CAN-8711)', async () => {
        const host = readStateHost();
        host.nextRead = Promise.reject(new Error('The first read failed.'));
        await setOneWindowSwitchForTest(true, host.fake.api);
        guardLocalBridge(hostBridge);
        await resetAccountBaseline();
        useNavigationStore.setState({
          activePage: 'main',
          settingsOpen: false,
        });
        stopPushes = pairedComputerChatBackend().chat.onStateChanged(
          (event) => {
            useChatStore.getState().handleChatStateChanged(event);
          },
        );
        stopVisibleSync = initializeVisibleContextSync();
        usePanelLayoutStore.getState().disposeLayout(PAIRED_KEY);
        useChatStore.getState().openPairedChat(PAIRED_PROJECT, PAIRED_WORKTREE);
        await settle(() => phase() === 'refresh_error');
        hostEndsSession(host);
        const holds = host.fake.held.length;
        host.fake.emitState(MAC, SERVES_READ_STATE);
        clickReconnect();
        await settle(
          () =>
            phase() === 'live' &&
            shownTab() !== undefined &&
            host.fake.held.length > holds,
        );
      });

      it('lets the person click Reconnect again after its first hold was refused (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        hostEndsSession(host);
        host.fake.emitState(MAC, SERVES_READ_STATE);
        const hold = jest
          .spyOn(host.fake.api, 'hold')
          .mockRejectedValueOnce(new Error('Remote Control is off.'));
        try {
          clickReconnect();
          await flush();
          await flush();
          const reads = host.stateReads;
          // The condition clears, and the person clicks Reconnect again.
          clickReconnect();
          await settle(() => host.stateReads > reads && phase() === 'live');
        } finally {
          hold.mockRestore();
        }
      });

      it('shows no endless loading for an unloaded stale chat once its computer ended the session (CAN-8711)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        // Test setup: the shown chat is stale with no rows loaded.
        act(() => {
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[PAIRED_KEY];
            if (chats === undefined) return state;
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [PAIRED_KEY]: {
                  ...chats,
                  tabs: chats.tabs.map((tab) =>
                    tab.id === qMac('chat-1')
                      ? { ...tab, messages: [], transcriptStale: true }
                      : tab,
                  ),
                },
              },
            };
          });
        });
        hostEndsSession(host);
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        try {
          act(() => {
            root.render(
              createElement(StaleTranscriptCatchUpControls, {
                target: {
                  projectId: PAIRED_PROJECT,
                  worktreeId: PAIRED_WORKTREE,
                  chatId: qMac('chat-1'),
                },
                children: null,
              }),
            );
          });
          await flush();
          // Nothing reads it, so nothing says it's loading; the chat's ended
          // notice is what shows.
          expect(container.textContent).not.toContain('Loading earlier steps');
        } finally {
          act(() => {
            root.unmount();
          });
          container.remove();
        }
      });

      it('reads the chat again when its computer answers Mark as unread with an error on a live session, and offers the read items again (CAN-8662)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const reads = host.stateReads;
        // That computer fails before writing the mark; the session stays up.
        host.unread = false;
        host.unreadAnswer = Promise.reject(
          new Error("That computer couldn't read its command receipts."),
        );
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // Read back as that computer holds it: not unread, so Mark as unread
        // is offered again.
        await settle(() => host.stateReads > reads && inTabMenu().markUnread);
        expect(shownTab()?.unread).not.toBe(true);
        // Nothing says it failed or couldn't be confirmed.
        expect(
          useChatStore.getState().chatStateNotices[PAIRED_KEY],
        ).toBeUndefined();
      });

      it('marks the loaded chat stale before reading it again after a failed Mark as unread, so its rows are caught up rather than skipped (CAN-8662)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let answerRead: () => void = () => undefined;
        host.nextRead = new Promise((resolve) => {
          answerRead = resolve;
        });
        host.bodyless = true;
        // The scope's phase when the chat first goes stale: catch-up waits
        // only while it's refreshing.
        const phaseWhenStale: (string | undefined)[] = [];
        const stopWatching = useChatStore.subscribe((state) => {
          const chats = state.worktreeChats[PAIRED_KEY];
          const tab = chats?.tabs.find((t) => t.id === chats.activeTabId);
          if (tab?.transcriptStale === true && phaseWhenStale.length === 0)
            phaseWhenStale.push(state.chatStateSync[PAIRED_KEY]?.phase);
        });
        host.unreadAnswer = Promise.reject(
          new Error("That computer couldn't read its command receipts."),
        );
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await settle(
          () =>
            useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase ===
            'refreshing',
        );
        // The snapshot carries no rows for it: a commit buffered during the
        // read would be skipped, so the chat is read again page by page,
        // and only once the read is in.
        expect(shownTab()?.transcriptStale).toBe(true);
        stopWatching();
        expect(phaseWhenStale).toEqual(['refreshing']);
        answerRead();
        await settle(
          () =>
            useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase === 'live',
        );
        // Still stale once the body-less snapshot is in, so the window's
        // catch-up reloads its rows.
        expect(shownTab()?.transcriptStale).toBe(true);
      });

      it('keeps a failed Mark as unread hidden when the account check outlasts its wait, and reads the chat again once the same account is confirmed (CAN-8662)', async () => {
        const options = { markerRevision: 3 as unknown };
        const host = readStateHost(options);
        await openInView(host);
        await settle(() => host.received.length === 2);
        let fail: (error: Error) => void = () => undefined;
        host.unreadAnswer = new Promise((_resolve, reject) => {
          fail = reject;
        });
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // The account check starts and doesn't settle in time.
        setPairedAccountUnconfirmed(true);
        jest.useFakeTimers();
        try {
          fail(new Error("That computer couldn't read its command receipts."));
          await act(async () => {
            await jest.advanceTimersByTimeAsync(10_001);
          });
        } finally {
          jest.useRealTimers();
        }
        await flush();
        // Nothing was read, so a read would name the old marker.
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });

        // The same account is confirmed late, on a healthy session: the chat
        // is read again then, with no reconnect.
        host.revision = 2;
        options.markerRevision = 4;
        const reads = host.stateReads;
        act(() => {
          setPairedAccountUnconfirmed(false);
        });
        await settle(() => host.stateReads > reads && inTabMenu().markRead);
        inTabMenu('mark-read');
        await settle(() => host.received.length === 5);
        expect(host.received.slice(3)).toEqual(acknowledgements(4, 7));
      });

      it('reads nothing after a failed Mark as unread when its session ended during the account check (CAN-8662)', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        let fail: (error: Error) => void = () => undefined;
        host.unreadAnswer = new Promise((_resolve, reject) => {
          fail = reject;
        });
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        // The re-read waits for the account check, and that computer ends
        // the session meanwhile.
        setPairedAccountUnconfirmed(true);
        fail(new Error("That computer couldn't read its command receipts."));
        await flush();
        act(() => {
          host.fake.emitState(MAC, {
            status: 'unavailable',
            reason: 'ended',
            message: null,
          });
        });
        await flush();
        const reads = host.stateReads;
        const holds = host.fake.held.length;
        act(() => {
          setPairedAccountUnconfirmed(false);
        });
        await flush();
        await flush();
        // Its choice to end the session stands: nothing is read again, no
        // hold is taken, and the chat isn't left refreshing or failed.
        expect(useChatStore.getState().chatStateSync[PAIRED_KEY]?.phase).toBe(
          'live',
        );
        expect(host.fake.held.length).toBe(holds);
        expect(host.stateReads).toBe(reads);
      });

      it('drops a Mark as unread refusal that lands after the computer was unpaired', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const reads = host.stateReads;
        host.answer = 'rejected';
        // Unpaired while the mark is out.
        host.onCommand = (): void => advancePairedDeviceReadFence(MAC);
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await flush();
        expect(
          useChatStore.getState().chatStateNotices[PAIRED_KEY],
        ).toBeUndefined();
        expect(host.stateReads).toBe(reads);
      });

      it('offers no read item for a computer that does not serve read state', async () => {
        await openInView(readStateHost({ state: CONNECTED_FULL }));
        expect(inTabMenu()).toEqual({ markRead: false, markUnread: false });
      });

      it('says a refused Mark as unread failed, and reads the chat back as its computer holds it', async () => {
        const host = readStateHost();
        await openInView(host);
        await settle(() => host.received.length === 2);
        const reads = host.stateReads;
        host.answer = 'rejected';
        host.unread = false;
        inTabMenu('mark-unread');
        await settle(() => host.received.length === 3);
        await settle(
          () =>
            useChatStore.getState().chatStateNotices[PAIRED_KEY] !== undefined,
        );
        expect(useChatStore.getState().chatStateNotices[PAIRED_KEY]).toEqual(
          expect.objectContaining({
            kind: 'command_failed',
            title: CHAT_READ_STATE_FAILED_TITLE,
          }),
        );
        // Read back as the other computer holds it: not unread.
        await settle(
          () => host.stateReads > reads && shownTab()?.unread !== true,
        );
      });
    });
  });

  describe('answering tool approvals on the other computer (CAN-8566)', () => {
    const CONNECTED_WITH_ANSWERS: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'answerApprovals'],
    };
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;

    interface AnswersHost {
      readonly fake: FakePairedComputersApi;
      /** The approval answers that reached that computer. */
      readonly answers: () => unknown[];
      /** The approvals that computer still lists as pending. */
      pending: ApprovalRequestEvent[];
      readonly state: PairedComputerState;
    }

    function answersHost(options?: {
      readonly state?: PairedComputerState;
      readonly respond?: (request: unknown) => unknown;
    }): AnswersHost {
      const host: AnswersHost = {
        fake: makeFakePairedComputersApi({
          initialState: options?.state ?? CONNECTED_WITH_ANSWERS,
          onInvoke: (_deviceId, channel, args) => {
            if (channel === 'chat:get-state') return makeWireSnapshot();
            if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
            if (channel === 'approval:pending-requests') return host.pending;
            if (channel === 'approval:resolved-default') return 'ask';
            if (channel === 'approval:respond')
              return options?.respond?.(args[0]) ?? true;
            return undefined;
          },
        }),
        answers: () =>
          host.fake.invokes
            .filter((call) =>
              ['approval:respond', 'approval:dismiss'].includes(call.channel),
            )
            .map((call) => call.args[0]),
        pending: [],
        state: options?.state ?? CONNECTED_WITH_ANSWERS,
      };
      return host;
    }

    // That computer asks for an approval on the chat this window opens.
    async function openWithApproval(
      host: AnswersHost,
      overrides?: Partial<ApprovalRequestEvent>,
    ): Promise<{ readonly requestId: string }> {
      host.pending = [
        makeWireApproval('req-1', { policyRevision: 3, ...overrides }),
      ];
      await setOneWindowSwitchForTest(true, host.fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, host.state);
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          useChatStore.getState().pendingApprovals[qMac('req-1')] !== undefined,
      );
      return { requestId: qMac('req-1') };
    }

    // That computer asks again, at a newer revision.
    async function askAgain(
      host: AnswersHost,
      policyRevision: number,
    ): Promise<void> {
      host.pending = [makeWireApproval('req-1', { policyRevision })];
      act(() => {
        useChatStore.getState().handleApprovalRequest(
          makeWireApproval(qMac('req-1'), {
            projectId: qMac('proj-1'),
            worktreeId: qMac('wt-1'),
            chatId: qMac('chat-1'),
            policyRevision,
          }),
        );
      });
      await settle(
        () =>
          useChatStore.getState().pendingApprovals[qMac('req-1')] !== undefined,
      );
    }

    function renderDock(): {
      readonly container: HTMLDivElement;
      readonly unmount: () => void;
    } {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: createElement(ToolApprovalDock, {
              projectId: qMac('proj-1'),
              worktreeId: qMac('wt-1'),
              chatId: qMac('chat-1'),
            }),
          }),
        );
      });
      return {
        container,
        unmount: () => {
          act(() => {
            root.unmount();
          });
          container.remove();
        },
      };
    }

    async function press(element: Element | null | undefined): Promise<void> {
      if (!(element instanceof HTMLElement))
        throw new Error('nothing to press');
      await act(async () => {
        element.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }

    it('answers tool approvals only where that computer announces answerApprovals, keeping questions and secret entry read-only there and open for local and cloud chats', () => {
      const localCaps = createDesktopCanopyClient().capabilities;
      const capsFor = (
        announced: readonly string[],
      ): ReturnType<typeof pairedComputerScopeCapabilities> =>
        pairedComputerScopeCapabilities(
          localCaps,
          announcedPairedComputerScopeOptions((capability) =>
            announced.includes(capability),
          ),
        );
      const older = capsFor(CONNECTED_FULL.capabilities);
      const answering = capsFor(CONNECTED_WITH_ANSWERS.capabilities);
      expect(older.chatApprovalRespond).toBe(false);
      expect(answering.chatApprovalRespond).toBe(true);
      for (const caps of [older, answering]) {
        expect(caps.chatQuestionAnswer).toBe(false);
        expect(caps.chatQuestionDismiss).toBe(false);
        expect(caps.chatSecretAnswers).toBe(false);
        expect(caps.chatApprovalMode).toBe(false);
      }
      expect(answering).not.toBe(older);
      // This computer's chats and cloud chats answer all of them, as before.
      for (const caps of [localCaps, webCoreScopeCapabilities(localCaps)]) {
        expect(caps.chatApprovalRespond).toBe(true);
        expect(caps.chatQuestionAnswer).toBe(true);
        expect(caps.chatQuestionDismiss).toBe(true);
        expect(caps.chatSecretAnswers).toBe(true);
      }
    });

    it('keeps the card read-only for a computer that does not announce answerApprovals, and answers on one that does', async () => {
      const older = answersHost({ state: CONNECTED_FULL });
      await openWithApproval(older);
      const dock = renderDock();
      expect(
        dock.container.querySelector('[data-testid="tool-approval-allow"]'),
      ).toBeNull();
      expect(dock.container.textContent).toContain(
        'Answer on the paired computer.',
      );
      act(() => {
        publishPairedComputerConnectionState(MAC, CONNECTED_WITH_ANSWERS);
      });
      expect(dock.container.textContent).not.toContain(
        'Answer on the paired computer.',
      );
      // Allow once only: no rule for this session, project or everywhere.
      expect(
        dock.container.querySelector('[aria-label="More allow options"]'),
      ).toBeNull();
      expect(
        dock.container.querySelector('[data-testid="tool-approval-allow"]'),
      ).not.toBeNull();
      dock.unmount();
    });

    it("sends Allow once, Deny with its reason and Deny and stop in that computer's ids, never a target, and takes the card down once it settles", async () => {
      const host = answersHost();
      const { requestId } = await openWithApproval(host, {
        suggestedTarget: { kind: 'tool', toolName: 'Bash' },
      });
      const dock = renderDock();
      const ids = {
        requestId: 'req-1',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
      };

      await press(
        dock.container.querySelector('[data-testid="tool-approval-allow"]'),
      );
      await settle(() => host.answers().length === 1);
      expect(host.answers()).toEqual([
        {
          ...ids,
          decision: { behavior: 'allow', scope: 'once' },
          policyRevision: 3,
        },
      ]);
      await settle(
        () => useChatStore.getState().pendingApprovals[requestId] === undefined,
      );

      // Deny with a reason.
      await askAgain(host, 4);
      await press(
        dock.container.querySelector(
          '[data-testid="tool-approval-reason-toggle"]',
        ),
      );
      const reason = dock.container.querySelector(
        '[data-testid="tool-approval-reason"]',
      );
      if (!(reason instanceof HTMLTextAreaElement))
        throw new Error('no reason field');
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set?.call(reason, 'Not that folder');
        reason.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await press(
        dock.container.querySelector('[data-testid="tool-approval-deny"]'),
      );
      await settle(() => host.answers().length === 2);
      expect(host.answers()[1]).toEqual({
        ...ids,
        decision: {
          behavior: 'deny',
          scope: 'once',
          message: 'Not that folder',
        },
        policyRevision: 4,
      });

      // Deny and stop, from the Deny menu.
      await askAgain(host, 5);
      await press(
        dock.container.querySelector('[aria-label="More deny options"]'),
      );
      await press(
        Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
          (item) => item.textContent?.includes('Deny and stop'),
        ),
      );
      await settle(() => host.answers().length === 3);
      expect(host.answers()[2]).toEqual({
        ...ids,
        decision: { behavior: 'deny', scope: 'once', stopTurn: true },
        policyRevision: 5,
      });
      // A rule's scope never goes out from here, whatever the card offers:
      // the card is live again, so only the answer's own guard stops it.
      await settle(
        () => useChatStore.getState().pendingApprovals[requestId] === undefined,
      );
      await askAgain(host, 6);
      expect(useChatStore.getState().pendingApprovals[requestId]).toBeDefined();
      await useChatStore.getState().respondToApproval(
        requestId,
        {
          behavior: 'allow',
          scope: 'session',
          target: { kind: 'tool', toolName: 'Bash' },
        },
        fenceFor(qMac('proj-1')),
      );
      expect(host.answers()).toHaveLength(3);
      expect(useChatStore.getState().pendingApprovals[requestId]).toBeDefined();
      expect(localCallsWithPairedIds).toEqual([]);
      dock.unmount();
    });

    it('answers only under the fence of the press: nothing pressed before an unpair, a sign-out or One Window off goes out', async () => {
      const host = answersHost();
      const { requestId } = await openWithApproval(host);
      const allow = { behavior: 'allow', scope: 'once' } as const;
      const answer = (): Promise<void> =>
        useChatStore
          .getState()
          .respondToApproval(requestId, allow, fenceFor(qMac('proj-1')));

      // Another account signs in after the press.
      const signedOut = answer();
      announceCanopyCloudAccountChanged('identity');
      await act(async () => {
        await signedOut;
      });
      expect(host.answers()).toEqual([]);

      // One Window is turned off while a live card's press waits on an
      // account check, which then finds the same account.
      const account = heldAccountReads();
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      await openWithApproval(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      expect(useChatStore.getState().pendingApprovals[requestId]).toBeDefined();
      account.hold();
      announceUnexplained();
      const switchedOff = answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(host.answers()).toEqual([]);
      await setOneWindowSwitchForTest(false, host.fake.api);
      account.answer('acct-1');
      await act(async () => {
        await switchedOff;
      });
      expect(host.answers()).toEqual([]);

      // The computer is unpaired after the press.
      await openWithApproval(host);
      const unpaired = answer();
      useRemoteControlStore.setState({
        hydrated: true,
        state: { ...pairedWithMac, hosts: [] },
      });
      await act(async () => {
        await unpaired;
      });
      expect(host.answers()).toEqual([]);

      // With no press, nothing goes out.
      useRemoteControlStore.setState({ hydrated: true, state: pairedWithMac });
      await openWithApproval(host);
      await useChatStore.getState().respondToApproval(requestId, allow);
      expect(host.answers()).toEqual([]);

      // A press whose fence still holds answers.
      await answer();
      expect(host.answers()).toHaveLength(1);
    });

    it('keeps a card its computer refused while its pending list cannot be read, until a press finds it settled', async () => {
      const host = answersHost({ respond: () => false });
      const { requestId } = await openWithApproval(host);
      let readable = false;
      let listed = host.pending;
      Object.defineProperty(host, 'pending', {
        configurable: true,
        get: (): ApprovalRequestEvent[] => {
          if (!readable) throw new Error('pending list unreadable');
          return listed;
        },
        set: (next: ApprovalRequestEvent[]) => {
          listed = next;
        },
      });
      const allow = { behavior: 'allow', scope: 'once' } as const;

      await useChatStore
        .getState()
        .respondToApproval(requestId, allow, fenceFor(qMac('proj-1')));
      expect(host.answers()).toHaveLength(1);
      expect(useChatStore.getState().pendingApprovals[requestId]).toBeDefined();

      // The next press asks again; a readable list without it clears the card.
      readable = true;
      listed = [];
      await useChatStore
        .getState()
        .respondToApproval(requestId, allow, fenceFor(qMac('proj-1')));
      expect(host.answers()).toHaveLength(2);
      expect(
        useChatStore.getState().pendingApprovals[requestId],
      ).toBeUndefined();
    });

    it('holds an answer during an account check: answers once for the same account, and drops it for another', async () => {
      const host = answersHost();
      const account = heldAccountReads();
      await setOneWindowSwitchForTest(true, host.fake.api);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      const { requestId } = await openWithApproval(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      const allow = { behavior: 'allow', scope: 'once' } as const;

      account.hold();
      announceUnexplained();
      expect(isPairedAccountUnconfirmed()).toBe(true);
      const answered = useChatStore
        .getState()
        .respondToApproval(requestId, allow, fenceFor(qMac('proj-1')));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(host.answers()).toEqual([]);
      account.answer('acct-1');
      await act(async () => {
        await answered;
      });
      expect(host.answers()).toHaveLength(1);

      // Pressed during another check that finds another account: dropped.
      await openWithApproval(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      account.hold();
      announceUnexplained();
      const dropped = useChatStore
        .getState()
        .respondToApproval(requestId, allow, fenceFor(qMac('proj-1')));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      account.answer('acct-2');
      await act(async () => {
        await dropped;
      });
      expect(host.answers()).toHaveLength(1);
    });

    it('never answers that computer without a press: the automatic dismiss and the backend members stay refused', async () => {
      const host = answersHost();
      await openWithApproval(host);
      const backend = pairedComputerChatBackend();
      const target = {
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
        chatId: qMac('chat-1'),
        requestId: qMac('req-1'),
      };
      const refused: unknown[] = [];
      const calls: (() => Promise<unknown>)[] = [
        () =>
          backend.approvals.respond({
            ...target,
            decision: { behavior: 'allow', scope: 'once' },
            policyRevision: 3,
          }),
        () => backend.approvals.dismiss(target),
        () =>
          backend.approvals.respondSecretInput({
            ...target,
            bindingId: 'bind-1',
            secret: 's',
          }),
      ];
      for (const call of calls) {
        await call().catch((error: unknown) => {
          refused.push(error);
        });
      }
      expect(refused.map(isCapabilityUnavailable)).toEqual([true, true, true]);
      // A request that arrives while its chat can't show it is dismissed
      // here with no press: it never reaches that computer.
      await setOneWindowSwitchForTest(false, host.fake.api);
      useChatStore.getState().handleApprovalRequest({
        ...makeWireApproval(qMac('req-2'), {
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          chatId: qMac('chat-1'),
        }),
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(host.answers()).toEqual([]);
    });

    it.each([
      [
        'a secret approval',
        {
          secretInput: {
            kind: 'secret-input',
            bindingId: 'bind-1',
            label: 'API key',
          },
        },
      ],
      [
        'a browser file request',
        {
          title: 'Choose files',
          details: {
            kind: 'browser-file-request',
            origin: 'https://forms.example.com',
            multiple: false,
          },
        },
      ],
    ] as const)(
      'keeps %s read-only, since its entry or picker opens only on that computer, and sends no Allow for it',
      async (_label, overrides: Partial<ApprovalRequestEvent>) => {
        const host = answersHost();
        const { requestId } = await openWithApproval(host, overrides);
        const dock = renderDock();
        expect(dock.container.textContent).toContain(
          'Answer on the paired computer.',
        );
        expect(
          dock.container.querySelector('[data-testid="tool-approval-allow"]'),
        ).toBeNull();
        await useChatStore
          .getState()
          .respondToApproval(
            requestId,
            { behavior: 'allow', scope: 'once' },
            fenceFor(qMac('proj-1')),
          );
        expect(host.answers()).toEqual([]);
        expect(
          useChatStore.getState().pendingApprovals[requestId],
        ).toBeDefined();
        dock.unmount();
      },
    );

    it('takes the card down when that computer refuses the answer because the pairing was revoked', async () => {
      const host = answersHost({ respond: () => false });
      const { requestId } = await openWithApproval(host);
      // The pairing is revoked there: it refuses and lists nothing.
      host.pending = [];
      await useChatStore
        .getState()
        .respondToApproval(
          requestId,
          { behavior: 'allow', scope: 'once' },
          fenceFor(qMac('proj-1')),
        );
      expect(host.answers()).toHaveLength(1);
      expect(useChatStore.getState().pendingApprovals[requestId]).toBe(
        undefined,
      );
    });

    it("says an answer its computer didn't answer in time couldn't be confirmed, and reads the chat again", async () => {
      const host = answersHost({
        respond: () => Promise.reject(pairedCallTimedOut()),
      });
      const { requestId } = await openWithApproval(host);
      const reads = (): number =>
        host.fake.invokes.filter((call) => call.channel === 'chat:get-state')
          .length;
      const readsBefore = reads();
      // It did settle there: that computer lists it no more.
      host.pending = [];
      await useChatStore
        .getState()
        .respondToApproval(
          requestId,
          { behavior: 'allow', scope: 'once' },
          fenceFor(qMac('proj-1')),
        );
      await settle(
        () => useChatStore.getState().chatStateNotices[key] !== undefined,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'unconfirmed',
        message: 'Your view has been refreshed.',
      });
      await settle(() => reads() > readsBefore);
      // The read takes down the card it settled.
      await settle(
        () => useChatStore.getState().pendingApprovals[requestId] === undefined,
      );
    });
  });

  describe("a paired chat's plan approval (CAN-8569)", () => {
    const WITH_PLAN_REVIEW: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [
        ...CONNECTED_FULL.capabilities,
        'planResolution',
        'planReview',
      ],
    };
    // The waiting plan as that computer saved it, with a field the card
    // never needs, and the chat in that computer's Claude Code terminal.
    const WAITING = {
      pendingPlanExit: {
        plan: '# Ship it',
        source: 'claude',
        reviewMode: 'manual',
        hostPath: '/Users/me/.claude/plans/ship.md',
      },
      pendingPlanExitRequestId: 'plan-req-1',
      planMode: true,
      trackedPlanId: 'plan-1',
      trackedPlanSource: 'claude',
      trackedPlanReviewStatus: 'pending',
      latestRevisionNumber: 2,
      hasOutstandingProposal: true,
      interfaceMode: 'claude-code',
    };
    // The shared handler names its implementation message by a digest, as
    // the renderer's Web Crypto does; jsdom has no subtle crypto.
    beforeAll(() => {
      if (crypto.subtle === undefined)
        Object.defineProperty(crypto, 'subtle', {
          value: jest.requireActual<{ webcrypto: Crypto }>('node:crypto')
            .webcrypto.subtle,
          configurable: true,
        });
    });
    const planChannels = new Set(['chat:command', 'tracked-plans:update']);
    const writes = (fake: FakePairedComputersApi, from = 0): InvokeCall[] =>
      fake.invokes.slice(from).filter((call) => planChannels.has(call.channel));

    function planHost(options?: {
      readonly state?: PairedComputerState;
      readonly onWrite?: (channel: string, args: unknown[]) => unknown;
      readonly waiting?: Record<string, unknown>;
      /** A revise turn running on that computer, the plan still waiting. */
      readonly runningTurn?: string;
      /** The snapshot's revision, 1 unless a later one is served. */
      readonly revision?: number;
    }): FakePairedComputersApi {
      return makeFakePairedComputersApi({
        initialState: options?.state ?? WITH_PLAN_REVIEW,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') {
            const snapshot = makeWireSnapshot({
              ...(options?.runningTurn === undefined
                ? {}
                : { activeTurnUserMessageId: options.runningTurn }),
              ...(options?.revision === undefined
                ? {}
                : { revision: options.revision }),
            });
            snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
              ...tab,
              ...((options?.waiting ?? WAITING) as Partial<typeof tab>),
            }));
            return snapshot;
          }
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          const answered = options?.onWrite?.(channel, args);
          if (answered !== undefined) return answered;
          if (channel === 'tracked-plans:update')
            return {
              id: 'plan-1',
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              reviewStatus: 'approved',
            };
          if (channel === 'chat:command') {
            const envelope = args[0] as ChatCommandEnvelope;
            return {
              commandId: envelope.commandId,
              revision: 3,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
    }

    async function openWaitingPlan(fake: FakePairedComputersApi): Promise<{
      readonly key: string;
      readonly target: {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
      };
      readonly tab: ChatTab | undefined;
    }> {
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const opened = await openPairedChatTab();
      const tab = useChatStore
        .getState()
        .worktreeChats[
          opened.key
        ]?.tabs.find((entry) => entry.id === opened.target.chatId);
      return { ...opened, tab };
    }

    // The tab as ChatInput receives it: the composer projection ChatContent
    // builds, not the store's tab.
    const composerView = (
      tab: ChatTab | undefined,
    ): ReturnType<typeof toActiveComposerView> | null =>
      tab === undefined ? null : toActiveComposerView(tab);

    const caps = (
      announced: readonly string[],
    ): ReturnType<typeof pairedComputerScopeCapabilities> =>
      pairedComputerScopeCapabilities(
        createDesktopCanopyClient().capabilities,
        announcedPairedComputerScopeOptions((capability) =>
          announced.includes(capability),
        ),
      );

    it('shows the card for a computer that serves planReview, carrying only what it needs and the chat interface mode', async () => {
      const { target, tab } = await openWaitingPlan(
        planHost({ waiting: { ...WAITING, interfaceMode: 'canopy' } }),
      );
      expect(tab?.pendingPlanExit).toEqual({
        plan: '# Ship it',
        source: 'claude',
        reviewMode: 'manual',
      });
      expect(tab?.interfaceMode).toBe('canopy');
      expect(
        caps(WITH_PLAN_REVIEW.capabilities).chatWorkflows?.planReview,
      ).toBe(true);
      const exit = resolveComposerPendingPlanExit(tab, target, {});
      expect(exit).toMatchObject({
        requestId: qMac('plan-req-1'),
        chatId: target.chatId,
        source: 'claude',
      });
      // Approve offered; Open plan, which reads this computer's plans, never.
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: exit?.source,
          tab: composerView(tab),
        }),
      ).toEqual({ openPlan: false });
      expect(
        pairedPlanCard({
          paired: false,
          planReview: true,
          source: 'claude',
          tab: composerView(tab),
        }).openPlan,
      ).toBe(true);
    });

    it("keeps that computer's interface mode, whatever this computer's Claude Code setting", async () => {
      const { target, tab } = await openWaitingPlan(planHost());
      const mode = composerInterfaceMode(
        target.projectId,
        tab?.interfaceMode,
        false,
      );
      expect(mode).toBe('claude-code');
      // So a plan in that computer's terminal chat isn't implemented from here.
      expect(
        deriveChatWorkflowCapabilities({
          resolvedProvider: 'claude',
          interfaceMode: mode,
          target: 'worktree',
          capabilities: caps(WITH_PLAN_REVIEW.capabilities),
        }).planImplementation,
      ).toBe(false);
      // This computer's own chats still follow the setting.
      expect(composerInterfaceMode('local-project', 'claude-code', false)).toBe(
        'canopy',
      );
    });

    it('keeps Stop and hides the card while a revise turn runs on that computer', async () => {
      const { key, target, tab } = await openWaitingPlan(
        planHost({ runningTurn: 'revise-1' }),
      );
      // The exit still resolves from the tab; the turn is running.
      expect(resolveComposerPendingPlanExit(tab, target, {})).not.toBeNull();
      const activity = composerTurnActivity(
        { status: tab?.status ?? 'idle', sendingLease: tab?.sendingLease },
        useChatStore.getState().runtimeByChatId[target.chatId],
        Date.now(),
      );
      expect(activity).toBe('active');
      // The composer reads the card's decision: hidden, so Stop stays.
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: 'claude',
          turnActive: activity !== 'idle',
          tab: composerView(tab),
        }),
      ).toMatchObject({ hidden: true });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it("offers no approval in that computer's terminal-backed chat, whose implementation can't start from here", async () => {
      for (const interfaceMode of ['claude-code', 'auto'] as const) {
        const { target, tab } = await openWaitingPlan(
          planHost({ waiting: { ...WAITING, interfaceMode } }),
        );
        const exit = resolveComposerPendingPlanExit(tab, target, {});
        expect(exit?.source).toBe('claude');
        expect(
          pairedPlanCard({
            paired: true,
            planReview: true,
            source: exit?.source,
            tab: composerView(tab),
          }).readOnlyHint,
        ).toBe('Approve on the paired computer.');
        await setOneWindowSwitchForTest(false, undefined);
        closePairedComputerChats();
        useChatStore.setState({ worktreeChats: {} });
      }
    });

    it('offers Approve on a Codex plan only where that computer holds its revision to a new proposal, on an Antigravity plan only where its plan write takes one, and never on Cursor (CAN-8901, CAN-8904)', async () => {
      // What each computer announces: an older one has planReview alone, the
      // CAN-8901 release adds planRevise, and this one planAntigravity.
      const revises = (announced: readonly string[]): boolean =>
        caps(announced).chatWorkflows?.revisionRequiresProposal === true;
      const takesAntigravity = (announced: readonly string[]): boolean =>
        caps(announced).chatWorkflows?.antigravityPlanApproval === true;
      const older = WITH_PLAN_REVIEW.capabilities;
      const revising = [...older, 'planRevise'];
      const current = [...revising, 'planAntigravity'];
      expect([older, revising, current].map(revises)).toEqual([
        false,
        true,
        true,
      ]);
      expect([older, revising, current].map(takesAntigravity)).toEqual([
        false,
        false,
        true,
      ]);
      for (const [source, onOlder, onRevising, onCurrent] of [
        ['claude', true, true, true],
        ['ollama', true, true, true],
        ['codex', false, true, true],
        ['antigravity', false, false, true],
        ['cursor', false, false, false],
      ] as const) {
        const { tab } = await openWaitingPlan(
          planHost({
            waiting: {
              ...WAITING,
              interfaceMode: 'canopy',
              pendingPlanExit: { plan: '# Ship it', source },
              trackedPlanSource: source,
            },
          }),
        );
        for (const [announced, approvable] of [
          [older, onOlder],
          [revising, onRevising],
          [current, onCurrent],
        ] as const) {
          const card = pairedPlanCard({
            paired: true,
            planReview: true,
            revisionRequiresProposal: revises(announced),
            antigravityPlanApproval: takesAntigravity(announced),
            source,
            tab: composerView(tab),
          });
          expect([source, announced.length, card.readOnlyHint]).toEqual([
            source,
            announced.length,
            approvable ? undefined : 'Approve on the paired computer.',
          ]);
        }
        await setOneWindowSwitchForTest(false, undefined);
        closePairedComputerChats();
        useChatStore.setState({ worktreeChats: {} });
      }
    });

    it('offers no approval in a chat that now runs on Cursor, which that computer refuses to implement in (CAN-8901)', async () => {
      for (const source of ['codex', 'claude'] as const) {
        for (const route of [
          { providerType: 'cursor' },
          { executionHarness: 'cursor' },
        ]) {
          const { tab } = await openWaitingPlan(
            planHost({
              waiting: {
                ...WAITING,
                interfaceMode: 'canopy',
                pendingPlanExit: { plan: '# Ship it', source },
                trackedPlanSource: source,
                ...route,
              },
            }),
          );
          expect([
            source,
            route,
            pairedPlanCard({
              paired: true,
              planReview: true,
              revisionRequiresProposal: true,
              source,
              tab: composerView(tab),
            }).readOnlyHint,
          ]).toEqual([source, route, 'Approve on the paired computer.']);
          await setOneWindowSwitchForTest(false, undefined);
          closePairedComputerChats();
          useChatStore.setState({ worktreeChats: {} });
        }
      }
    });

    it("offers no approval while that computer's chat holds queued input, which it would send first", async () => {
      const fake = planHost({
        waiting: { ...WAITING, interfaceMode: 'canopy' },
      });
      const { target, tab } = await openWaitingPlan(fake);
      const card = (): ReturnType<typeof pairedPlanCard> =>
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: 'claude',
          tab: composerView(tab),
          queuedInput: holdsQueuedInput(
            useChatStore.getState().runtimeByChatId[target.chatId],
          ),
        });
      // Nothing queued there: Approve is offered.
      expect(card()).toEqual({ openPlan: false });
      // A message queued on that computer, pushed as the window's chat
      // subscription applies it.
      const stop = pairedComputerChatBackend().chat.onStateChanged((event) =>
        useChatStore.getState().handleChatStateChanged(event),
      );
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'ev-plan-queued',
            occurredAt: '2026-12-01T10:01:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'runtime.patched',
                chatId: 'chat-1',
                runtime: { status: 'queued', queuedMessageIds: ['queued-1'] },
              },
            ],
          },
        ],
      });
      await settle(
        () =>
          useChatStore.getState().runtimeByChatId[target.chatId]?.status ===
          'queued',
      );
      stop();
      expect(card().readOnlyHint).toBe('Approve on the paired computer.');
      // A send that computer is still admitting: its row is queued before its
      // status or queued IDs change.
      expect(
        holdsQueuedInput({
          status: 'idle',
          queuedMessageIds: [],
          queuedMessages: [
            {
              id: 'admitting-1',
              origin: 'desktop',
              enqueuedAtMs: 1_700_000_001_000,
              admitting: true,
              request: {
                projectId: 'proj-1',
                worktreeId: 'wt-1',
                chatId: 'chat-1',
                userMessageId: 'admitting-1-message',
                text: 'One more thing',
              },
            },
          ],
        }),
      ).toBe(true);
      expect(holdsQueuedInput({ status: 'idle', queuedMessageIds: [] })).toBe(
        false,
      );
    });

    it("approves only the paired chat the card shows, never this computer's request of the same ID", async () => {
      const fake = planHost({
        waiting: { ...WAITING, interfaceMode: 'canopy' },
      });
      const { target, tab } = await openWaitingPlan(fake);
      const requestId = tab?.pendingPlanExitRequestId ?? '';
      // This computer has a live plan request with the same ID.
      useChatStore.setState((state) => ({
        pendingPlanExits: {
          ...state.pendingPlanExits,
          [requestId]: {
            requestId,
            projectId: 'local-project',
            worktreeId: 'local-worktree',
            chatId: 'local-chat',
            source: 'claude',
            toolInput: {},
          },
        },
        worktreeChats: {
          ...state.worktreeChats,
          'local-project/local-worktree': {
            tabs: [
              {
                ...(tab as ChatTab),
                id: 'local-chat',
                pendingPlanExitRequestId: requestId,
              },
            ],
            activeTabId: 'local-chat',
          },
        },
      }));
      try {
        const shown = {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        };
        // Without the card's chat the ID resolves to this computer's request;
        // with it, to nothing.
        expect(
          getPlanExitTarget(requestId, useChatStore.getState())?.projectId,
        ).toBe('local-project');
        expect(
          getPlanExitTarget(requestId, useChatStore.getState(), shown),
        ).toBeNull();
        await act(async () => {
          await useChatStore.getState().approvePlanExit(requestId, shown);
        });
        // Nothing approved here or there.
        expect(
          useChatStore.getState().pendingPlanExits[requestId],
        ).toBeDefined();
        expect(writes(fake)).toEqual([]);
        expect(localCallsWithPairedIds).toEqual([]);
      } finally {
        // Later cases approve this ID with no chat named.
        useChatStore.setState((state) => {
          const pendingPlanExits = { ...state.pendingPlanExits };
          delete pendingPlanExits[requestId];
          const worktreeChats = { ...state.worktreeChats };
          delete worktreeChats['local-project/local-worktree'];
          return { pendingPlanExits, worktreeChats };
        });
      }
    });

    it("fails closed on an Antigravity plan where that computer doesn't announce planAntigravity, whose plan write would refuse the approval after the chat's decision (CAN-8904)", async () => {
      const { target, tab } = await openWaitingPlan(
        planHost({
          waiting: {
            ...WAITING,
            interfaceMode: 'canopy',
            pendingPlanExit: {
              plan: '# Ship it',
              source: 'antigravity',
              reviewMode: 'proposal',
            },
            trackedPlanSource: 'antigravity',
          },
        }),
      );
      const exit = resolveComposerPendingPlanExit(tab, target, {});
      expect(exit?.source).toBe('antigravity');
      const card = (antigravityPlanApproval: boolean): string | undefined =>
        pairedPlanCard({
          paired: true,
          planReview: true,
          revisionRequiresProposal: true,
          antigravityPlanApproval,
          source: exit?.source,
          tab: composerView(tab),
        }).readOnlyHint;
      // An older computer: read-only, so no approval is half-committed there.
      expect(card(false)).toBe('Approve on the paired computer.');
      expect(card(true)).toBeUndefined();
      // Cursor, which no computer implements yet (CAN-8962), stays read-only.
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          revisionRequiresProposal: true,
          antigravityPlanApproval: true,
          source: 'cursor',
          tab: composerView(
            tab === undefined
              ? undefined
              : {
                  ...tab,
                  pendingPlanExit: { plan: '# Ship it', source: 'cursor' },
                  trackedPlanSource: 'cursor',
                },
          ),
        }).readOnlyHint,
      ).toBe('Approve on the paired computer.');
    });

    it('offers no approval until the plan request, tracked plan and revision have arrived', async () => {
      for (const missing of [
        'pendingPlanExitRequestId',
        'trackedPlanId',
        'latestRevisionNumber',
      ] as const) {
        const waiting: Record<string, unknown> = { ...WAITING };
        delete waiting[missing];
        const { target, tab } = await openWaitingPlan(planHost({ waiting }));
        const exit = resolveComposerPendingPlanExit(tab, target, {});
        expect(exit?.source).toBe('claude');
        expect(
          pairedPlanCard({
            paired: true,
            planReview: true,
            source: exit?.source,
            tab: composerView(tab),
          }).readOnlyHint,
        ).toBe('Approve on the paired computer.');
        await setOneWindowSwitchForTest(false, undefined);
        closePairedComputerChats();
        useChatStore.setState({ worktreeChats: {} });
      }
    });

    it('lets an open question be answered while a read-only plan card waits', async () => {
      const { tab } = await openWaitingPlan(
        planHost({ state: CONNECTED_FULL }),
      );
      const planReadOnlyHint = pairedPlanCard({
        paired: true,
        planReview: false,
        source: 'claude',
        tab: composerView(tab),
      }).readOnlyHint;
      expect(planReadOnlyHint).toBe('Approve on the paired computer.');
      // A question asks before a plan: it keeps its send and its answer.
      expect(
        readOnlyPlanHoldsComposer({
          planCardOpen: true,
          questionPromptOpen: true,
          planReadOnlyHint,
        }),
      ).toBe(false);
      // With no question open, the read-only card takes no note.
      expect(
        readOnlyPlanHoldsComposer({
          planCardOpen: true,
          questionPromptOpen: false,
          planReadOnlyHint,
        }),
      ).toBe(true);
    });

    it('offers no approval for a restored plan whose own source is missing', async () => {
      const { target, tab } = await openWaitingPlan(
        planHost({
          waiting: { ...WAITING, pendingPlanExit: { plan: '# Ship it' } },
        }),
      );
      // The composer reads it as Claude's; the shared approval refuses it.
      const exit = resolveComposerPendingPlanExit(tab, target, {});
      expect(exit?.source).toBe('claude');
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: exit?.source,
          tab: composerView(tab),
        }).readOnlyHint,
      ).toBe('Approve on the paired computer.');
    });

    it('offers no approval for an OpenCode plan, a plan out of plan mode, or a tracked plan of another source, nor without send', async () => {
      for (const { source, waiting } of [
        // OpenCode approves through its own atomic send (CAN-8661).
        {
          source: 'opencode',
          waiting: {
            pendingPlanExit: { plan: '# Ship it', source: 'opencode' },
            trackedPlanSource: 'opencode',
          },
        },
        { source: 'claude', waiting: { planMode: false } },
        { source: 'claude', waiting: { trackedPlanSource: 'codex' } },
      ]) {
        const { tab } = await openWaitingPlan(
          planHost({ waiting: { ...WAITING, ...waiting } }),
        );
        expect(
          pairedPlanCard({
            paired: true,
            planReview: true,
            source,
            tab: composerView(tab),
          }).readOnlyHint,
        ).toBe('Approve on the paired computer.');
        await setOneWindowSwitchForTest(false, undefined);
        closePairedComputerChats();
        useChatStore.setState({ worktreeChats: {} });
      }
      // planReview approves only with send, which carries the approval's
      // implementation turn.
      expect(
        caps(
          WITH_PLAN_REVIEW.capabilities.filter(
            (capability) => capability !== 'send',
          ),
        ).chatWorkflows?.planReview,
      ).toBe(false);
    });

    it("offers no approval for a Claude plan whose tracked plan wasn't saved", async () => {
      for (const unsaved of [
        { trackedPlanId: undefined, trackedPlanSource: undefined },
        { trackedPlanReviewStatus: 'approved' },
      ]) {
        const { target, tab } = await openWaitingPlan(
          planHost({ waiting: { ...WAITING, ...unsaved } }),
        );
        const exit = resolveComposerPendingPlanExit(tab, target, {});
        expect(exit).not.toBeNull();
        expect(
          pairedPlanCard({
            paired: true,
            planReview: true,
            source: exit?.source,
            tab: composerView(tab),
          }).readOnlyHint,
        ).toBe('Approve on the paired computer.');
        await setOneWindowSwitchForTest(false, undefined);
        closePairedComputerChats();
        useChatStore.setState({ worktreeChats: {} });
      }
    });

    it('shows a read-only card with no answers for a computer that predates planReview, and sends nothing', async () => {
      const fake = planHost({ state: CONNECTED_FULL });
      const { tab } = await openWaitingPlan(fake);
      expect(caps(CONNECTED_FULL.capabilities).chatWorkflows?.planReview).toBe(
        false,
      );
      expect(
        pairedPlanCard({
          paired: true,
          planReview: false,
          source: 'claude',
          tab: composerView(tab),
        }),
      ).toEqual({
        readOnlyHint: 'Approve on the paired computer.',
        openPlan: false,
      });
      // An OpenCode plan's atomic approval isn't sent from here either
      // (CAN-8661).
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: 'opencode',
          tab: composerView(tab),
        }).readOnlyHint,
      ).toBeDefined();
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      expect(writes(fake)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);

      // The card as the composer mounts it read-only: the notice, Copy and
      // close, and no revise row, since a note can't be sent from here.
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          createElement(PlanApprovalPrompt, {
            options: [],
            readOnlyHint: 'Approve on the paired computer.',
            planCopy: { status: 'ready', markdown: '# Ship it' },
            onClose: (): void => undefined,
            // The composer's editor, which the text row would hold.
            children: createElement('textarea', { 'aria-label': 'Message' }),
          }),
        );
      });
      try {
        const card = container.querySelector(
          '[data-testid="chat-plan-approval"]',
        );
        expect(
          card?.querySelector('[data-testid="chat-plan-approval-notice"]')
            ?.textContent,
        ).toContain('Approve on the paired computer.');
        expect(
          card?.querySelector('[data-testid="chat-plan-approval-close"]'),
        ).not.toBeNull();
        expect(
          card?.querySelector('[data-testid="chat-plan-copy"]'),
        ).not.toBeNull();
        expect(card?.querySelector('textarea, [role="textbox"]')).toBeNull();
        expect(
          card?.querySelector('[data-testid="composer-prompt-pen"]'),
        ).toBeNull();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    });

    it('drops a superseded approval that fails late, leaving the later approval that started the work', async () => {
      // That computer's plan, revised while the first approval waits.
      const waiting = { ...WAITING };
      let rejectFirst: ((error: Error) => void) | undefined;
      let commands = 0;
      const fake = planHost({
        waiting,
        onWrite: (channel) => {
          if (channel !== 'chat:command') return undefined;
          commands += 1;
          // Attempt 1's resolution patch stays open until released.
          if (commands > 1) return undefined;
          return new Promise((_resolve, reject) => {
            rejectFirst = reject;
          });
        },
      });
      const { key, target, tab } = await openWaitingPlan(fake);
      let first: Promise<void> | undefined;
      act(() => {
        first = useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      for (let turn = 0; turn < 40 && rejectFirst === undefined; turn += 1)
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        });
      expect(rejectFirst).toBeDefined();
      try {
        // A newer request arrives, here and there, and attempt 2 approves it.
        waiting.pendingPlanExitRequestId = 'plan-req-2';
        useChatStore.setState((state) => {
          const scope = state.worktreeChats[key];
          if (scope === undefined) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...scope,
                tabs: scope.tabs.map((entry) =>
                  entry.id === target.chatId
                    ? { ...entry, pendingPlanExitRequestId: qMac('plan-req-2') }
                    : entry,
                ),
              },
            },
          };
        });
        const before = fake.invokes.length;
        await act(async () => {
          await useChatStore.getState().approvePlanExit(qMac('plan-req-2'));
        });
        // Attempt 2 started the work.
        expect(writes(fake, before).map((call) => call.channel)).toEqual([
          'chat:command',
          'tracked-plans:update',
          'chat:command',
        ]);
        expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
        // Attempt 1 now fails; it says nothing over attempt 2's outcome.
        await act(async () => {
          rejectFirst?.(new Error('The paired call failed.'));
          await first;
        });
        expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      } finally {
        // Attempt 1's call is held open on purpose: release it even when an
        // assertion fails, so no later test joins its approval in flight.
        await act(async () => {
          rejectFirst?.(new Error('The paired call failed.'));
          await first?.catch(() => undefined);
        });
      }
    });

    it('clears Work not started once a new turn runs on that chat', async () => {
      const fake = planHost({
        // The plan's approval doesn't come back approved: nothing starts.
        onWrite: (channel) =>
          channel === 'tracked-plans:update'
            ? { id: 'plan-1', reviewStatus: 'pending' }
            : undefined,
      });
      const { key, tab } = await openWaitingPlan(fake);
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      expect(useChatStore.getState().chatStateNotices[key]?.title).toBe(
        'Work not started',
      );
      // That computer starts a turn on the chat (a send from there or here),
      // pushed as the window's chat subscription applies it.
      const stop = pairedComputerChatBackend().chat.onStateChanged((event) =>
        useChatStore.getState().handleChatStateChanged(event),
      );
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'ev-plan-turn',
            occurredAt: '2026-12-01T10:01:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'runtime.patched',
                chatId: 'chat-1',
                runtime: {
                  status: 'streaming',
                  activeTurn: {
                    userMessageId: 'user-started-1',
                    startedAt: 1_700_000_000_900,
                  },
                  queuedMessageIds: [],
                },
              },
            ],
          },
        ],
      });
      await settle(
        () =>
          useChatStore.getState().runtimeByChatId[tab?.id ?? '']?.status ===
          'streaming',
      );
      stop();
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it("says nothing when the approval's send fails after that computer has started the turn", async () => {
      let rejectSend: ((error: Error) => void) | undefined;
      let commands = 0;
      const fake = planHost({
        onWrite: (channel) => {
          if (channel !== 'chat:command') return undefined;
          commands += 1;
          // The implementation send stays open until released.
          if (commands < 2) return undefined;
          return new Promise((_resolve, reject) => {
            rejectSend = reject;
          });
        },
      });
      const { key, tab } = await openWaitingPlan(fake);
      let approval: Promise<void> | undefined;
      act(() => {
        approval = useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      await settle(() => rejectSend !== undefined);
      // The send reached that computer and its turn runs, but the reply is
      // lost: the window hears of the turn first.
      const stop = pairedComputerChatBackend().chat.onStateChanged((event) =>
        useChatStore.getState().handleChatStateChanged(event),
      );
      fake.emitUpdate(MAC, {
        type: 'push',
        channel: 'chat:state-changed',
        args: [
          {
            schemaVersion: 1,
            eventId: 'ev-plan-turn-late',
            occurredAt: '2026-12-01T10:01:00Z',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                type: 'runtime.patched',
                chatId: 'chat-1',
                runtime: {
                  status: 'streaming',
                  activeTurn: {
                    userMessageId: 'user-started-1',
                    startedAt: 1_700_000_000_900,
                  },
                  queuedMessageIds: [],
                },
              },
            ],
          },
        ],
      });
      await settle(
        () =>
          useChatStore.getState().runtimeByChatId[tab?.id ?? '']?.status ===
          'streaming',
      );
      stop();
      await act(async () => {
        rejectSend?.(new Error('The paired call failed.'));
        await approval;
      });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('clears Work not started when a refreshed snapshot shows the turn running there', async () => {
      const options: {
        runningTurn?: string;
        revision?: number;
        onWrite: (channel: string) => unknown;
      } = {
        // The plan's approval doesn't come back approved: nothing starts.
        onWrite: (channel) =>
          channel === 'tracked-plans:update'
            ? { id: 'plan-1', reviewStatus: 'pending' }
            : undefined,
      };
      const fake = planHost(options);
      const { key, target } = await openWaitingPlan(fake);
      const tabId = target.chatId;
      await act(async () => {
        await useChatStore.getState().approvePlanExit(qMac('plan-req-1'));
      });
      expect(useChatStore.getState().chatStateNotices[key]?.title).toBe(
        'Work not started',
      );
      // A reconnect's snapshot of that computer shows a turn running there.
      options.runningTurn = 'user-started-1';
      options.revision = 2;
      act(() => {
        useChatStore
          .getState()
          .recoverChatScopeAfterReconnect(target.projectId, target.worktreeId);
      });
      await settle(
        () =>
          useChatStore.getState().runtimeByChatId[tabId]?.activeTurn !==
          undefined,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('clears a failed approval notice once a retry starts the work, and keeps others', async () => {
      let answer: 'conflict' | 'applied' = 'conflict';
      const fake = planHost({
        onWrite: (channel, args) =>
          channel === 'chat:command' && answer === 'conflict'
            ? {
                commandId: (args[0] as ChatCommandEnvelope).commandId,
                revision: 3,
                outcome: 'conflict',
              }
            : undefined,
      });
      const { key, tab } = await openWaitingPlan(fake);
      const approve = (): Promise<void> =>
        act(async () => {
          await useChatStore
            .getState()
            .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
        });
      await approve();
      expect(useChatStore.getState().chatStateNotices[key]?.title).toBe(
        'Plan not approved',
      );
      answer = 'applied';
      await approve();
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      // Another notice on the chat stays through a later approval.
      const other = {
        kind: 'command_failed' as const,
        title: 'Model not changed',
        message: 'That computer refused it.',
        chatId: tab?.id,
      };
      useChatStore.setState((state) => ({
        chatStateNotices: { ...state.chatStateNotices, [key]: other },
      }));
      await approve();
      expect(useChatStore.getState().chatStateNotices[key]).toEqual(other);
    });

    it('approves on that computer with the three fenced calls in order, and none on this one', async () => {
      const fake = planHost();
      const { key, tab } = await openWaitingPlan(fake);
      const before = fake.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      const sent = fake.invokes.slice(before);
      expect(sent.map((call) => call.channel)).toEqual([
        'chat:get-state',
        'chat:command',
        'tracked-plans:update',
        'chat:command',
      ]);
      expect(
        (sent[1]?.args[0] as ChatCommandEnvelope | undefined)?.command,
      ).toMatchObject({
        type: 'chat.patch_tab_settings',
        expectedPendingPlanExitRequestId: 'plan-req-1',
      });
      expect(sent[2]?.args[0]).toMatchObject({
        planId: 'plan-1',
        reviewStatus: 'approved',
      });
      expect(
        (sent[3]?.args[0] as ChatCommandEnvelope | undefined)?.command,
      ).toMatchObject({
        type: 'chat.send_message',
        text: 'Approved',
        trackedPlanImplementation: { planId: 'plan-1', revisionNumber: 2 },
      });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('approves an Antigravity proposal on that computer with the same fenced calls, bound to its source, and sends nothing for a Cursor plan (CAN-8904)', async () => {
      const ANTIGRAVITY_WAITING = {
        ...WAITING,
        interfaceMode: 'canopy',
        pendingPlanExit: {
          plan: '# Ship it',
          source: 'antigravity',
          reviewMode: 'proposal',
        },
        trackedPlanSource: 'antigravity',
      };
      // That computer's session reconnected to a release without
      // planAntigravity: nothing is sent after the read, so no decision is
      // committed there that its plan write would then refuse.
      const older = planHost({ waiting: ANTIGRAVITY_WAITING });
      const olderPlan = await openWaitingPlan(older);
      const olderBefore = older.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(olderPlan.tab?.pendingPlanExitRequestId ?? '')
          .catch(() => undefined);
      });
      expect(
        older.invokes.slice(olderBefore).map((call) => call.channel),
      ).toEqual(['chat:get-state']);
      await setOneWindowSwitchForTest(false, undefined);
      closePairedComputerChats();
      useChatStore.setState({ worktreeChats: {}, pendingPlanExits: {} });

      const antigravity = planHost({
        state: {
          ...WITH_PLAN_REVIEW,
          capabilities: [...WITH_PLAN_REVIEW.capabilities, 'planAntigravity'],
        },
        waiting: {
          ...WAITING,
          interfaceMode: 'canopy',
          pendingPlanExit: {
            plan: '# Ship it',
            source: 'antigravity',
            reviewMode: 'proposal',
          },
          trackedPlanSource: 'antigravity',
        },
      });
      const { tab } = await openWaitingPlan(antigravity);
      const before = antigravity.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      const sent = antigravity.invokes.slice(before);
      expect(sent.map((call) => call.channel)).toEqual([
        'chat:get-state',
        'chat:command',
        'tracked-plans:update',
        'chat:command',
      ]);
      expect(sent[2]?.args[0]).toMatchObject({
        planId: 'plan-1',
        expectedSource: 'antigravity',
        reviewStatus: 'approved',
      });
      expect(
        (sent[3]?.args[0] as ChatCommandEnvelope | undefined)?.command,
      ).toMatchObject({
        type: 'chat.send_message',
        text: PLAN_PROPOSAL_APPROVAL_MESSAGE,
        trackedPlanImplementation: { planId: 'plan-1', revisionNumber: 2 },
      });
      await setOneWindowSwitchForTest(false, undefined);
      closePairedComputerChats();
      useChatStore.setState({ worktreeChats: {}, pendingPlanExits: {} });

      // The shared approval refuses a Cursor plan after its read: no write.
      const cursor = planHost({
        waiting: {
          ...WAITING,
          interfaceMode: 'canopy',
          pendingPlanExit: {
            plan: '# Ship it',
            source: 'cursor',
            reviewMode: 'proposal',
          },
          trackedPlanSource: 'cursor',
        },
      });
      const opened = await openWaitingPlan(cursor);
      const cursorBefore = cursor.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(opened.tab?.pendingPlanExitRequestId ?? '');
      });
      expect(
        cursor.invokes
          .slice(cursorBefore)
          .map((call) => call.channel)
          .filter((channel) => channel !== 'chat:get-state'),
      ).toEqual([]);
    });

    it('keeps a paired plan apart from a local plan with the same request id, and sends that computer its own ids (CAN-8739)', async () => {
      const fake = planHost({
        waiting: { ...WAITING, interfaceMode: 'canopy' },
      });
      const { key, tab } = await openWaitingPlan(fake);
      // The paired chat's request and tracked plan are scoped to its computer.
      expect(tab).toMatchObject({
        pendingPlanExitRequestId: qMac('plan-req-1'),
        trackedPlanId: qMac('plan-1'),
      });
      // Its card still offers Approve: that computer's own ids fit the
      // approval. Ids from two computers, or unscoped ones, don't.
      const card = (ids: Partial<ChatTab>): ReturnType<typeof pairedPlanCard> =>
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: 'claude',
          tab: composerView(tab === undefined ? undefined : { ...tab, ...ids }),
        });
      expect(card({})).toEqual({ openPlan: false });
      expect(card({ trackedPlanId: qLinux('plan-1') }).readOnlyHint).toBe(
        'Approve on the paired computer.',
      );
      expect(
        card({
          pendingPlanExitRequestId: 'plan-req-1',
          trackedPlanId: 'plan-1',
        }).readOnlyHint,
      ).toBe('Approve on the paired computer.');
      // A local chat waits on a plan whose request id is the same raw text.
      const localKey = 'local-project/local-wt';
      if (tab === undefined) throw new Error('Expected the paired chat.');
      const localTab: ChatTab = {
        ...tab,
        id: 'local-chat',
        title: 'Local',
        messages: [],
        pendingPlanExit: { plan: '# Ship it', source: 'claude' },
        pendingPlanExitRequestId: 'plan-req-1',
        trackedPlanId: undefined,
        trackedPlanSource: undefined,
        trackedPlanReviewStatus: undefined,
      };
      act(() => {
        useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [localKey]: {
              ...state.worktreeChats[key],
              activeTabId: 'local-chat',
              tabs: [localTab],
            },
          },
        }));
      });
      // Each plan's approval finds its own chat.
      expect(
        getPlanExitTarget('plan-req-1', useChatStore.getState()),
      ).toMatchObject({ key: localKey, targetChatId: 'local-chat' });
      expect(
        getPlanExitTarget(qMac('plan-req-1'), useChatStore.getState()),
      ).toMatchObject({ key, targetChatId: tab?.id });
      // The Feed lists the local plan by its own id.
      const live = createDesktopLedgerLiveStateSource({
        chatStore: {
          getState: (): LedgerLiveChatState => useChatStore.getState(),
          subscribe: (): (() => void) => (): void => undefined,
        },
      });
      expect(
        live
          .getSnapshot({})
          .waits.filter((entry) => entry.kind === 'plan')
          .map((entry) => [entry.chatId, entry.id]),
      ).toEqual([['local-chat', 'plan-req-1']]);

      // Approving the paired plan sends that computer its own ids.
      const before = fake.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      const sent = fake.invokes.slice(before);
      expect(
        (sent[1]?.args[0] as ChatCommandEnvelope | undefined)?.command,
      ).toMatchObject({
        type: 'chat.patch_tab_settings',
        expectedPendingPlanExitRequestId: 'plan-req-1',
      });
      expect(sent[2]?.args[0]).toMatchObject({ planId: 'plan-1' });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
      // The local plan is left waiting.
      expect(
        useChatStore.getState().worktreeChats[localKey]?.tabs[0],
      ).toMatchObject({ pendingPlanExitRequestId: 'plan-req-1' });
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it("still opens a paired chat whose tracked plan id can't be scoped, and offers no Approve for it (CAN-8739)", async () => {
      // An imported plan's id holds a `/`, which no scope can carry.
      const { tab } = await openWaitingPlan(
        planHost({
          waiting: {
            ...WAITING,
            interfaceMode: 'canopy',
            trackedPlanId: 'imported/roadmap',
          },
        }),
      );
      expect(tab?.pendingPlanExit).toMatchObject({ plan: '# Ship it' });
      expect(tab?.pendingPlanExitRequestId).toBe(qMac('plan-req-1'));
      expect(tab?.trackedPlanId).toBeUndefined();
      expect(
        pairedPlanCard({
          paired: true,
          planReview: true,
          source: 'claude',
          tab: composerView(tab),
        }).readOnlyHint,
      ).toBe('Approve on the paired computer.');
    });

    it("says why when that computer answers conflict, in web Remote Control's words, and starts nothing", async () => {
      const fake = planHost({
        onWrite: (channel, args) =>
          channel === 'chat:command'
            ? {
                commandId: (args[0] as ChatCommandEnvelope).commandId,
                revision: 3,
                outcome: 'conflict',
              }
            : undefined,
      });
      const { key, target, tab } = await openWaitingPlan(fake);
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'command_failed',
        title: 'Plan not approved',
        message: new PlanApprovalOutcomeError('conflict').message,
        chatId: target.chatId,
      });
      expect(writes(fake).map((call) => call.channel)).toEqual([
        'chat:command',
      ]);
    });

    it("says the plan changed when that computer refuses the approval's plan write, and starts nothing (CAN-8569 part 3b-1)", async () => {
      // A plan that moved on since the read: the host refuses the bound
      // write. Its curated advice crosses the session without its resource,
      // and main carries it as the paired session's refresh (CAN-8603).
      const refusal = `Error invoking remote method 'remote-control:computer-invoke': RpcRemoteError: Something went wrong.`;
      const fake = planHost({
        onWrite: (channel) => {
          if (channel === 'tracked-plans:update') throw new Error(refusal);
          return undefined;
        },
      });
      // What preload's lookup holds for that rejection.
      // Set, not defined, so later cases can stub it in turn.
      const previous: unknown = Reflect.get(window, 'appErrors');
      Reflect.set(window, 'appErrors', {
        resolve: (): undefined => undefined,
        resolveOperationFailure: (message: string): unknown =>
          message === refusal
            ? {
                status: 'conflict',
                retry: {
                  kind: 'after_refresh',
                  resource: PAIRED_SESSION_REFRESH_RESOURCE,
                },
                effects: 'unknown',
              }
            : undefined,
      });
      try {
        const { key, target, tab } = await openWaitingPlan(fake);
        await act(async () => {
          await useChatStore
            .getState()
            .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
        });
        expect(useChatStore.getState().chatStateNotices[key]).toEqual({
          kind: 'command_failed',
          title: 'Plan not approved',
          message: new PlanApprovalOutcomeError('conflict').message,
          chatId: target.chatId,
        });
        // The decision and the refused write; no implementation send.
        expect(writes(fake).map((call) => call.channel)).toEqual([
          'chat:command',
          'tracked-plans:update',
        ]);
      } finally {
        Reflect.set(window, 'appErrors', previous);
      }
    });

    it('sends nothing further once another account signs in mid-approval', async () => {
      const fake = planHost({
        onWrite: (channel) => {
          if (channel === 'chat:command')
            announceCanopyCloudAccountChanged('identity');
          return undefined;
        },
      });
      const { key, tab } = await openWaitingPlan(fake);
      const before = fake.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      expect(writes(fake, before).map((call) => call.channel)).toEqual([
        'chat:command',
      ]);
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('revises with a text-only send to that computer, which clears the plan when it commits', async () => {
      const fake = planHost();
      const { target } = await openWaitingPlan(fake);
      const before = fake.invokes.length;
      await act(async () => {
        await useChatStore
          .getState()
          .sendMessage('Split step 2', undefined, target, undefined, {
            pairedFence: fenceFor(target.projectId),
          });
      });
      const commands = writes(fake, before).map(
        (call) => (call.args[0] as ChatCommandEnvelope).command,
      );
      // Only the text: no plan link, so the host takes it under send.
      expect(commands).toHaveLength(1);
      expect(Object.keys(commands[0] ?? {}).sort()).toEqual([
        'chatId',
        'text',
        'type',
        'userMessageId',
      ]);
      expect(commands[0]).toMatchObject({
        type: 'chat.send_message',
        text: 'Split step 2',
      });
      expect(localCallsWithPairedIds).toEqual([]);
    });
  });

  describe("a paired chat's waiting plan, read-only (CAN-8569)", () => {
    // Every one-window capability this release announces, planResolution
    // included: approving from here waits for part 3's planReview.
    const ANNOUNCING_ALL: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'planResolution'],
    };
    // The waiting plan as that computer saved it, with a field the card
    // never needs, and the chat in that computer's Claude Code terminal.
    const WAITING = {
      pendingPlanExit: {
        plan: '# Ship it',
        source: 'claude',
        reviewMode: 'manual',
        hostPath: '/Users/me/.claude/plans/ship.md',
      },
      pendingPlanExitRequestId: 'plan-req-1',
      planMode: true,
      trackedPlanId: 'plan-1',
      trackedPlanSource: 'claude',
      trackedPlanReviewStatus: 'pending',
      latestRevisionNumber: 2,
      hasOutstandingProposal: true,
      interfaceMode: 'claude-code',
    };
    const planChannels = new Set(['chat:command', 'tracked-plans:update']);
    const writes = (fake: FakePairedComputersApi, from = 0): InvokeCall[] =>
      fake.invokes.slice(from).filter((call) => planChannels.has(call.channel));

    function planHost(options?: {
      /** A turn running on that computer, the plan still waiting. */
      readonly runningTurn?: string;
      readonly waiting?: Record<string, unknown>;
    }): FakePairedComputersApi {
      return makeFakePairedComputersApi({
        initialState: ANNOUNCING_ALL,
        onInvoke: (_deviceId, channel) => {
          if (channel === 'chat:get-state') {
            const snapshot = makeWireSnapshot(
              options?.runningTurn === undefined
                ? undefined
                : { activeTurnUserMessageId: options.runningTurn },
            );
            snapshot.tabsFile.tabs = snapshot.tabsFile.tabs.map((tab) => ({
              ...tab,
              ...((options?.waiting ?? WAITING) as Partial<typeof tab>),
            }));
            return snapshot;
          }
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          return undefined;
        },
      });
    }

    async function openWaitingPlan(fake: FakePairedComputersApi): Promise<{
      readonly key: string;
      readonly target: {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
      };
      readonly tab: ChatTab | undefined;
    }> {
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      const opened = await openPairedChatTab();
      const tab = useChatStore
        .getState()
        .worktreeChats[
          opened.key
        ]?.tabs.find((entry) => entry.id === opened.target.chatId);
      return { ...opened, tab };
    }

    it('shows the waiting plan read-only, carrying only what the card needs and the chat interface mode', async () => {
      const { target, tab } = await openWaitingPlan(planHost());
      expect(tab?.pendingPlanExit).toEqual({
        plan: '# Ship it',
        source: 'claude',
        reviewMode: 'manual',
      });
      expect(tab?.interfaceMode).toBe('claude-code');
      expect(resolveComposerPendingPlanExit(tab, target, {})).toMatchObject({
        requestId: qMac('plan-req-1'),
        chatId: target.chatId,
        source: 'claude',
      });
      // Read-only even where that computer announces planResolution: the
      // composer offers no plan review here, and Open plan, which reads
      // this computer's plans, stays off.
      expect(
        pairedComputerScopeCapabilities(
          createDesktopCanopyClient().capabilities,
          announcedPairedComputerScopeOptions((capability) =>
            ANNOUNCING_ALL.capabilities.includes(capability),
          ),
        ).chatWorkflows?.planReview,
      ).toBe(false);
      expect(
        pairedPlanCard({
          paired: true,
          planReview: false,
          source: undefined,
          tab: undefined,
        }),
      ).toEqual({
        readOnlyHint: 'Approve on the paired computer.',
        openPlan: false,
      });
      expect(
        pairedPlanCard({
          paired: false,
          planReview: false,
          source: undefined,
          tab: undefined,
        }).openPlan,
      ).toBe(true);
    });

    it('keeps Stop and hides the card while a turn runs on that computer', async () => {
      const { key, target, tab } = await openWaitingPlan(
        planHost({ runningTurn: 'revise-1' }),
      );
      // The exit still resolves from the tab; the turn is running.
      expect(resolveComposerPendingPlanExit(tab, target, {})).not.toBeNull();
      const activity = composerTurnActivity(
        { status: tab?.status ?? 'idle', sendingLease: tab?.sendingLease },
        useChatStore.getState().runtimeByChatId[target.chatId],
        Date.now(),
      );
      expect(activity).toBe('active');
      // The composer reads the card's decision: hidden, so Stop stays.
      expect(
        pairedPlanCard({
          paired: true,
          planReview: false,
          source: undefined,
          tab: undefined,
          turnActive: activity !== 'idle',
        }),
      ).toMatchObject({ hidden: true });
      expect(useChatStore.getState().chatStateNotices[key]).toBeUndefined();
    });

    it('lets an open question be answered while the read-only plan card waits', () => {
      const planReadOnlyHint = pairedPlanCard({
        paired: true,
        planReview: false,
        source: undefined,
        tab: undefined,
      }).readOnlyHint;
      // A question asks before a plan: it keeps its send and its answer.
      expect(
        readOnlyPlanHoldsComposer({
          planCardOpen: true,
          questionPromptOpen: true,
          planReadOnlyHint,
        }),
      ).toBe(false);
      // With no question open, the read-only card takes no note.
      expect(
        readOnlyPlanHoldsComposer({
          planCardOpen: true,
          questionPromptOpen: false,
          planReadOnlyHint,
        }),
      ).toBe(true);
    });

    it("keeps a paired chat's plan out of the Feed and offers it no Approve or Run it, while a local plan is listed (CAN-8694)", async () => {
      // A Canopy chat's Claude plan, which the Feed would answer locally.
      const fake = planHost({
        waiting: { ...WAITING, interfaceMode: 'canopy' },
      });
      const { key, target } = await openWaitingPlan(fake);
      // The same plan in a local chat, beside the paired one.
      const local = { projectId: 'local-project', worktreeId: 'local-wt' };
      const feedChats = (): LedgerLiveChatState => {
        const state = useChatStore.getState();
        return {
          ...state,
          worktreeChats: {
            ...state.worktreeChats,
            [`${local.projectId}/${local.worktreeId}`]: {
              tabs: [
                {
                  id: 'local-chat',
                  status: 'idle',
                  interfaceMode: 'canopy',
                  pendingPlanExit: { plan: '# Ship it', source: 'claude' },
                  pendingPlanExitRequestId: 'local-plan-1',
                },
              ],
            },
          },
        };
      };
      expect(useChatStore.getState().worktreeChats[key]).toBeDefined();
      const live = createDesktopLedgerLiveStateSource({
        chatStore: {
          getState: feedChats,
          subscribe: (): (() => void) => (): void => undefined,
        },
      });
      // Its Open chat and revise row can't reach that computer yet, so the
      // paired plan isn't listed; the local one is (CAN-8738).
      expect(
        live
          .getSnapshot({})
          .waits.filter((entry) => entry.kind === 'plan')
          .map((entry) => [entry.projectId, entry.id]),
      ).toEqual([[local.projectId, 'local-plan-1']]);

      // Answers asked for directly still offer nothing for the paired plan.
      const workflowRequests: LedgerChatTarget[] = [];
      const answers = createDesktopLedgerFeedAnswerActions({
        chatStore: useChatStore,
        navigator: {
          openSource: (): Promise<LedgerViewOpenResult> =>
            Promise.resolve({ ok: true }),
        },
        planWorkflowRequests: {
          request: (chat): void => {
            workflowRequests.push(chat);
          },
          cancel: (): void => undefined,
        },
      });
      const wait: LedgerLiveWait = {
        kind: 'plan',
        id: qMac('plan-req-1'),
        ...target,
        actorId: null,
        title: 'Ship it',
        since: null,
        detail: '# Ship it',
      };
      // The Feed offers what the card does: neither answer, so a press opens
      // the chat, where the card says to approve on that computer.
      expect(answers.planAnswers?.(wait)).toEqual({
        implement: false,
        workflow: false,
      });
      await expect(answers.approvePlan(wait)).resolves.toMatchObject({
        ok: false,
      });
      await expect(answers.runPlanAsWorkflow?.(wait)).resolves.toMatchObject({
        ok: false,
      });
      expect(workflowRequests).toEqual([]);
      expect(writes(fake)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it('sends nothing from this window for the plan, and renders the card with no answers or revise row', async () => {
      const fake = planHost();
      const { tab } = await openWaitingPlan(fake);
      // Even an approval asked for directly reaches neither computer.
      await act(async () => {
        await useChatStore
          .getState()
          .approvePlanExit(tab?.pendingPlanExitRequestId ?? '');
      });
      expect(writes(fake)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);

      // The card as the composer mounts it read-only: the notice, Copy and
      // close, and no revise row, since a note can't be sent from it.
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          createElement(PlanApprovalPrompt, {
            options: [],
            readOnlyHint: 'Approve on the paired computer.',
            planCopy: { status: 'ready', markdown: '# Ship it' },
            onClose: (): void => undefined,
            // The composer's editor, which the text row would hold.
            children: createElement('textarea', { 'aria-label': 'Message' }),
          }),
        );
      });
      try {
        const card = container.querySelector(
          '[data-testid="chat-plan-approval"]',
        );
        expect(
          card?.querySelector('[data-testid="chat-plan-approval-notice"]')
            ?.textContent,
        ).toContain('Approve on the paired computer.');
        expect(
          card?.querySelector('[data-testid="chat-plan-approval-close"]'),
        ).not.toBeNull();
        expect(
          card?.querySelector('[data-testid="chat-plan-copy"]'),
        ).not.toBeNull();
        expect(card?.querySelector('textarea, [role="textbox"]')).toBeNull();
        expect(
          card?.querySelector('[data-testid="composer-prompt-pen"]'),
        ).toBeNull();

        // With no hint, as web Remote Control and a local chat mount it, the
        // prompt is unchanged: its answer and text row, and no notice.
        act(() => {
          root.render(
            createElement(PlanApprovalPrompt, {
              options: [
                {
                  label: 'Yes, implement this plan',
                  onSelect: (): void => undefined,
                  testId: 'chat-plan-implement',
                },
              ],
              planCopy: { status: 'ready', markdown: '# Ship it' },
              onClose: (): void => undefined,
              children: createElement('textarea', { 'aria-label': 'Message' }),
            }),
          );
        });
        const answerable = container.querySelector(
          '[data-testid="chat-plan-approval"]',
        );
        expect(
          answerable?.querySelector('[data-testid="chat-plan-implement"]'),
        ).not.toBeNull();
        expect(answerable?.querySelector('textarea')).not.toBeNull();
        expect(
          answerable?.querySelector(
            '[data-testid="chat-plan-approval-notice"]',
          ),
        ).toBeNull();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    });
  });

  describe('answering questions on the other computer (CAN-8566)', () => {
    const WITH_QUESTIONS: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'answerQuestions'],
    };
    const key = `${qMac('proj-1')}/${qMac('wt-1')}`;
    const questionId = qMac('q-1');
    const REFUSAL =
      'This question needs someone at the computer running the chat.';
    type WireQuestion = NonNullable<
      ChatStateSnapshot['tabsFile']['pendingQuestions']
    >[number]['questions'][number];
    const DEPLOY: WireQuestion = {
      id: 'qi-1',
      question: 'Deploy where?',
      options: ['staging', 'production'],
    };

    interface QuestionsHost {
      readonly fake: FakePairedComputersApi;
      /** The question answers that reached that computer. */
      readonly answers: () => unknown[];
      questions: WireQuestion[];
    }

    // The id each command names, which this window makes up per press.
    const commandIdOf = (envelope: unknown): string | undefined =>
      typeof envelope === 'object' &&
      envelope !== null &&
      'commandId' in envelope &&
      typeof envelope.commandId === 'string'
        ? envelope.commandId
        : undefined;

    function questionsHost(options?: {
      readonly state?: PairedComputerState;
      readonly respond?: (envelope: unknown) => unknown;
    }): QuestionsHost {
      const host: QuestionsHost = {
        fake: makeFakePairedComputersApi({
          initialState: options?.state ?? WITH_QUESTIONS,
          onInvoke: (_deviceId, channel, args) => {
            if (channel === 'chat:get-state') {
              const snapshot = makeWireSnapshot();
              return {
                ...snapshot,
                tabsFile: {
                  ...snapshot.tabsFile,
                  pendingQuestions: [
                    {
                      requestId: 'q-1',
                      chatId: 'chat-1',
                      questions: host.questions,
                    },
                  ],
                },
              };
            }
            if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
            if (channel === 'approval:pending-requests') return [];
            if (channel === 'approval:resolved-default') return 'ask';
            if (channel === 'chat:command')
              return (
                options?.respond?.(args[0]) ?? {
                  commandId: commandIdOf(args[0]),
                  revision: 2,
                  outcome: 'applied',
                }
              );
            return undefined;
          },
        }),
        answers: () =>
          host.fake.invokes
            .filter((call) => call.channel === 'chat:command')
            .map((call) => call.args[0]),
        questions: [DEPLOY],
      };
      return host;
    }

    // That computer's chat, open here, asks a question.
    async function openWithQuestion(
      host: QuestionsHost,
      state: PairedComputerState = WITH_QUESTIONS,
    ): Promise<void> {
      await setOneWindowSwitchForTest(true, host.fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, state);
      useChatStore.getState().openPairedChat(qMac('proj-1'), qMac('wt-1'));
      await settle(
        () =>
          useChatStore.getState().pendingQuestions[questionId] !== undefined,
      );
    }

    const LIVE_QUESTIONS: ReadonlySet<string> = new Set([questionId]);

    // The composer's question, as the main window's composer asks it.
    function ComposerQuestion(): ReturnType<typeof createElement> {
      const pending = useChatStore(
        (state) => state.pendingQuestions[questionId],
      );
      const capabilities = useScopeCapabilities({ projectId: qMac('proj-1') });
      const qp = useComposerQuestionPrompt(
        pending === undefined
          ? undefined
          : { requestId: pending.requestId, questions: pending.questions },
        (): void => undefined,
        undefined,
        LIVE_QUESTIONS,
        qMac('proj-1'),
        capabilities,
      );
      return createElement(QuestionPrompt, {
        prompt: qp.prompt,
        busy: qp.busy,
        errorKind: qp.errorKind,
        disconnected: qp.disconnected,
        plainTextQuestion: qp.plainTextQuestion,
        onClose: (): void => undefined,
        onRetry: qp.retry,
        ...(qp.readOnlyHint === undefined
          ? {}
          : { readOnlyHint: qp.readOnlyHint }),
        children: createElement('div'),
      });
    }

    function renderQuestion(): {
      readonly container: HTMLDivElement;
      readonly notice: () => string;
      readonly option: (index: number) => Element | null;
      readonly unmount: () => void;
    } {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      act(() => {
        root.render(
          createElement(CanopyClientProvider, {
            client: createDesktopCanopyClient(),
            children: createElement(ComposerQuestion),
          }),
        );
      });
      return {
        container,
        notice: () =>
          container.querySelector('[data-testid="chat-question-notice"]')
            ?.textContent ?? '',
        option: (index) =>
          container.querySelector(
            `[data-testid="chat-question-option-${index}"]`,
          ),
        unmount: () => {
          act(() => {
            root.unmount();
          });
          container.remove();
        },
      };
    }

    async function press(element: Element | null | undefined): Promise<void> {
      if (!(element instanceof HTMLElement))
        throw new Error('nothing to press');
      await act(async () => {
        element.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }

    const staging = [
      {
        questionId: 'qi-1',
        question: 'Deploy where?',
        selectedOptions: ['staging'],
      },
    ];
    const answer = (): Promise<void> =>
      useChatStore
        .getState()
        .answerMcpQuestionAndWait(
          questionId,
          staging,
          fenceFor(qMac('proj-1')),
        );

    it('answers questions only where that computer announces answerQuestions, never skips them, and keeps secret entry read-only', async () => {
      const localCaps = createDesktopCanopyClient().capabilities;
      const capsFor = (
        announced: readonly string[],
      ): ReturnType<typeof pairedComputerScopeCapabilities> =>
        pairedComputerScopeCapabilities(
          localCaps,
          announcedPairedComputerScopeOptions((capability) =>
            announced.includes(capability),
          ),
        );
      const older = capsFor([
        ...CONNECTED_FULL.capabilities,
        'answerApprovals',
      ]);
      const answering = capsFor(WITH_QUESTIONS.capabilities);
      expect(older.chatQuestionAnswer).toBe(false);
      expect(answering.chatQuestionAnswer).toBe(true);
      // Skip has no call on that computer, and secrets are entered there.
      for (const caps of [older, answering]) {
        expect(caps.chatQuestionDismiss).toBe(false);
        expect(caps.chatSecretAnswers).toBe(false);
      }
      expect(answering).not.toBe(older);

      // An older computer's question stays read-only, and nothing goes out.
      const host = questionsHost({ state: CONNECTED_FULL });
      await openWithQuestion(host, CONNECTED_FULL);
      const view = renderQuestion();
      expect(view.notice()).toBe('Answer on the paired computer.');
      await press(view.option(0));
      expect(host.answers()).toEqual([]);
      act(() => {
        publishPairedComputerConnectionState(MAC, WITH_QUESTIONS);
      });
      expect(view.notice()).toBe('');
      view.unmount();
    });

    it("sends a pressed answer as chat.answer_question in that computer's ids, with a hosted answer's fields only", async () => {
      const host = questionsHost();
      await openWithQuestion(host);
      const view = renderQuestion();
      const before = localMcpQuestionCalls.length;
      await press(view.option(0));
      await settle(() => host.answers().length === 1);
      const sent = host.answers()[0];
      expect(typeof commandIdOf(sent)).toBe('string');
      const expected = (envelope: unknown): unknown => ({
        schemaVersion: 1,
        commandId: commandIdOf(envelope),
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        command: {
          type: 'chat.answer_question',
          chatId: 'chat-1',
          questionId: 'q-1',
          answers: staging,
        },
      });
      expect(sent).toEqual(expected(sent));
      expect(
        oneWindowInvocationAllowed(
          'chat:command',
          [sent],
          new Set(['answerQuestions']),
        ),
      ).toBe(true);
      // Who answered is that computer's to say: it is never sent from here.
      await useChatStore
        .getState()
        .answerMcpQuestionAndWait(
          questionId,
          [{ ...staging[0], answeredBy: 'person' }],
          fenceFor(qMac('proj-1')),
        );
      expect(host.answers()[1]).toEqual(expected(host.answers()[1]));
      // Never this computer's question call, nor the generic command.
      expect(localMcpQuestionCalls.length).toBe(before);
      expect(localCallsWithPairedIds).toEqual([]);
      await expect(
        pairedComputerChatBackend().chat.command({
          schemaVersion: 1,
          commandId: 'cmd-1',
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
          command: {
            type: 'chat.answer_question',
            chatId: qMac('chat-1'),
            questionId,
            answers: staging,
          },
        }),
      ).rejects.toThrow();
      expect(host.answers()).toHaveLength(2);
      view.unmount();
    });

    it('answers only under the fence of the press: nothing pressed before an unpair, a sign-out or One Window off goes out', async () => {
      const host = questionsHost();
      await openWithQuestion(host);

      // Another account signs in after the press.
      const signedOut = answer();
      announceCanopyCloudAccountChanged('identity');
      await act(async () => {
        await signedOut.catch(() => undefined);
      });
      expect(host.answers()).toEqual([]);

      // One Window is turned off while the press waits on an account check,
      // which then finds the same account.
      const account = heldAccountReads();
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      await openWithQuestion(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      account.hold();
      announceUnexplained();
      const switchedOff = answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(host.answers()).toEqual([]);
      await setOneWindowSwitchForTest(false, host.fake.api);
      account.answer('acct-1');
      await act(async () => {
        await switchedOff.catch(() => undefined);
      });
      expect(host.answers()).toEqual([]);

      // The computer is unpaired after the press.
      await openWithQuestion(host);
      const unpaired = answer();
      useRemoteControlStore.setState({
        hydrated: true,
        state: { ...pairedWithMac, hosts: [] },
      });
      await act(async () => {
        await unpaired.catch(() => undefined);
      });
      expect(host.answers()).toEqual([]);

      // With no press, nothing goes out.
      useRemoteControlStore.setState({ hydrated: true, state: pairedWithMac });
      await openWithQuestion(host);
      await expect(
        useChatStore.getState().answerMcpQuestionAndWait(questionId, staging),
      ).rejects.toThrow();
      expect(host.answers()).toEqual([]);

      // A press whose fence still holds answers.
      await answer();
      expect(host.answers()).toHaveLength(1);
    });

    it('holds an answer during an account check: answers once for the same account, and drops it for another', async () => {
      const host = questionsHost();
      const account = heldAccountReads();
      await setOneWindowSwitchForTest(true, host.fake.api);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      await openWithQuestion(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });

      account.hold();
      announceUnexplained();
      expect(isPairedAccountUnconfirmed()).toBe(true);
      const answered = answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(host.answers()).toEqual([]);
      account.answer('acct-1');
      await act(async () => {
        await answered;
      });
      expect(host.answers()).toHaveLength(1);

      // Pressed during another check that finds another account: dropped.
      await openWithQuestion(host);
      guardLocalBridge({ ...hostBridge, loadCanopyCloudAccount: account.load });
      account.hold();
      announceUnexplained();
      const dropped = answer();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      account.answer('acct-2');
      await act(async () => {
        await dropped.catch(() => undefined);
      });
      expect(host.answers()).toHaveLength(1);
    });

    it.each([
      ['a secret question', { ...DEPLOY, secret: true }],
      [
        'a secret request',
        {
          ...DEPLOY,
          secretRequest: {
            reason: 'Needs a token',
            agentName: 'Claude',
            accessMode: 'ask',
            storage: 'encrypted',
            secrets: [{ name: 'API_TOKEN' }],
          },
        },
      ],
    ] as const)(
      'keeps %s read-only, since secrets are entered on that computer, and sends nothing for it',
      async (label, question: WireQuestion) => {
        const host = questionsHost();
        host.questions = [question];
        await openWithQuestion(host);
        if (label === 'a secret question') {
          const view = renderQuestion();
          expect(view.notice()).toBe('Answer on the paired computer.');
          view.unmount();
        }
        await expect(answer()).rejects.toThrow();
        expect(host.answers()).toEqual([]);
        expect(
          useChatStore.getState().pendingQuestions[questionId],
        ).toBeDefined();
      },
    );

    it("shows that computer's reason when it refuses an answer, and keeps the question open", async () => {
      let refuse = true;
      const host = questionsHost({
        respond: (envelope) =>
          refuse
            ? {
                commandId: commandIdOf(envelope),
                revision: 2,
                outcome: 'rejected',
                reason: REFUSAL,
              }
            : undefined,
      });
      await openWithQuestion(host);
      const view = renderQuestion();
      await press(view.option(0));
      await settle(() => view.notice() === REFUSAL);
      expect(host.answers()).toHaveLength(1);
      expect(
        useChatStore.getState().pendingQuestions[questionId],
      ).toBeDefined();
      // Read-only: the reason stands in place of a retry.
      expect(
        view.container.querySelector('[data-testid="chat-question-retry"]'),
      ).toBeNull();
      await press(view.option(1));
      expect(host.answers()).toHaveLength(1);
      refuse = false;
      view.unmount();
    });

    it("says an answer its computer didn't answer in time couldn't be confirmed, reads the chat again, and keeps the answer for a retry", async () => {
      const host = questionsHost({
        respond: () => Promise.reject(pairedCallTimedOut()),
      });
      await openWithQuestion(host);
      const reads = (): number =>
        host.fake.invokes.filter((call) => call.channel === 'chat:get-state')
          .length;
      const readsBefore = reads();
      const view = renderQuestion();
      await press(view.option(0));
      await settle(
        () => useChatStore.getState().chatStateNotices[key] !== undefined,
      );
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'unconfirmed',
        message: 'Your view has been refreshed.',
      });
      await settle(() => reads() > readsBefore);
      expect(
        view.container.querySelector('[data-testid="chat-question-retry"]'),
      ).not.toBeNull();
      view.unmount();
    });
  });

  describe("a paired chat's queued rows (CAN-8532)", () => {
    const WITH_QUEUE: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'queue'],
    };
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    const target = { ...scope, chatId: qMac('chat-1') };
    const REFUSAL = 'The queued message changed. Refresh and try again.';
    const EDITING = 'That message is being edited on the other computer.';

    it('opens Cancel, Steer and move only for a computer that announces queue, and never Edit or Run now', () => {
      const localCaps = createDesktopCapabilities('linux', {}, {});
      const without = pairedComputerScopeCapabilities(localCaps, {
        composer: true,
      });
      const announced = pairedComputerScopeCapabilities(localCaps, {
        composer: true,
        queue: true,
      });
      expect([without.chatQueueCancel, without.chatQueueSteerAndMove]).toEqual([
        false,
        false,
      ]);
      expect([
        announced.chatQueueCancel,
        announced.chatQueueSteerAndMove,
        announced.chatQueueEdits,
      ]).toEqual([true, true, false]);
    });

    it("cancels, steers and moves a queued row on that computer, touching no local queue, and shows that computer's refusal", async () => {
      let refuse = false;
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:queue-cancel')
            return refuse ? Promise.reject(new Error(REFUSAL)) : undefined;
          if (channel === 'chat:command') {
            const { commandId } = args[0] as { readonly commandId: string };
            return refuse
              ? { commandId, revision: 2, outcome: 'rejected', reason: EDITING }
              : { commandId, revision: 2, outcome: 'applied' };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      // That computer's queue, as its push mirrors it here.
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({
                ...tab,
                queuedMessages: [
                  { id: 'r-1', text: 'First', hostQueueEntryId: 'q-1' },
                  { id: 'r-2', text: 'Second', hostQueueEntryId: 'q-2' },
                ],
              })),
            },
          },
        };
      });
      localCalls.length = 0;
      const sent = (): unknown[] =>
        fake.invokes
          .filter(
            (call) =>
              call.channel === 'chat:queue-cancel' ||
              call.channel === 'chat:command',
          )
          .map((call) => [call.channel, call.args[0]]);

      useChatStore.getState().clearQueuedMessage(0, target);
      useChatStore.getState().steerQueuedMessage(scope, target.chatId, 'q-2');
      await settle(() => sent().length === 2);
      await runPairedQueueAction(scope, target.chatId, {
        kind: 'move',
        entryId: 'q-2',
        beforeEntryId: 'q-1',
      });
      await settle(() => sent().length === 3);
      const local = { projectId: 'proj-1', worktreeId: 'wt-1' };
      expect(sent()).toEqual([
        ['chat:queue-cancel', { ...local, chatId: 'chat-1', entryId: 'q-1' }],
        [
          'chat:command',
          expect.objectContaining({
            ...local,
            command: {
              type: 'chat.steer_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'q-2',
            },
          }),
        ],
        [
          'chat:command',
          expect.objectContaining({
            ...local,
            command: {
              type: 'chat.move_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'q-2',
              beforeQueuedMessageId: 'q-1',
            },
          }),
        ],
      ]);
      expect(localCalls.map((call) => call.path)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);

      const toast = jest.spyOn(useGitHubStore.getState(), 'addToast');
      try {
        refuse = true;
        useChatStore.getState().clearQueuedMessage(0, target);
        await settle(() => toast.mock.calls.length === 1);
        expect(toast).toHaveBeenCalledWith(
          REFUSAL,
          'info',
          expect.anything(),
          expect.anything(),
        );
        useChatStore.getState().steerQueuedMessage(scope, target.chatId, 'q-2');
        await settle(() => toast.mock.calls.length === 2);
        expect(toast).toHaveBeenLastCalledWith(
          EDITING,
          'info',
          expect.anything(),
          expect.anything(),
        );
        await expect(
          runPairedQueueAction(
            scope,
            target.chatId,
            { kind: 'move', entryId: 'q-2', beforeEntryId: null },
            true,
          ),
        ).rejects.toThrow(EDITING);
      } finally {
        toast.mockRestore();
      }
      expect(localCalls.map((call) => call.path)).toEqual([]);
    });

    // That computer's chat, open here with two queued rows; `respond`
    // answers each queue call.
    async function openQueue(
      respond: (channel: string) => unknown,
      extraBridge: Record<string, unknown> = {},
    ): Promise<{
      readonly fake: FakePairedComputersApi;
      readonly key: string;
    }> {
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE,
        onInvoke: (_deviceId, channel) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:queue-cancel' || channel === 'chat:command')
            return respond(channel);
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge({ ...hostBridge, ...extraBridge });
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({
                ...tab,
                queuedMessages: [
                  { id: 'r-1', text: 'First', hostQueueEntryId: 'q-1' },
                  { id: 'r-2', text: 'Second', hostQueueEntryId: 'q-2' },
                ],
              })),
            },
          },
        };
      });
      return { fake, key };
    }

    it("reads the chat again under the unconfirmed notice when that computer doesn't answer a Cancel, Steer or move in time, and calls none of them refused (CAN-8536)", async () => {
      const { fake, key } = await openQueue(() =>
        Promise.reject(pairedCallTimedOut()),
      );
      const notice = (): unknown =>
        useChatStore.getState().chatStateNotices[key];
      const reads = (): number =>
        fake.invokes.filter((call) => call.channel === 'chat:get-state').length;
      const toast = jest.spyOn(useGitHubStore.getState(), 'addToast');
      try {
        for (const press of [
          (): void => useChatStore.getState().clearQueuedMessage(0, target),
          (): void =>
            useChatStore
              .getState()
              .steerQueuedMessage(scope, target.chatId, 'q-2'),
          (): Promise<void> =>
            runPairedQueueAction(
              scope,
              target.chatId,
              { kind: 'move', entryId: 'q-2', beforeEntryId: null },
              true,
            ),
        ]) {
          act(() => {
            useChatStore.setState({ chatStateNotices: {} });
          });
          const before = reads();
          // A move it may have made resolves, so the list shows no failure.
          await expect(Promise.resolve(press())).resolves.toBeUndefined();
          await settle(() => notice() !== undefined && reads() > before);
          expect(notice()).toEqual({
            kind: 'unconfirmed',
            message: 'Your view has been refreshed.',
          });
        }
        expect(toast).not.toHaveBeenCalled();
      } finally {
        toast.mockRestore();
      }
    });

    it("shows a paired Cancel's refusal only while the account that pressed it is signed in", async () => {
      const refusals: (() => void)[] = [];
      const account = heldAccountReads();
      await openQueue(
        () =>
          new Promise((_resolve, reject) => {
            refusals.push(() => {
              reject(new Error(REFUSAL));
            });
          }),
        { loadCanopyCloudAccount: account.load },
      );
      const toast = jest.spyOn(useGitHubStore.getState(), 'addToast');
      try {
        // A refusal that answers after another account signed in says
        // nothing under it.
        useChatStore.getState().clearQueuedMessage(0, target);
        await settle(() => refusals.length === 1);
        account.hold();
        announceUnexplained();
        refusals[0]?.();
        account.answer('acct-2');
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
        expect(toast).not.toHaveBeenCalled();
      } finally {
        toast.mockRestore();
      }
    });

    it("steers a local row through this computer's own command, sending nothing to a paired computer", async () => {
      const fake = pairedFake();
      await setOneWindowSwitchForTest(true, fake.api);
      const commands: unknown[] = [];
      const unsubscribe = (): (() => void) => (): void => undefined;
      const base = window.api as unknown as {
        readonly chat: Record<string, unknown>;
      };
      guardLocalBridge({
        ...hostBridge,
        claudeTerminal: {
          getState: (): Promise<null> => Promise.resolve(null),
        },
        chat: {
          ...base.chat,
          getState: (): Promise<ChatStateSnapshot> =>
            Promise.resolve(makeWireSnapshot()),
          onStateChanged: unsubscribe,
          onChatEvent: unsubscribe,
          onChatQueueUpdated: unsubscribe,
          command: (envelope: {
            readonly commandId: string;
          }): Promise<object> => {
            commands.push(envelope);
            return Promise.resolve({
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            });
          },
        },
      });
      const local = { projectId: 'proj-1', worktreeId: 'wt-1' };
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(local.projectId, local.worktreeId);
      useChatStore.getState().steerQueuedMessage(local, 'chat-1', 'entry-1');
      await settle(() => commands.length === 1);
      expect(commands).toEqual([
        expect.objectContaining({
          ...local,
          command: {
            type: 'chat.steer_queued_message',
            chatId: 'chat-1',
            queuedMessageId: 'entry-1',
          },
        }),
      ]);
      expect(fake.invokes.map((call) => call.channel)).not.toContain(
        'chat:command',
      );
      expect(localCallsWithPairedIds).toEqual([]);
      useChatStore.getState().releaseChatScopeRevisioned('proj-1', 'wt-1');
    });
  });

  describe("editing a paired chat's queued rows (CAN-8586)", () => {
    const WITH_QUEUE_EDIT: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'queue', 'queueEdit'],
    };
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    const target = { ...scope, chatId: qMac('chat-1') };

    it('opens Edit without Run now only for a computer that announces queueEdit, and a local chat keeps Run now', () => {
      const localCaps = createDesktopCapabilities('linux', {}, {});
      const queueOnly = pairedComputerScopeCapabilities(localCaps, {
        composer: true,
        queue: true,
      });
      const announced = pairedComputerScopeCapabilities(localCaps, {
        composer: true,
        queue: true,
        queueEdit: true,
      });
      expect([queueOnly.chatQueueEdits, offersQueuedRunNow(queueOnly)]).toEqual(
        [false, false],
      );
      expect([announced.chatQueueEdits, offersQueuedRunNow(announced)]).toEqual(
        [true, false],
      );
      // A local chat names no Run now of its own: it follows its Edit.
      expect(localCaps.chatQueueRunNow).toBeUndefined();
      expect(offersQueuedRunNow(localCaps)).toBe(true);
    });

    it("holds, saves and releases a queued row's edit on that computer, text only at the revision seen, touching no local queue", async () => {
      const commands: unknown[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: unknown;
            };
            commands.push(envelope.command);
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      const row = {
        id: 'r-1',
        text: 'First',
        hostQueueEntryId: 'q-1',
        hostQueueRevision: 3,
      };
      const showRow = (revision = 3): void =>
        useChatStore.setState((state) => {
          const chats = state.worktreeChats[key];
          if (!chats) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...chats,
                tabs: chats.tabs.map((tab) => ({
                  ...tab,
                  queuedMessages: [{ ...row, hostQueueRevision: revision }],
                })),
              },
            },
          };
        });
      showRow();
      localCalls.length = 0;
      const queued = { chatId: 'chat-1', queuedMessageId: 'q-1' };
      const anAcquisition: unknown = expect.any(String);
      const hold = (locked: boolean): unknown => ({
        type: 'chat.set_queued_message_edit_lock',
        ...queued,
        locked,
        acquisitionId: anAcquisition,
      });
      // Each edit's hold, and every release of it, names that edit's own
      // acquisition, so a late release never drops a later edit's hold.
      const acquisitions = (): unknown[] =>
        commands.map((command) =>
          typeof command === 'object' && command !== null
            ? (command as { acquisitionId?: unknown }).acquisitionId
            : undefined,
        );

      await useChatStore.getState().setEditingQueuedMessage(0, target);
      // A refresh while the editor is open, as after a reconnect, shows a
      // newer revision. The save still goes at the one the editor opened on,
      // so a change made there meanwhile refuses it.
      showRow(5);
      // As the editor saves a text-only edit: empty file and attachment lists.
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'Edited here',
          [],
          [],
          undefined,
          'typed',
          undefined,
          target,
        );
      await settle(() => commands.length === 2);
      expect(commands).toEqual([
        hold(true),
        {
          type: 'chat.edit_queued_message',
          ...queued,
          text: 'Edited here',
          queuedMessageRevision: 3,
        },
      ]);

      // Closing the editor releases the hold there.
      showRow();
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      await useChatStore.getState().setEditingQueuedMessage(null, target);
      await settle(() => commands.length === 4);
      expect(commands.slice(2)).toEqual([hold(true), hold(false)]);

      // An edit with an attachment isn't sent: that computer takes text only,
      // and the hold is released.
      showRow();
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'With a file',
          undefined,
          ['notes.md'],
          undefined,
          undefined,
          undefined,
          target,
        );
      await settle(() => commands.length === 6);
      expect(commands.slice(4)).toEqual([hold(true), hold(false)]);
      const [first, , second, secondRelease, third, thirdRelease] =
        acquisitions();
      expect(secondRelease).toBe(second);
      expect(thirdRelease).toBe(third);
      expect(new Set([first, second, third]).size).toBe(3);
      expect(localCalls.map((call) => call.path)).toEqual([]);
      expect(localCallsWithPairedIds).toEqual([]);
    });

    it("never opens the editor on a hold that computer didn't confirm, and releases it", async () => {
      const commands: unknown[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: { readonly locked?: boolean };
            };
            commands.push(envelope.command);
            // The hold's answer doesn't come in time; its release does.
            if (envelope.command.locked === true)
              return Promise.reject(pairedCallTimedOut());
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({
                ...tab,
                queuedMessages: [
                  {
                    id: 'r-1',
                    text: 'First',
                    hostQueueEntryId: 'q-1',
                    hostQueueRevision: 3,
                  },
                ],
              })),
            },
          },
        };
      });
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      await settle(() => commands.length === 2);
      const tab = useChatStore
        .getState()
        .worktreeChats[
          key
        ]?.tabs.find((candidate) => candidate.id === target.chatId);
      expect(tab?.editingQueuedMessageIndex).toBeUndefined();
      expect(commands).toEqual([
        expect.objectContaining({ locked: true }),
        expect.objectContaining({ locked: false }),
      ]);
    });

    /**
     * A paired chat showing one queued row, whose commands `answer` answers:
     * applied, unless it gives (or resolves to) another outcome.
     */
    async function openPairedQueue(
      answer: (command: {
        readonly type: string;
        readonly locked?: boolean;
        readonly acquisitionId?: string;
      }) => unknown,
    ): Promise<{ readonly key: string; readonly commands: unknown[] }> {
      const commands: unknown[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: { readonly type: string };
            };
            commands.push(envelope.command);
            const applied = {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
            return Promise.resolve(answer(envelope.command)).then((given) =>
              typeof given === 'object' && given !== null
                ? { ...applied, ...given }
                : applied,
            );
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({
                ...tab,
                queuedMessages: [
                  {
                    id: 'r-1',
                    text: 'First',
                    hostQueueEntryId: 'q-1',
                    hostQueueRevision: 3,
                  },
                ],
              })),
            },
          },
        };
      });
      return { key, commands };
    }

    it('releases the late hold of an edit someone left by its own acquisition, so the row can be edited again', async () => {
      // As that computer does: a row held by one acquisition refuses
      // another until it's released.
      let heldBy: string | undefined;
      let answerFirstHold = (): void => undefined;
      const firstHold = new Promise<void>((resolve) => {
        answerFirstHold = resolve;
      });
      let holds = 0;
      const { key, commands } = await openPairedQueue((command) => {
        if (command.type !== 'chat.set_queued_message_edit_lock') return;
        if (command.locked !== true) {
          if (command.acquisitionId === heldBy) heldBy = undefined;
          return;
        }
        if (heldBy !== undefined && heldBy !== command.acquisitionId)
          return { outcome: 'rejected', reason: 'Held by another edit.' };
        heldBy = command.acquisitionId;
        return ++holds === 1 ? firstHold : undefined;
      });
      const editorOpen = (): boolean =>
        useChatStore
          .getState()
          .worktreeChats[key]?.tabs.find((tab) => tab.id === target.chatId)
          ?.editingQueuedMessageIndex !== undefined;
      // The first edit's hold is taken there, but its answer is still on its
      // way when the person leaves it and edits the row again.
      const leftEdit = useChatStore
        .getState()
        .setEditingQueuedMessage(0, target);
      await settle(() => commands.length === 1);
      await useChatStore.getState().setEditingQueuedMessage(null, target);
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      expect(editorOpen()).toBe(false);
      // The left edit's answer comes: it releases its own hold.
      answerFirstHold();
      await leftEdit;
      await settle(() => commands.length === 3);
      const [first, , release] = commands as Array<{
        readonly locked?: boolean;
        readonly acquisitionId?: string;
      }>;
      expect(release).toEqual(
        expect.objectContaining({
          locked: false,
          acquisitionId: first?.acquisitionId,
        }),
      );
      // The row is free there again, and opens for the next edit.
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      expect(editorOpen()).toBe(true);
    });

    it('keeps no text of a save that fails after that computer was unpaired', async () => {
      let refuseSave = (): void => undefined;
      const { commands } = await openPairedQueue((command) =>
        command.type === 'chat.edit_queued_message'
          ? new Promise<never>((_resolve, reject) => {
              refuseSave = (): void => reject(new Error('Refused there.'));
            })
          : undefined,
      );
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'Typed before unpairing',
          [],
          [],
          undefined,
          'typed',
          undefined,
          target,
        );
      await settle(() => commands.length === 2);
      // That computer is unpaired before the save's answer comes back.
      advancePairedDeviceReadFence(MAC);
      refuseSave();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
    });

    it('forgets the kept text of a save that timed out after its chat closed, once that computer is unpaired', async () => {
      let timeOut = (): void => undefined;
      const { key, commands } = await openPairedQueue((command) =>
        command.type === 'chat.edit_queued_message'
          ? new Promise<never>((_resolve, reject) => {
              timeOut = (): void => reject(pairedCallTimedOut());
            })
          : undefined,
      );
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'Typed before closing',
          [],
          [],
          undefined,
          'typed',
          undefined,
          target,
        );
      await settle(() => commands.length === 2);
      // The person leaves the chat, then the save's answer never comes: its
      // text is kept, for a chat that isn't loaded any more.
      useChatStore.setState((state) => {
        const worktreeChats = { ...state.worktreeChats };
        const chatStateSync = { ...state.chatStateSync };
        delete worktreeChats[key];
        delete chatStateSync[key];
        return { worktreeChats, chatStateSync };
      });
      timeOut();
      await settle(() => useChatStore.getState().unsavedQueuedEdits.length > 0);
      // Unpairing forgets it, and pairing again with the same ids shows
      // nothing.
      useRemoteControlStore.setState({
        state: { ...pairedWithMac, hosts: [] },
      });
      useRemoteControlStore.setState({ state: pairedWithMac });
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
    });

    it('keeps no text of an editor that closes after that computer was unpaired', async () => {
      const { key } = await openPairedQueue(() => undefined);
      const openedIn = { worktreeKey: key, chatId: target.chatId };
      const edited = {
        id: 'r-1',
        text: 'First',
        hostQueueEntryId: 'q-1',
        hostQueueRevision: 3,
      };
      const rowLeaves = (): void =>
        useChatStore.setState((state) => {
          const chats = state.worktreeChats[key];
          if (!chats) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...chats,
                tabs: chats.tabs.map((tab) => ({ ...tab, queuedMessages: [] })),
              },
            },
          };
        });
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      // The row left while the editor was open: its text is kept.
      rowLeaves();
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(openedIn, edited, 'Typed here');
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
        expect.objectContaining({ text: 'Typed here' }),
      ]);
      useChatStore.setState({ unsavedQueuedEdits: [] });

      // Unpairing clears the chat, and the editor closes after it: nothing
      // typed under that pairing comes back.
      advancePairedDeviceReadFence(MAC);
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(openedIn, edited, 'Typed here');
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
    });

    /**
     * The chat's queue as a snapshot carries it: one row per id, or, for
     * `null`, no entry at all, as for a queue that is empty there.
     */
    const snapshotQueue = (
      projectId: string,
      worktreeId: string,
      ids: readonly string[] | null,
    ): ChatStateSnapshot['queue'] =>
      ids === null
        ? []
        : [
            {
              projectId,
              worktreeId,
              chatId: 'chat-1',
              queue: ids.map((id, index) => ({
                id,
                text: `Row ${id}`,
                origin: 'desktop' as const,
                enqueuedAtMs: 1_700_000_001_000 + index,
              })),
            },
          ];
    /**
     * The open editor's row id after each snapshot refresh: one that moved
     * its row, one without its row, one with an empty queue, and one that
     * leaves the chat out.
     */
    async function editedRowAfterRefresh(
      key: string,
      refresh: (ids: readonly string[] | null) => void,
    ): Promise<readonly (string | undefined)[]> {
      const tab = (): ChatTab | undefined =>
        useChatStore.getState().worktreeChats[key]?.tabs[0];
      const shows = (ids: readonly (string | undefined)[]): boolean =>
        JSON.stringify(
          tab()?.queuedMessages.map((row) => row.hostQueueEntryId ?? null),
        ) === JSON.stringify(ids.map((id) => id ?? null));
      /** The person edits the host row at `index`, beside a local row. */
      const edit = (index: number): void =>
        useChatStore.setState((state) => {
          const chats = state.worktreeChats[key];
          if (!chats) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...chats,
                tabs: chats.tabs.map((each) => ({
                  ...each,
                  queuedMessages: [
                    { id: 'local-1', text: 'Only here' },
                    ...each.queuedMessages.filter(
                      (row) => row.hostQueueEntryId !== undefined,
                    ),
                  ],
                  editingQueuedMessageIndex: index + 1,
                })),
              },
            },
          };
        });
      const edited = (): string | undefined => {
        const current = tab();
        return current?.editingQueuedMessageIndex === undefined
          ? undefined
          : current.queuedMessages[current.editingQueuedMessageIndex]
              ?.hostQueueEntryId;
      };
      refresh(['q-1', 'q-2']);
      await settle(() => shows(['q-1', 'q-2']));
      edit(1);
      // The first row was sent while the window was away: the editor
      // follows its row to its new place.
      refresh(['q-2']);
      await settle(() => shows([undefined, 'q-2']));
      const followed = edited();
      // Its row left too: the editor closes, never landing on another row.
      refresh(['q-3', 'q-4']);
      await settle(() => shows([undefined, 'q-3', 'q-4']));
      const left = edited();
      // An empty queue there, sent as one or left out, drops that
      // computer's rows and closes the editor; this window's own row stays.
      edit(0);
      refresh([]);
      await settle(() => shows([undefined]));
      const emptied = edited();
      refresh(['q-5']);
      await settle(() => shows([undefined, 'q-5']));
      edit(0);
      refresh(null);
      await settle(() => shows([undefined]));
      return [followed, left, emptied, edited()];
    }

    it("keeps a paired chat's open editor on its row through a snapshot refresh", async () => {
      let ids: readonly string[] | null = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel) => {
          if (channel === 'chat:get-state')
            return {
              ...makeWireSnapshot(),
              queue: snapshotQueue('proj-1', 'wt-1', ids),
            };
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      expect(
        await editedRowAfterRefresh(key, (next) => {
          ids = next;
          refreshChatScopeRevisioned(scope.projectId, scope.worktreeId);
        }),
      ).toEqual(['q-2', undefined, undefined, undefined]);
    });

    it("keeps a local chat's open editor on its row through a snapshot refresh", async () => {
      let ids: readonly string[] | null = [];
      const local = window.api as unknown as {
        readonly chat: Record<string, unknown>;
      };
      guardLocalBridge({
        ...hostBridge,
        chat: {
          ...local.chat,
          getState: (): Promise<ChatStateSnapshot> =>
            Promise.resolve({
              ...makeWireSnapshot(),
              projectId: 'proj-local',
              worktreeId: 'wt-local',
              queue: snapshotQueue('proj-local', 'wt-local', ids),
            }),
        },
      });
      expect(
        await editedRowAfterRefresh('proj-local/wt-local', (next) => {
          ids = next;
          refreshChatScopeRevisioned('proj-local', 'wt-local');
        }),
      ).toEqual(['q-2', undefined, undefined, undefined]);
    });

    /** A committed runtime change: that computer's queue is now `ids`. */
    const queueNow = (
      projectId: string,
      worktreeId: string,
      ids: readonly string[],
    ): Parameters<
      ReturnType<typeof useChatStore.getState>['handleChatStateChanged']
    >[0] => ({
      schemaVersion: 1,
      eventId: 'ev-2',
      occurredAt: '2026-12-03T00:00:00Z',
      projectId,
      worktreeId,
      baseRevision: 1,
      revision: 2,
      changes: [
        {
          type: 'runtime.patched',
          chatId: 'chat-1',
          runtime: { status: 'idle', queuedMessageIds: [...ids] },
        },
      ],
    });
    /** A snapshot of [A, B, C], as queue and runtime both show it. */
    const threeRows = (
      projectId: string,
      worktreeId: string,
    ): ChatStateSnapshot => ({
      ...makeWireSnapshot(),
      projectId,
      worktreeId,
      queue: snapshotQueue(projectId, worktreeId, ['q-a', 'q-b', 'q-c']),
      runtimeByChatId: {
        'chat-1': { status: 'idle', queuedMessageIds: ['q-a', 'q-b', 'q-c'] },
      },
    });
    const editedRowIn = (key: string): string | undefined => {
      const tab = useChatStore.getState().worktreeChats[key]?.tabs[0];
      return tab?.editingQueuedMessageIndex === undefined
        ? undefined
        : tab.queuedMessages[tab.editingQueuedMessageIndex]?.hostQueueEntryId;
    };
    const rowCount = (key: string): number =>
      useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages
        .length ?? 0;

    it("keeps a paired chat's open editor on its row when an earlier row leaves, and releases that row's hold", async () => {
      const commands: Array<{
        readonly queuedMessageId?: string;
        readonly locked?: boolean;
        readonly acquisitionId?: string;
      }> = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return threeRows('proj-1', 'wt-1');
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: (typeof commands)[number];
            };
            commands.push(envelope.command);
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(() => rowCount(key) === 3);
      const unsubscribe = chatBackendFor({
        projectId: scope.projectId,
      }).chat.onStateChanged((event) => {
        useChatStore.getState().handleChatStateChanged(event);
      });
      try {
        // B is held there and edited here.
        await useChatStore.getState().setEditingQueuedMessage(1, target);
        expect(editedRowIn(key)).toBe('q-b');
        // A is sent: the editor stays on B.
        fake.emitUpdate(MAC, {
          type: 'push',
          channel: 'chat:state-changed',
          args: [queueNow('proj-1', 'wt-1', ['q-b', 'q-c'])],
        });
        await settle(() => rowCount(key) === 2);
        expect(editedRowIn(key)).toBe('q-b');
        // Cancel releases B's hold, by B's own acquisition.
        await useChatStore.getState().setEditingQueuedMessage(null, target);
        await settle(() => commands.length === 2);
        expect(commands[1]).toEqual(
          expect.objectContaining({
            queuedMessageId: 'q-b',
            locked: false,
            acquisitionId: commands[0]?.acquisitionId,
          }),
        );
      } finally {
        unsubscribe();
      }
    });

    it("keeps a local chat's open editor on its row when an earlier row leaves", async () => {
      const local = window.api as unknown as {
        readonly chat: Record<string, unknown>;
      };
      guardLocalBridge({
        ...hostBridge,
        chat: {
          ...local.chat,
          getState: (): Promise<ChatStateSnapshot> =>
            Promise.resolve(threeRows('proj-local', 'wt-local')),
        },
      });
      const key = 'proj-local/wt-local';
      refreshChatScopeRevisioned('proj-local', 'wt-local');
      await settle(() => rowCount(key) === 3);
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((each) => ({
                ...each,
                editingQueuedMessageIndex: 1,
              })),
            },
          },
        };
      });
      useChatStore
        .getState()
        .handleChatStateChanged(
          queueNow('proj-local', 'wt-local', ['q-b', 'q-c']),
        );
      await settle(() => rowCount(key) === 2);
      expect(editedRowIn(key)).toBe('q-b');
    });

    const notePill = {
      displayPath: 'notes.md',
      absolutePath: '/repo/notes.md',
      textStart: 0,
    };
    /** The edits the recovery card shows for `key`'s chat. */
    const shownEdits = (key: string): readonly UnsavedQueuedEdit[] =>
      useChatStore
        .getState()
        .unsavedQueuedEdits.filter(
          (edit) =>
            edit.worktreeKey === key &&
            unsavedQueuedEditShown(useChatStore.getState(), edit),
        );

    it("keeps a paired row's draft for its next editor when the editor closes for a tab switch, shows it once the row leaves, and forgets it on unpairing", async () => {
      const { key } = await openPairedQueue(() => undefined);
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      const openedIn = { worktreeKey: key, chatId: target.chatId };
      const row =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages[0];
      if (!row) throw new Error('No queued row.');
      // A tab switch closes the editor; the row is still queued. Its draft,
      // file references included, waits for the row's next editor, out of
      // the recovery card (CAN-9091).
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(openedIn, row, 'notes.md typed', [notePill]);
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
        expect.objectContaining({
          text: 'notes.md typed',
          resumable: true,
          fileReferences: [notePill],
        }),
      ]);
      expect(shownEdits(key)).toEqual([]);
      expect(queuedEditStart(useChatStore.getState(), openedIn, row)).toEqual(
        expect.objectContaining({
          text: 'notes.md typed',
          fileReferences: [notePill],
        }),
      );
      // That computer cancels the row: the card shows the draft.
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({ ...tab, queuedMessages: [] })),
            },
          },
        };
      });
      expect(shownEdits(key)).toEqual([
        expect.objectContaining({ text: 'notes.md typed' }),
      ]);
      // Unpairing forgets it, loaded or not.
      useRemoteControlStore.setState({
        state: { ...pairedWithMac, hosts: [] },
      });
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
    });

    it("forgets a paired row's kept draft when One Window turns off, and never resumes one under an ended pairing", async () => {
      const { key } = await openPairedQueue(() => undefined);
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      const openedIn = { worktreeKey: key, chatId: target.chatId };
      const row =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages[0];
      if (!row) throw new Error('No queued row.');
      const local = {
        worktreeKey: 'proj-local/wt-local',
        chatId: 'chat-1',
        id: 'q-b',
        text: 'local draft',
        resumable: true as const,
      };
      try {
        useChatStore
          .getState()
          .keepQueuedEditIfRowLeft(openedIn, row, 'typed before');
        useChatStore.setState((state) => ({
          unsavedQueuedEdits: [...state.unsavedQueuedEdits, local],
        }));
        expect(useChatStore.getState().unsavedQueuedEdits).toHaveLength(2);
        // The paired edit ends with One Window: its draft goes, and this
        // computer's own chat keeps its draft.
        await setOneWindowSwitchForTest(false, currentPairedComputersApi);
        expect(useChatStore.getState().unsavedQueuedEdits).toEqual([local]);
        // A draft of that edit that still turns up never resumes: the
        // pairing it was typed under has ended.
        const late = {
          ...local,
          worktreeKey: key,
          chatId: target.chatId,
          id: 'q-1',
        };
        useChatStore.setState({ unsavedQueuedEdits: [late] });
        expect(
          queuedEditStart(useChatStore.getState(), openedIn, row).resumed,
        ).toBeUndefined();
      } finally {
        useChatStore.setState({ unsavedQueuedEdits: [] });
      }
    });

    it("keeps a local row's draft for its next editor when the editor closes for a tab switch", async () => {
      const local = window.api as unknown as {
        readonly chat: Record<string, unknown>;
      };
      guardLocalBridge({
        ...hostBridge,
        chat: {
          ...local.chat,
          getState: (): Promise<ChatStateSnapshot> =>
            Promise.resolve(threeRows('proj-local', 'wt-local')),
        },
      });
      const key = 'proj-local/wt-local';
      refreshChatScopeRevisioned('proj-local', 'wt-local');
      await settle(() => rowCount(key) === 3);
      const openedIn = { worktreeKey: key, chatId: 'chat-1' };
      const row =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages[1];
      if (!row) throw new Error('No queued row.');
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(openedIn, row, 'notes.md typed', [notePill]);
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
        expect.objectContaining({
          text: 'notes.md typed',
          resumable: true,
          fileReferences: [notePill],
        }),
      ]);
      expect(shownEdits(key)).toEqual([]);
      // A local chat's kept edit outlives this case; the next one starts clean.
      useChatStore.setState({ unsavedQueuedEdits: [] });
    });

    it("resumes a local row's kept draft with the attachments its editor closed on", async () => {
      const local = window.api as unknown as {
        readonly chat: Record<string, unknown>;
      };
      guardLocalBridge({
        ...hostBridge,
        chat: {
          ...local.chat,
          getState: (): Promise<ChatStateSnapshot> =>
            Promise.resolve(threeRows('proj-local', 'wt-local')),
        },
      });
      const key = 'proj-local/wt-local';
      refreshChatScopeRevisioned('proj-local', 'wt-local');
      await settle(() => rowCount(key) === 3);
      const openedIn = { worktreeKey: key, chatId: 'chat-1' };
      const queued =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages[1];
      if (!queued) throw new Error('No queued row.');
      const row = { ...queued, attachmentPaths: ['/repo/shot.png'] };
      // The row's editor opens with its attachment.
      expect(
        queuedEditStart(useChatStore.getState(), openedIn, row).attachments,
      ).toEqual([{ filename: 'shot.png', absolutePath: '/repo/shot.png' }]);
      try {
        // Its text is edited and the attachment removed; then a tab switch
        // closes the editor. The next editor resumes both, so Save never
        // sends the removed file again.
        useChatStore
          .getState()
          .keepQueuedEditIfRowLeft(openedIn, row, 'edited', [], []);
        expect(queuedEditStart(useChatStore.getState(), openedIn, row)).toEqual(
          expect.objectContaining({ text: 'edited', attachments: [] }),
        );
      } finally {
        useChatStore.setState({ unsavedQueuedEdits: [] });
      }
    });

    it("closes a paired chat's open editor when One Window turns off, so its next edit takes a fresh hold", async () => {
      const commands: Array<{
        readonly queuedMessageId?: string;
        readonly locked?: boolean;
        readonly acquisitionId?: string;
      }> = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return threeRows('proj-1', 'wt-1');
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: (typeof commands)[number];
            };
            commands.push(envelope.command);
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(() => rowCount(key) === 3);
      await useChatStore.getState().setEditingQueuedMessage(1, target);
      expect(editedRowIn(key)).toBe('q-b');
      const tabId = useChatStore.getState().worktreeChats[key]?.tabs[0]?.id;
      if (tabId === undefined) throw new Error('No tab.');
      const draft = [
        { type: 'paragraph', children: [{ text: 'composer draft' }] },
      ] as unknown as ReturnType<
        typeof useChatStore.getState
      >['tabDrafts'][string];
      useChatStore.setState((state) => ({
        tabDrafts: { ...state.tabDrafts, [tabId]: draft },
      }));
      const row =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.queuedMessages[1];
      if (!row) throw new Error('No queued row.');
      // One Window goes off and on, and the chat is opened again: no editor
      // opens on the row without a new Edit, and the composer draft stays.
      await setOneWindowSwitchForTest(false, fake.api);
      // The open editor unmounts after that, with text typed in it: its
      // edit has ended, so nothing is kept for the row's next editor.
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(
          { worktreeKey: key, chatId: tabId },
          row,
          'typed before One Window went off',
        );
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
      await setOneWindowSwitchForTest(true, fake.api);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      await settle(() => rowCount(key) === 3);
      expect(editedRowIn(key)).toBeUndefined();
      expect(useChatStore.getState().tabDrafts[tabId]).toEqual(draft);
      // The next Edit holds the row there again, under a new acquisition.
      await useChatStore.getState().setEditingQueuedMessage(1, target);
      const hold = commands.at(-1);
      expect(hold).toEqual(
        expect.objectContaining({ queuedMessageId: 'q-b', locked: true }),
      );
      expect(hold?.acquisitionId).not.toBe(commands[0]?.acquisitionId);
      expect(editedRowIn(key)).toBe('q-b');
    });

    it('saves a pasted file reference in a paired edit as its text', async () => {
      const { commands } = await openPairedQueue(() => undefined);
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      // Pasting a file reference pill puts its label in the text and the
      // reference beside it; that computer takes text only.
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'See notes.md',
          [{ displayPath: 'notes.md', absolutePath: '/repo/notes.md' }],
          [],
          undefined,
          'typed',
          undefined,
          target,
        );
      await settle(() => commands.length === 2);
      expect(commands[1]).toEqual({
        type: 'chat.edit_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'q-1',
        text: 'See notes.md',
        queuedMessageRevision: 3,
      });
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([]);
    });

    it("releases the hold when that computer doesn't answer a save in time", async () => {
      const commands: unknown[] = [];
      const fake = makeFakePairedComputersApi({
        initialState: WITH_QUEUE_EDIT,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return makeWireSnapshot();
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope = args[0] as {
              readonly commandId: string;
              readonly command: { readonly type: string };
            };
            commands.push(envelope.command);
            // The save's answer doesn't come in time.
            if (envelope.command.type === 'chat.edit_queued_message')
              return Promise.reject(pairedCallTimedOut());
            return {
              commandId: envelope.commandId,
              revision: 2,
              outcome: 'applied',
            };
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () => useChatStore.getState().worktreeChats[key] !== undefined,
      );
      useChatStore.setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((tab) => ({
                ...tab,
                queuedMessages: [
                  {
                    id: 'r-1',
                    text: 'First',
                    hostQueueEntryId: 'q-1',
                    hostQueueRevision: 3,
                  },
                ],
              })),
            },
          },
        };
      });
      await useChatStore.getState().setEditingQueuedMessage(0, target);
      useChatStore
        .getState()
        .saveEditedQueuedMessage(
          0,
          'Edited here',
          [],
          [],
          undefined,
          'typed',
          undefined,
          target,
        );
      await settle(() => commands.length === 3);
      expect(commands).toEqual([
        expect.objectContaining({ locked: true }),
        expect.objectContaining({ type: 'chat.edit_queued_message' }),
        expect.objectContaining({ locked: false }),
      ]);
      // Its release names the edit's own acquisition.
      const [lock, , release] = commands as Array<{ acquisitionId?: string }>;
      expect(lock?.acquisitionId).toEqual(expect.any(String));
      expect(release?.acquisitionId).toBe(lock?.acquisitionId);
      // The save may not have landed: its text is kept, as unconfirmed.
      expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
        expect.objectContaining({ text: 'Edited here', unconfirmed: true }),
      ]);
    });

    it.each(['the row leaves the queue', 'a tab switch closes the editor'])(
      "keeps a newer edit's text when an earlier save of its row times out, after %s",
      async (route) => {
        const commands: Array<{
          readonly type?: string;
          readonly locked?: boolean;
          readonly acquisitionId?: string;
        }> = [];
        let timeOutSave: (error: unknown) => void = () => undefined;
        const fake = makeFakePairedComputersApi({
          initialState: WITH_QUEUE_EDIT,
          onInvoke: (_deviceId, channel, args) => {
            if (channel === 'chat:get-state') return makeWireSnapshot();
            if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
            if (channel === 'approval:pending-requests') return [];
            if (channel === 'approval:resolved-default') return 'ask';
            if (channel === 'chat:command') {
              const envelope = args[0] as {
                readonly commandId: string;
                readonly command: (typeof commands)[number];
              };
              commands.push(envelope.command);
              // The first save's answer is late.
              if (envelope.command.type === 'chat.edit_queued_message')
                return new Promise((_resolve, reject) => {
                  timeOutSave = reject;
                });
              return {
                commandId: envelope.commandId,
                revision: 2,
                outcome: 'applied',
              };
            }
            return undefined;
          },
        });
        await setOneWindowSwitchForTest(true, fake.api);
        guardLocalBridge(hostBridge);
        await resetAccountBaseline();
        publishPairedComputerConnectionState(MAC, WITH_QUEUE_EDIT);
        useChatStore
          .getState()
          .openPairedChat(scope.projectId, scope.worktreeId);
        const key = `${scope.projectId}/${scope.worktreeId}`;
        await settle(
          () => useChatStore.getState().worktreeChats[key] !== undefined,
        );
        const row = {
          id: 'r-1',
          text: 'First',
          hostQueueEntryId: 'q-1',
          hostQueueRevision: 3,
        };
        const showRows = (rows: readonly (typeof row)[]): void =>
          useChatStore.setState((state) => {
            const chats = state.worktreeChats[key];
            if (!chats) return state;
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [key]: {
                  ...chats,
                  tabs: chats.tabs.map((tab) => ({
                    ...tab,
                    queuedMessages: [...rows],
                  })),
                },
              },
            };
          });
        showRows([row]);
        try {
          // 1. A save goes out; that computer publishes the row unheld before
          //    it answers.
          await useChatStore.getState().setEditingQueuedMessage(0, target);
          useChatStore
            .getState()
            .saveEditedQueuedMessage(
              0,
              'First save',
              [],
              [],
              undefined,
              'typed',
              undefined,
              target,
            );
          await settle(() => commands.length === 2);
          // 2. A second edit opens on the row and is typed into.
          await useChatStore.getState().setEditingQueuedMessage(0, target);
          await settle(() => commands.length === 3);
          // 3. The editor closes on its text: that computer removes the row,
          //    and the card keeps it, or a tab switch keeps it for the row's
          //    next editor (CAN-9091).
          const openedIn = { worktreeKey: key, chatId: target.chatId };
          if (route === 'the row leaves the queue') showRows([]);
          useChatStore
            .getState()
            .keepQueuedEditIfRowLeft(openedIn, row, 'Second edit');
          expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
            expect.objectContaining({ text: 'Second edit' }),
          ]);
          // 4. The first save times out: it releases its own hold, and the card
          //    keeps the newer text.
          timeOutSave(pairedCallTimedOut());
          await settle(() => commands.length === 4);
          expect(commands[3]).toEqual(
            expect.objectContaining({
              locked: false,
              acquisitionId: commands[0]?.acquisitionId,
            }),
          );
          expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
            expect.not.objectContaining({ unconfirmed: true }),
          ]);
          expect(useChatStore.getState().unsavedQueuedEdits).toEqual([
            expect.objectContaining({ text: 'Second edit' }),
          ]);
          // After a tab switch, the row's next editor opens on it.
          if (route === 'a tab switch closes the editor')
            expect(
              queuedEditStart(useChatStore.getState(), openedIn, row).text,
            ).toBe('Second edit');
        } finally {
          useChatStore.setState({ unsavedQueuedEdits: [] });
        }
      },
    );
  });

  describe("a paired chat's delivery list (CAN-8532)", () => {
    const WITH_DELIVERY: PairedComputerState = {
      ...CONNECTED_FULL,
      capabilities: [...CONNECTED_FULL.capabilities, 'deliveryActions'],
    };
    const scope = { projectId: qMac('proj-1'), worktreeId: qMac('wt-1') };
    const target = { ...scope, chatId: qMac('chat-1') };
    const local = { projectId: 'proj-1', worktreeId: 'wt-1' };
    const request = (
      userMessageId: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      ...local,
      chatId: 'chat-1',
      userMessageId,
      text: 'Sent there',
      ...extra,
    });
    // That computer's ledger: a cancelled agent message with an attachment
    // and hidden context, and a delegation's delivery to this chat.
    const LEDGER = {
      version: 1,
      epoch: 3,
      rows: [
        {
          id: 'row-1',
          revision: 2,
          createdAt: 1_700_000_000_000,
          state: 'cancelled',
          text: 'Sent there',
          settingsKey: '["claude-remote-only"]',
          origin: 'desktop',
          currentAttemptId: 'attempt-1',
          queueIntent: { commandId: 'queue-1', remote: false },
          payload: request('row-1', {
            agentSent: { senderChatTitle: 'Planner' },
            attachmentPaths: ['/Users/there/private/screenshot.png'],
            fileReferences: [
              {
                absolutePath: '/Users/there/private/notes.md',
                displayPath: 'notes.md',
              },
            ],
            hiddenContext: { kind: 'agent-sender-context', text: 'Secret' },
          }),
          attempts: [
            {
              id: 'attempt-1',
              generation: 'generation-1',
              provider: 'claude',
              createdAt: 1_700_000_000_001,
              submittedText: '<system_instruction>Secret</system_instruction>',
              target: { sessionId: 'session-there' },
              payloadSnapshot: request('row-1'),
            },
          ],
        },
        {
          id: 'row-2',
          revision: 1,
          createdAt: 1_700_000_000_002,
          state: 'cancelled',
          text: 'Delegation result',
          settingsKey: '',
          payload: request('row-2', { managedDelegationDeliveryId: 'd-1' }),
          attempts: [],
        },
      ],
    };
    function snapshotWithLedger(fixture: unknown = LEDGER): ChatStateSnapshot {
      const ledger: unknown = fixture;
      if (!isInputLedger(ledger))
        throw new Error('The fixture is not a delivery ledger');
      const snapshot = makeWireSnapshot();
      return {
        ...snapshot,
        tabsFile: {
          ...snapshot.tabsFile,
          tabs: snapshot.tabsFile.tabs.map((tab) => ({
            ...tab,
            inputDelivery: ledger,
          })),
        },
      };
    }
    async function openDelivery(
      state: PairedComputerState,
      answer: (commandId: string) => unknown,
      ledger: unknown = LEDGER,
    ): Promise<{
      readonly fake: FakePairedComputersApi;
      readonly key: string;
    }> {
      const fake = makeFakePairedComputersApi({
        initialState: state,
        onInvoke: (_deviceId, channel, args) => {
          if (channel === 'chat:get-state') return snapshotWithLedger(ledger);
          if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
          if (channel === 'approval:pending-requests') return [];
          if (channel === 'approval:resolved-default') return 'ask';
          if (channel === 'chat:command') {
            const envelope: unknown = args[0];
            const commandId =
              typeof envelope === 'object' &&
              envelope !== null &&
              'commandId' in envelope &&
              typeof envelope.commandId === 'string'
                ? envelope.commandId
                : '';
            return answer(commandId);
          }
          return undefined;
        },
      });
      await setOneWindowSwitchForTest(true, fake.api);
      guardLocalBridge(hostBridge);
      await resetAccountBaseline();
      publishPairedComputerConnectionState(MAC, state);
      useChatStore.getState().openPairedChat(scope.projectId, scope.worktreeId);
      const key = `${scope.projectId}/${scope.worktreeId}`;
      await settle(
        () =>
          useChatStore.getState().worktreeChats[key]?.tabs[0]?.inputDelivery !==
          undefined,
      );
      return { fake, key };
    }

    it("limits the list to Resend and the editor only for a computer that announces deliveryActions, and leaves this computer's and the web view's lists whole", () => {
      const localCaps = createDesktopCapabilities('linux', {}, {});
      expect(localCaps.chatDeliveryActions).toBeUndefined();
      expect(
        pairedComputerScopeCapabilities(localCaps, { composer: true })
          .chatDeliveryActions,
      ).toBe(false);
      expect(
        pairedComputerScopeCapabilities(localCaps, {
          composer: true,
          deliveryActions: true,
        }).chatDeliveryActions,
      ).toBe(true);
    });

    it("shows that computer's delivery list with only what its rows show, never its paths, hidden context, settings or session, nor a delegation's row", async () => {
      const { key } = await openDelivery(WITH_DELIVERY, () => undefined);
      const ledger =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.inputDelivery;
      expect(ledger).toEqual({
        version: 1,
        epoch: 3,
        rows: [
          {
            id: 'row-1',
            revision: 2,
            createdAt: 1_700_000_000_000,
            state: 'cancelled',
            text: 'Sent there',
            settingsKey: '',
            currentAttemptId: 'attempt-1',
            // An agent's message with hidden context: that computer takes
            // no change to it from here (CAN-8710), and only that crosses.
            hostOnly: true,
            payload: {
              ...request('row-1'),
              agentSent: { senderChatTitle: 'Planner' },
              attachmentPaths: [''],
            },
            attempts: [
              {
                id: 'attempt-1',
                generation: 'generation-1',
                provider: 'claude',
                createdAt: 1_700_000_000_001,
              },
            ],
          },
        ],
      });
      expect(inputDeliveryViews(ledger)).toEqual([
        expect.objectContaining({
          id: 'row-1',
          state: 'cancelled',
          attachmentCount: 1,
          canWithdraw: false,
          hostOnly: true,
        }),
      ]);
    });

    it("drops an automation name from that computer that isn't text, so its row still shows", async () => {
      const { key } = await openDelivery(WITH_DELIVERY, () => undefined, {
        ...LEDGER,
        rows: [
          {
            id: 'row-3',
            revision: 1,
            createdAt: 1_700_000_000_003,
            state: 'cancelled',
            text: 'Sent there',
            settingsKey: '',
            payload: request('row-3', {
              initiationSource: 'automation',
              automationName: 42,
            }),
            attempts: [],
          },
        ],
      });
      const ledger =
        useChatStore.getState().worktreeChats[key]?.tabs[0]?.inputDelivery;
      expect(ledger?.rows[0]?.payload).not.toHaveProperty('automationName');
      expect(inputDeliveryViews(ledger)).toEqual([
        expect.objectContaining({ id: 'row-3', state: 'cancelled' }),
      ]);
    });

    it("sends a delivery row's Resend to that computer under deliveryActions and shows its refusal", async () => {
      let refuse = false;
      const REFUSED = 'Change this message on the computer running the chat.';
      const { fake } = await openDelivery(WITH_DELIVERY, (commandId) =>
        refuse
          ? { commandId, revision: 3, outcome: 'rejected', reason: REFUSED }
          : { commandId, revision: 3, outcome: 'applied' },
      );
      localCalls.length = 0;
      const resend = {
        kind: 'delivery',
        rowId: 'row-1',
        rowRevision: 2,
        action: 'resend',
      } as const;
      await runPairedQueueAction(scope, target.chatId, resend, true);
      expect(
        fake.invokes
          .filter((call) => call.channel === 'chat:command')
          .map((call) => call.args[0]),
      ).toEqual([
        expect.objectContaining({
          ...local,
          command: {
            type: 'chat.input_delivery_action',
            chatId: 'chat-1',
            rowId: 'row-1',
            rowRevision: 2,
            action: 'resend',
          },
        }),
      ]);
      refuse = true;
      await expect(
        runPairedQueueAction(scope, target.chatId, resend, true),
      ).rejects.toThrow(REFUSED);
      expect(localCalls.map((call) => call.path)).toEqual([]);
    });

    it("rejects a delivery row's Edit that computer didn't confirm in time, after its notice, so the row isn't opened here", async () => {
      const { key } = await openDelivery(WITH_DELIVERY, () =>
        Promise.reject(pairedCallTimedOut()),
      );
      const edit = {
        kind: 'delivery',
        rowId: 'row-1',
        rowRevision: 2,
        action: 'edit',
      } as const;
      const unconfirmed: unknown = await runPairedQueueAction(
        scope,
        target.chatId,
        edit,
        true,
        true,
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(String(unconfirmed)).toContain(
        "That computer didn't confirm the change.",
      );
      // A delivery row's editor tells it from a refusal (CAN-8838).
      expect(
        unconfirmed instanceof InputDeliveryRefusal && unconfirmed.reason,
      ).toBe('unconfirmed');
      expect(useChatStore.getState().chatStateNotices[key]).toEqual({
        kind: 'unconfirmed',
        message: 'Your view has been refreshed.',
      });
      // A queued row's move keeps resolving on the same notice.
      await expect(
        runPairedQueueAction(scope, target.chatId, edit, true),
      ).resolves.toBeUndefined();
    });

    it("passes that computer's stale refusal of a delivery row's Save on as stale, by its code (CAN-8838)", async () => {
      const STALE =
        'The message changed. Review its current status before trying again.';
      // As it arrives over IPC: Electron's wrapper and the RPC error class.
      const WRAPPED = `Error invoking remote method 'remote-control:computer-invoke': RpcRemoteError: ${STALE}`;
      await openDelivery(WITH_DELIVERY, () =>
        Promise.reject(new Error(WRAPPED)),
      );
      const resolve = (message: unknown): unknown =>
        message === WRAPPED
          ? createAppError('external.state_changed')
          : undefined;
      const previous: unknown = Reflect.get(window, 'appErrors');
      Reflect.set(window, 'appErrors', { resolve });
      try {
        const save = {
          kind: 'delivery',
          rowId: 'row-1',
          rowRevision: 2,
          action: 'save',
          text: 'Edited here',
        } as const;
        const failure: unknown = await runPairedQueueAction(
          scope,
          target.chatId,
          save,
          true,
        ).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(InputDeliveryRefusal);
        expect(failure instanceof InputDeliveryRefusal && failure.reason).toBe(
          'stale',
        );
        // It reads as this computer's own refusal does (CAN-8815 e2e).
        expect(failure instanceof Error && failure.message).toBe(STALE);
        // Any other refusal stays as it came.
        Reflect.set(window, 'appErrors', { resolve: () => undefined });
        const other: unknown = await runPairedQueueAction(
          scope,
          target.chatId,
          save,
          true,
        ).then(
          () => null,
          (error: unknown) => error,
        );
        expect(other).not.toBeInstanceOf(InputDeliveryRefusal);
      } finally {
        Reflect.set(window, 'appErrors', previous);
      }
    });

    it("keeps the base of text typed here after a Save fails for another reason, so the retry can't replace a newer draft saved there (CAN-8838)", async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const host = { revision: 3, draft: '' };
      const revisionOf = (row: unknown): unknown =>
        typeof row === 'object' && row !== null
          ? Reflect.get(row, 'revision')
          : undefined;
      let failOnce = true;
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(
        (row, action, text) => {
          if (action === 'edit') return Promise.resolve();
          if (failOnce) {
            failOnce = false;
            return Promise.reject(new Error('The message is too long.'));
          }
          if (revisionOf(row) !== host.revision)
            return Promise.reject(
              new InputDeliveryRefusal('The message changed.', 'stale'),
            );
          host.draft = text ?? '';
          return Promise.resolve();
        },
      );
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
        draft?: string,
      ): JSX.Element =>
        createElement(InputDeliveryList, {
          rows: [
            {
              id: 'row-1',
              revision,
              state,
              text: 'Sent there',
              ...(draft !== undefined ? { draft } : {}),
              attachmentCount: 0,
              canWithdraw: false,
            },
          ],
          onAction,
          actions: PAIRED_DELIVERY_ROW_ACTIONS,
          requireLocalEdit: true,
        });
      const press = async (label: string): Promise<void> => {
        const button = Array.from(container.querySelectorAll('button')).find(
          (candidate) => candidate.textContent?.trim() === label,
        );
        await act(async () => {
          button?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
      };
      try {
        act(() => root.render(view('cancelled', 2)));
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
            ?.click();
          await Promise.resolve();
        });
        act(() => root.render(view('editing', 3)));
        const editor = container.querySelector(
          '[data-testid="input-delivery-editor"]',
        );
        if (!(editor instanceof HTMLTextAreaElement))
          throw new Error('The delivery editor is not a text area');
        act(() => {
          Reflect.set(
            HTMLTextAreaElement.prototype,
            'value',
            'Edited here',
            editor,
          );
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        host.revision = 4;
        host.draft = 'Saved there';
        act(() => root.render(view('editing', 4, 'Saved there')));
        // Refused for a reason other than staleness.
        await press('Save');
        expect(host.draft).toBe('Saved there');
        // The retry still goes out at the text's base, and is refused as stale.
        await press('Save');
        expect(revisionOf(onAction.mock.calls.at(-1)?.[0])).toBe(3);
        expect(host.draft).toBe('Saved there');
        // Pressed again after the stale refusal, it replaces that draft.
        await press('Save');
        expect(host.draft).toBe('Edited here');
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it("keeps a paired row's editor read-only after a Save that computer didn't confirm, until the row shows the outcome (CAN-8838)", async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(
        (_row, action) =>
          action === 'save'
            ? Promise.reject(
                new InputDeliveryRefusal(
                  "That computer didn't confirm the change.",
                  'unconfirmed',
                ),
              )
            : Promise.resolve(),
      );
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
      ): JSX.Element =>
        createElement(InputDeliveryList, {
          rows: [
            {
              id: 'row-1',
              revision,
              state,
              text: 'Sent there',
              attachmentCount: 0,
              canWithdraw: false,
            },
          ],
          onAction,
          actions: PAIRED_DELIVERY_ROW_ACTIONS,
          requireLocalEdit: true,
        });
      const editor = (): HTMLTextAreaElement => {
        const element = container.querySelector(
          '[data-testid="input-delivery-editor"]',
        );
        if (!(element instanceof HTMLTextAreaElement))
          throw new Error('The delivery editor is not a text area');
        return element;
      };
      try {
        act(() => root.render(view('cancelled', 2)));
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
            ?.click();
          await Promise.resolve();
        });
        act(() => root.render(view('editing', 3)));
        const save = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Save',
        );
        await act(async () => {
          save?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        // Text typed now could be lost if that computer applies the Save.
        expect(editor().readOnly).toBe(true);
        await act(async () => {
          jest.advanceTimersByTime(5_000);
          await Promise.resolve();
        });
        expect(editor().readOnly).toBe(true);
        // The row moves on: the outcome is known.
        act(() => root.render(view('editing', 4)));
        expect(editor().readOnly).toBe(false);
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it('never pairs older text with a newer revision when Save lands before the editor shows a draft saved there (CAN-8838)', async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const host = { revision: 3, draft: 'Sent there' };
      const sent: Array<{ revision: unknown; text: string | undefined }> = [];
      const revisionOf = (row: unknown): unknown =>
        typeof row === 'object' && row !== null
          ? Reflect.get(row, 'revision')
          : undefined;
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(
        (row, action, text) => {
          if (action === 'edit') return Promise.resolve();
          sent.push({ revision: revisionOf(row), text });
          if (revisionOf(row) !== host.revision)
            return Promise.reject(
              new InputDeliveryRefusal('The message changed.', 'stale'),
            );
          host.draft = text ?? '';
          return Promise.resolve();
        },
      );
      // Its effect runs in the same flush as the row's, after it: a press
      // there lands after the row took the new revision and before the
      // editor re-renders with the draft saved there.
      function PressSaveAfter({ revision }: { revision: number }): null {
        useEffect(() => {
          if (revision !== 4) return;
          Array.from(container.querySelectorAll('button'))
            .find((button) => button.textContent?.trim() === 'Save')
            ?.click();
        }, [revision]);
        return null;
      }
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
        draft?: string,
      ): JSX.Element =>
        createElement(
          Fragment,
          null,
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state,
                text: 'Sent there',
                ...(draft !== undefined ? { draft } : {}),
                attachmentCount: 0,
                canWithdraw: false,
              },
            ],
            onAction,
            actions: PAIRED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
          }),
          createElement(PressSaveAfter, { revision }),
        );
      try {
        act(() => root.render(view('cancelled', 2)));
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
            ?.click();
          await Promise.resolve();
        });
        act(() => root.render(view('editing', 3)));
        // That computer saves a newer draft; nothing was typed here.
        host.revision = 4;
        host.draft = 'Saved there';
        await act(async () => {
          root.render(view('editing', 4, 'Saved there'));
          await Promise.resolve();
          await Promise.resolve();
        });
        // The Save carries the text the editor showed with the revision it
        // came from, so that computer refuses it rather than lose its draft.
        expect(sent[0]).toEqual({ revision: 3, text: 'Sent there' });
        expect(host.draft).toBe('Saved there');
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it("saves a paired row's text there only on Save or Close, never as a draft while typing or on blur", async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(() =>
        Promise.resolve(),
      );
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
      ): JSX.Element =>
        createElement(InputDeliveryList, {
          rows: [
            {
              id: 'row-1',
              revision,
              state,
              text: 'Sent there',
              attachmentCount: 0,
              canWithdraw: false,
            },
          ],
          onAction,
          actions: PAIRED_DELIVERY_ROW_ACTIONS,
          requireLocalEdit: true,
        });
      try {
        expect(PAIRED_DELIVERY_ROW_ACTIONS.has('save-draft')).toBe(false);
        act(() => root.render(view('cancelled', 2)));
        const edit = container.querySelector<HTMLElement>(
          '[data-testid="input-delivery-edit"]',
        );
        await act(async () => {
          edit?.click();
          await Promise.resolve();
        });
        act(() => root.render(view('editing', 3)));
        const editor = container.querySelector(
          '[data-testid="input-delivery-editor"]',
        );
        if (!(editor instanceof HTMLTextAreaElement))
          throw new Error('The delivery editor is not a text area');
        act(() => {
          Reflect.set(
            HTMLTextAreaElement.prototype,
            'value',
            'Edited here',
            editor,
          );
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
          jest.advanceTimersByTime(1_000);
          editor.blur();
          await Promise.resolve();
        });
        expect(onAction.mock.calls.map((call) => call[1])).toEqual(['edit']);
        const save = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Save',
        );
        await act(async () => {
          save?.click();
          await Promise.resolve();
        });
        expect(onAction).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'row-1' }),
          'save',
          'Edited here',
        );
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it("doesn't replace a newer draft saved there with text typed here before it: Save is refused until pressed again", async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      // That computer takes a Save or Close only at its current revision.
      const host = { revision: 3, draft: '' };
      const revisionOf = (row: unknown): unknown =>
        typeof row === 'object' && row !== null
          ? Reflect.get(row, 'revision')
          : undefined;
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(
        (row, action, text) => {
          if (action === 'edit') return Promise.resolve();
          if (revisionOf(row) !== host.revision)
            return Promise.reject(
              new InputDeliveryRefusal('The message changed.', 'stale'),
            );
          host.draft = text ?? '';
          return Promise.resolve();
        },
      );
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
        draft?: string,
      ): JSX.Element =>
        createElement(InputDeliveryList, {
          rows: [
            {
              id: 'row-1',
              revision,
              state,
              text: 'Sent there',
              ...(draft !== undefined ? { draft } : {}),
              attachmentCount: 0,
              canWithdraw: false,
            },
          ],
          onAction,
          actions: PAIRED_DELIVERY_ROW_ACTIONS,
          requireLocalEdit: true,
        });
      const press = async (label: string): Promise<void> => {
        const button = Array.from(container.querySelectorAll('button')).find(
          (candidate) => candidate.textContent?.trim() === label,
        );
        await act(async () => {
          button?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
      };
      try {
        act(() => root.render(view('cancelled', 2)));
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
            ?.click();
          await Promise.resolve();
        });
        act(() => root.render(view('editing', 3)));
        const editor = container.querySelector(
          '[data-testid="input-delivery-editor"]',
        );
        if (!(editor instanceof HTMLTextAreaElement))
          throw new Error('The delivery editor is not a text area');
        act(() => {
          Reflect.set(
            HTMLTextAreaElement.prototype,
            'value',
            'Edited here',
            editor,
          );
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        // Someone there saves a newer draft of the same row.
        host.revision = 4;
        host.draft = 'Saved there';
        act(() => root.render(view('editing', 4, 'Saved there')));
        await press('Save');
        expect(revisionOf(onAction.mock.calls.at(-1)?.[0])).toBe(3);
        expect(host.draft).toBe('Saved there');
        expect(editor.value).toBe('Edited here');
        // Pressed again after the refusal, it replaces that draft.
        await press('Save');
        expect(host.draft).toBe('Edited here');
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it("keeps the base of text typed here when that computer saves a newer draft before the Edit's reply lands", async () => {
      jest.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const host = { revision: 3, draft: '' };
      const revisionOf = (row: unknown): unknown =>
        typeof row === 'object' && row !== null
          ? Reflect.get(row, 'revision')
          : undefined;
      let confirmEdit: () => void = () => undefined;
      const onAction = jest.fn<Promise<void>, [unknown, string, string?]>(
        (row, action, text) => {
          if (action === 'edit')
            return new Promise<void>((resolve) => {
              confirmEdit = resolve;
            });
          if (revisionOf(row) !== host.revision)
            return Promise.reject(
              new InputDeliveryRefusal('The message changed.', 'stale'),
            );
          host.draft = text ?? '';
          return Promise.resolve();
        },
      );
      const view = (
        state: 'cancelled' | 'editing',
        revision: number,
        draft?: string,
      ): JSX.Element =>
        createElement(InputDeliveryList, {
          rows: [
            {
              id: 'row-1',
              revision,
              state,
              text: 'Sent there',
              ...(draft !== undefined ? { draft } : {}),
              attachmentCount: 0,
              canWithdraw: false,
            },
          ],
          onAction,
          actions: PAIRED_DELIVERY_ROW_ACTIONS,
          requireLocalEdit: true,
        });
      try {
        act(() => root.render(view('cancelled', 2)));
        act(() => {
          container
            .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
            ?.click();
        });
        // The row opens for this Edit before its reply lands, and is typed in.
        act(() => root.render(view('editing', 3)));
        const editor = container.querySelector(
          '[data-testid="input-delivery-editor"]',
        );
        if (!(editor instanceof HTMLTextAreaElement))
          throw new Error('The delivery editor is not a text area');
        act(() => {
          Reflect.set(
            HTMLTextAreaElement.prototype,
            'value',
            'Edited here',
            editor,
          );
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        host.revision = 4;
        host.draft = 'Saved there';
        act(() => root.render(view('editing', 4, 'Saved there')));
        await act(async () => {
          confirmEdit();
          await Promise.resolve();
          await Promise.resolve();
        });
        const save = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Save',
        );
        await act(async () => {
          save?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(revisionOf(onAction.mock.calls.at(-1)?.[0])).toBe(3);
        expect(host.draft).toBe('Saved there');
      } finally {
        act(() => root.unmount());
        container.remove();
        jest.useRealTimers();
      }
    });

    it("sends nothing for a delivery row to a computer that doesn't announce deliveryActions", async () => {
      const { fake } = await openDelivery(CONNECTED_FULL, () => undefined);
      await expect(
        runPairedQueueAction(
          scope,
          target.chatId,
          {
            kind: 'delivery',
            rowId: 'row-1',
            rowRevision: 2,
            action: 'resend',
          },
          true,
        ),
      ).rejects.toThrow();
      expect(fake.invokes.map((call) => call.channel)).not.toContain(
        'chat:command',
      );
    });

    describe('an edit session on that computer (CAN-8815)', () => {
      const TOKEN = '5f0c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f';
      const WITH_TOKENS: PairedComputerState = {
        ...WITH_DELIVERY,
        capabilities: [...WITH_DELIVERY.capabilities, 'deliveryEditTokens'],
      };
      const saveDraft = {
        kind: 'delivery',
        rowId: 'row-1',
        rowRevision: 3,
        action: 'save-draft',
        text: 'Typed here',
        editToken: TOKEN,
      } as const;

      it('opens the autosave only for a computer that announces deliveryEditTokens with deliveryActions', () => {
        const localCaps = createDesktopCapabilities('linux', {}, {});
        expect(localCaps.chatDeliveryEditTokens).toBeUndefined();
        for (const [options, expected] of [
          [{ deliveryActions: true }, false],
          [{ deliveryEditTokens: true }, false],
          [{ deliveryActions: true, deliveryEditTokens: true }, true],
        ] as const)
          expect(
            pairedComputerScopeCapabilities(localCaps, {
              composer: true,
              ...options,
            }).chatDeliveryEditTokens,
          ).toBe(expected);
        expect(PAIRED_TOKENED_DELIVERY_ROW_ACTIONS.has('save-draft')).toBe(
          true,
        );
      });

      it("carries a row's valid session token here and sends a session's write under deliveryEditTokens", async () => {
        const [first] = LEDGER.rows;
        const { fake, key } = await openDelivery(
          WITH_TOKENS,
          (commandId) => ({ commandId, revision: 4, outcome: 'applied' }),
          {
            ...LEDGER,
            rows: [
              { ...first, state: 'editing', draft: 'Draft', editToken: TOKEN },
              {
                id: 'row-3',
                revision: 1,
                createdAt: 1_700_000_000_003,
                state: 'cancelled',
                text: 'Another',
                settingsKey: '',
                payload: request('row-3'),
                attempts: [],
                // Malformed: no session, and the row still shows.
                editToken: 'not-a-token',
              },
            ],
          },
        );
        const rows =
          useChatStore.getState().worktreeChats[key]?.tabs[0]?.inputDelivery
            ?.rows;
        expect(rows?.map((row) => [row.id, row.editToken])).toEqual([
          ['row-1', TOKEN],
          ['row-3', undefined],
        ]);
        await runPairedQueueAction(scope, target.chatId, saveDraft, true);
        expect(
          fake.invokes
            .filter((call) => call.channel === 'chat:command')
            .map((call) => call.args[0]),
        ).toEqual([
          expect.objectContaining({
            command: {
              type: 'chat.input_delivery_action',
              chatId: 'chat-1',
              rowId: 'row-1',
              rowRevision: 3,
              action: 'save-draft',
              text: 'Typed here',
              editToken: TOKEN,
            },
          }),
        ]);
      });

      it("sends no session's write to a computer that doesn't announce deliveryEditTokens", async () => {
        const { fake } = await openDelivery(WITH_DELIVERY, () => undefined);
        await expect(
          runPairedQueueAction(scope, target.chatId, saveDraft, true),
        ).rejects.toThrow();
        expect(fake.invokes.map((call) => call.channel)).not.toContain(
          'chat:command',
        );
      });

      it('autosaves within its own session, and a reopen there ends it: no draft, and Save holds its base untokened', async () => {
        jest.useFakeTimers();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        const sent: { revision: number; token?: string; action: string }[] = [];
        const onAction = jest.fn(
          (
            row: ChatInputDeliveryView,
            action: ChatInputDeliveryAction,
          ): Promise<void> => {
            sent.push({
              revision: row.revision,
              action,
              ...(row.editToken !== undefined ? { token: row.editToken } : {}),
            });
            return Promise.resolve();
          },
        );
        const view = (
          state: 'cancelled' | 'editing',
          revision: number,
          editToken?: string,
        ): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state,
                text: 'Sent there',
                attachmentCount: 0,
                canWithdraw: false,
                // That computer's own session on a cancelled row is shown
                // too; it never crosses back.
                editToken: editToken ?? TOKEN,
              },
            ],
            onAction,
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        const type = (text: string): void => {
          const editor = container.querySelector(
            '[data-testid="input-delivery-editor"]',
          );
          if (!(editor instanceof HTMLTextAreaElement))
            throw new Error('The delivery editor is not a text area');
          act(() => {
            Reflect.set(HTMLTextAreaElement.prototype, 'value', text, editor);
            editor.dispatchEvent(new Event('input', { bubbles: true }));
          });
        };
        const press = async (label: string): Promise<void> => {
          const button = Array.from(container.querySelectorAll('button')).find(
            (candidate) => candidate.textContent?.trim() === label,
          );
          await act(async () => {
            button?.click();
            await Promise.resolve();
          });
        };
        try {
          act(() => root.render(view('cancelled', 2)));
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
          const mine = sent[0]?.token;
          expect(sent.map((call) => [call.revision, call.action])).toEqual([
            [2, 'edit'],
          ]);
          // A token minted here, never the one that computer showed.
          expect(typeof mine).toBe('string');
          expect(mine).not.toBe(TOKEN);
          // Its own session: typing saves the draft with the token.
          act(() => root.render(view('editing', 3, mine)));
          type('Edited here');
          await act(async () => {
            jest.advanceTimersByTime(300);
            await Promise.resolve();
          });
          expect(sent.at(-1)).toEqual({
            revision: 3,
            action: 'save-draft',
            token: mine,
          });
          // That computer reopened the row: no session here, no draft.
          act(() => root.render(view('editing', 4, TOKEN)));
          type('Edited here again');
          await act(async () => {
            jest.advanceTimersByTime(1_000);
            await Promise.resolve();
          });
          expect(sent.map((call) => call.action)).toEqual([
            'edit',
            'save-draft',
          ]);
          // Save goes untokened at the text's base, so that computer refuses
          // it as stale rather than replacing its editor's draft.
          await press('Save');
          expect(sent.at(-1)).toEqual({ revision: 3, action: 'save' });
        } finally {
          act(() => root.unmount());
          container.remove();
          jest.useRealTimers();
        }
      });

      it("keeps its session through an Edit that computer didn't confirm, so the row decides", async () => {
        jest.useFakeTimers();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        const sent: { revision: number; action: string; token?: string }[] = [];
        const onAction = jest.fn(
          (
            row: ChatInputDeliveryView,
            action: ChatInputDeliveryAction,
          ): Promise<void> => {
            sent.push({
              revision: row.revision,
              action,
              ...(row.editToken !== undefined ? { token: row.editToken } : {}),
            });
            return action === 'edit'
              ? Promise.reject(
                  new InputDeliveryRefusal("Didn't confirm", 'unconfirmed'),
                )
              : Promise.resolve();
          },
        );
        const view = (revision: number, editToken?: string): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                attachmentCount: 0,
                canWithdraw: false,
                ...(editToken !== undefined ? { editToken } : {}),
              },
            ],
            onAction,
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        try {
          act(() => root.render(view(2)));
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
          const mine = sent[0]?.token;
          expect(typeof mine).toBe('string');
          // That computer did open it under this session.
          act(() => root.render(view(3, mine)));
          const editor = container.querySelector(
            '[data-testid="input-delivery-editor"]',
          );
          if (!(editor instanceof HTMLTextAreaElement))
            throw new Error('The delivery editor is not a text area');
          act(() => {
            Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Mine', editor);
            editor.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await act(async () => {
            jest.advanceTimersByTime(300);
            await Promise.resolve();
          });
          expect(sent.at(-1)).toEqual({
            revision: 3,
            action: 'save-draft',
            token: mine,
          });
        } finally {
          act(() => root.unmount());
          container.remove();
          jest.useRealTimers();
        }
      });

      it("keeps an unconfirmed Edit's session through a retried Edit that computer refused (CAN-8910)", async () => {
        jest.useFakeTimers();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        const sent: { revision: number; action: string; token?: string }[] = [];
        let edits = 0;
        const onAction = jest.fn(
          (
            row: ChatInputDeliveryView,
            action: ChatInputDeliveryAction,
          ): Promise<void> => {
            sent.push({
              revision: row.revision,
              action,
              ...(row.editToken !== undefined ? { token: row.editToken } : {}),
            });
            if (action !== 'edit') return Promise.resolve();
            edits += 1;
            // The first Edit isn't confirmed; the retry is refused outright.
            return Promise.reject(
              edits === 1
                ? new InputDeliveryRefusal("Didn't confirm", 'unconfirmed')
                : new Error('The message changed.'),
            );
          },
        );
        const view = (revision: number, editToken?: string): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                attachmentCount: 0,
                canWithdraw: false,
                ...(editToken !== undefined ? { editToken } : {}),
              },
            ],
            onAction,
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        const pressEdit = async (): Promise<void> => {
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
        };
        try {
          act(() => root.render(view(2)));
          await pressEdit();
          await pressEdit();
          const [first, retry] = sent;
          expect(first?.action).toBe('edit');
          expect(retry?.action).toBe('edit');
          expect(retry?.token).not.toBe(first?.token);
          // That computer had applied the first Edit after all.
          act(() => root.render(view(3, first?.token)));
          const editor = container.querySelector(
            '[data-testid="input-delivery-editor"]',
          );
          if (!(editor instanceof HTMLTextAreaElement))
            throw new Error('The delivery editor is not a text area');
          act(() => {
            Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Mine', editor);
            editor.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await act(async () => {
            jest.advanceTimersByTime(300);
            await Promise.resolve();
          });
          expect(sent.at(-1)).toEqual({
            revision: 3,
            action: 'save-draft',
            token: first?.token,
          });
        } finally {
          act(() => root.unmount());
          container.remove();
          jest.useRealTimers();
        }
      });

      it('leaves focus where the user moved it during a refused retry when that computer confirms the earlier Edit late (CAN-8910)', async () => {
        const container = document.createElement('div');
        const elsewhere = document.createElement('input');
        document.body.append(container, elsewhere);
        const root: Root = createRoot(container);
        const tokens: (string | undefined)[] = [];
        let refuseRetry: (error: Error) => void = () => undefined;
        const view = (revision: number, editToken?: string): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                attachmentCount: 0,
                canWithdraw: false,
                ...(editToken !== undefined ? { editToken } : {}),
              },
            ],
            onAction: (row, action) => {
              if (action !== 'edit') return Promise.resolve();
              tokens.push(row.editToken);
              return tokens.length === 1
                ? Promise.reject(
                    new InputDeliveryRefusal("Didn't confirm", 'unconfirmed'),
                  )
                : new Promise<void>((_resolve, reject) => {
                    refuseRetry = reject;
                  });
            },
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        const pressEdit = async (): Promise<void> => {
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
        };
        try {
          act(() => root.render(view(2)));
          await pressEdit();
          await pressEdit();
          // The user moves on while the retry is pending; it's then refused.
          act(() => elsewhere.focus());
          await act(async () => {
            refuseRetry(new Error('The message changed.'));
            await Promise.resolve();
          });
          // That computer had applied the first Edit, and says so late.
          act(() => root.render(view(3, tokens[0])));
          expect(document.activeElement).toBe(elsewhere);
        } finally {
          act(() => root.unmount());
          container.remove();
          elsewhere.remove();
        }
      });

      it('sends nothing on its own after a stale Save: only pressing Save again replaces the newer draft', async () => {
        jest.useFakeTimers();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        const sent: { revision: number; action: string; text?: string }[] = [];
        const onAction = jest.fn(
          (
            row: ChatInputDeliveryView,
            action: ChatInputDeliveryAction,
            text?: string,
          ): Promise<void> => {
            sent.push({
              revision: row.revision,
              action,
              ...(text !== undefined ? { text } : {}),
            });
            return action === 'save' &&
              sent.filter((call) => call.action === 'save').length === 1
              ? Promise.reject(new InputDeliveryRefusal('Changed', 'stale'))
              : Promise.resolve();
          },
        );
        let mine: string | undefined;
        const view = (revision: number, draft?: string): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                ...(draft !== undefined ? { draft } : {}),
                attachmentCount: 0,
                canWithdraw: false,
                ...(mine !== undefined && revision > 2
                  ? { editToken: mine }
                  : {}),
              },
            ],
            onAction: (row, action, text) => {
              if (action === 'edit') mine = row.editToken;
              return onAction(row, action, text);
            },
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        const advance = async (ms: number): Promise<void> => {
          await act(async () => {
            jest.advanceTimersByTime(ms);
            await Promise.resolve();
          });
        };
        const type = async (text: string): Promise<void> => {
          const editor = container.querySelector(
            '[data-testid="input-delivery-editor"]',
          );
          if (!(editor instanceof HTMLTextAreaElement))
            throw new Error('The delivery editor is not a text area');
          act(() => {
            Reflect.set(HTMLTextAreaElement.prototype, 'value', text, editor);
            editor.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await advance(300);
        };
        const pressSave = async (): Promise<void> => {
          const save = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent?.trim() === 'Save',
          );
          await act(async () => {
            save?.click();
            await Promise.resolve();
          });
        };
        try {
          act(() => root.render(view(2)));
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
          act(() => root.render(view(3)));
          await type('Mine');
          act(() => root.render(view(4, 'Mine')));
          // That computer's own newer draft, in this session.
          act(() => root.render(view(5, 'Typed there')));
          await type('Mine, more');
          await pressSave();
          expect(sent.at(-1)).toMatchObject({ revision: 4, action: 'save' });
          // Refused as stale: nothing goes out until Save is pressed again.
          await advance(2_000);
          expect(sent.at(-1)).toMatchObject({ revision: 4, action: 'save' });
          await pressSave();
          expect(sent.at(-1)).toMatchObject({
            revision: 5,
            action: 'save',
            text: 'Mine, more',
          });
        } finally {
          act(() => root.unmount());
          container.remove();
          jest.useRealTimers();
        }
      });

      it('leaves focus where the user moved it while an Edit that computer did not confirm was pending', async () => {
        const container = document.createElement('div');
        const elsewhere = document.createElement('input');
        document.body.append(container, elsewhere);
        const root: Root = createRoot(container);
        let mine: string | undefined;
        const view = (revision: number): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                attachmentCount: 0,
                canWithdraw: false,
                ...(mine !== undefined && revision > 2
                  ? { editToken: mine }
                  : {}),
              },
            ],
            onAction: (row, action) => {
              if (action === 'edit') mine = row.editToken;
              return action === 'edit'
                ? Promise.reject(
                    new InputDeliveryRefusal("Didn't confirm", 'unconfirmed'),
                  )
                : Promise.resolve();
            },
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        try {
          act(() => root.render(view(2)));
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
          act(() => elsewhere.focus());
          // That computer did open it under this session, late.
          act(() => root.render(view(3)));
          expect(document.activeElement).toBe(elsewhere);
        } finally {
          act(() => root.unmount());
          container.remove();
          elsewhere.remove();
        }
      });

      it('never sends text typed here over a newer draft saved there within its session: drafts pause and Save holds its base', async () => {
        jest.useFakeTimers();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        const sent: {
          revision: number;
          action: string;
          text?: string;
          token?: string;
        }[] = [];
        const onAction = jest.fn(
          (
            row: ChatInputDeliveryView,
            action: ChatInputDeliveryAction,
            text?: string,
          ): Promise<void> => {
            sent.push({
              revision: row.revision,
              action,
              ...(text !== undefined ? { text } : {}),
              ...(row.editToken !== undefined ? { token: row.editToken } : {}),
            });
            return Promise.resolve();
          },
        );
        const view = (
          revision: number,
          editToken: string | undefined,
          draft?: string,
        ): JSX.Element =>
          createElement(InputDeliveryList, {
            rows: [
              {
                id: 'row-1',
                revision,
                state: revision === 2 ? 'cancelled' : 'editing',
                text: 'Sent there',
                ...(draft !== undefined ? { draft } : {}),
                attachmentCount: 0,
                canWithdraw: false,
                ...(editToken !== undefined ? { editToken } : {}),
              },
            ],
            onAction,
            actions: PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
            requireLocalEdit: true,
            editTokens: true,
          });
        const type = async (text: string): Promise<void> => {
          const editor = container.querySelector(
            '[data-testid="input-delivery-editor"]',
          );
          if (!(editor instanceof HTMLTextAreaElement))
            throw new Error('The delivery editor is not a text area');
          act(() => {
            Reflect.set(HTMLTextAreaElement.prototype, 'value', text, editor);
            editor.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await act(async () => {
            jest.advanceTimersByTime(300);
            await Promise.resolve();
          });
        };
        try {
          act(() => root.render(view(2, undefined)));
          await act(async () => {
            container
              .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
              ?.click();
            await Promise.resolve();
          });
          const mine = sent[0]?.token;
          act(() => root.render(view(3, mine)));
          await type('Mine');
          expect(sent.at(-1)).toEqual({
            revision: 3,
            action: 'save-draft',
            text: 'Mine',
            token: mine,
          });
          // That computer shows its own saved draft: the next goes on from it.
          act(() => root.render(view(4, mine, 'Mine')));
          await type('Mine, more');
          expect(sent.at(-1)).toEqual({
            revision: 4,
            action: 'save-draft',
            text: 'Mine, more',
            token: mine,
          });
          act(() => root.render(view(5, mine, 'Mine, more')));
          // A newer draft typed there in the same session: nothing typed here
          // is sent over it.
          act(() => root.render(view(6, mine, 'Typed there')));
          await type('Mine, and more');
          expect(sent.map((call) => call.action)).toEqual([
            'edit',
            'save-draft',
            'save-draft',
          ]);
          // Save goes at its base, so that computer refuses it as stale.
          const save = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent?.trim() === 'Save',
          );
          await act(async () => {
            save?.click();
            await Promise.resolve();
          });
          expect(sent.at(-1)).toMatchObject({ revision: 5, action: 'save' });
        } finally {
          act(() => root.unmount());
          container.remove();
          jest.useRealTimers();
        }
      });
    });
  });
});

describe('Paired chat recovery after reconnect and Remote Control (CAN-7949)', () => {
  const key = `${qMac('proj-1')}/${qMac('wt-1')}`;

  afterEach(async () => {
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    closePairedComputerChats();
    clearPairedComputerConnectionState();
    clearPairedComputerModelCatalog();
    await setOneWindowSwitchForTest(false, undefined);
    useRemoteControlStore.setState({
      hydrated: false,
      state: defaultRemoteControlState(),
    });
    useChatStore.setState({
      pendingApprovals: {},
      pendingQuestions: {},
      worktreeChats: {},
    });
  });

  /** A paired computer whose first `failures` snapshot reads fail. */
  function failingFirstSnapshot(failures: number): {
    readonly fake: FakePairedComputersApi;
    readonly reads: () => number;
  } {
    let reads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return reads <= failures
            ? Promise.reject(new Error('transient tunnel error'))
            : makeWireSnapshot({ revision: 2 });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    return { fake, reads: (): number => reads };
  }

  it('keeps a stale tab stale when a same-revision full snapshot keeps its cached turn rows, so catch-up reloads them first', () => {
    const cached = [makeMessage('m-1', 'user', 'First')];
    const previous = {
      id: qMac('chat-1'),
      messages: cached,
      transcriptLoaded: true,
      transcriptStale: true,
      transcript: { transcriptRevision: 4 },
      transcriptWindow: {
        view: 'turns',
        turns: [],
        messageOrdinals: {},
        totalMessages: 1,
        transcriptRevision: 4,
      },
    } as unknown as ChatTab;
    const full = (transcriptRevision: number): ChatTab =>
      ({
        id: qMac('chat-1'),
        messages: [
          makeMessage('m-1', 'user', 'First'),
          makeMessage('m-2', 'assistant', 'Missed while offline'),
        ],
        transcriptLoaded: true,
        transcript: { transcriptRevision },
      }) as unknown as ChatTab;
    const same = preserveRendererOnlyTabFields(previous, full(4));
    expect(same.messages).toBe(cached);
    expect(same.transcriptStale).toBe(true);
    // Control: a newer revision installs the snapshot's rows and is fresh.
    const newer = preserveRendererOnlyTabFields(previous, full(5));
    expect(newer.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);
    expect(newer.transcriptStale).toBeUndefined();
  });

  it('loads a paired chat opened while Remote Control is off once Remote Control is turned back on', async () => {
    const { fake, reads } = failingFirstSnapshot(0);
    const hold = jest
      .spyOn(fake.api, 'hold')
      .mockRejectedValueOnce(new Error('Remote Control is off'));
    await setOneWindowSwitchForTest(true, fake.api);
    useRemoteControlStore.getState().setState({
      ...defaultRemoteControlState(),
      available: true,
      signedIn: true,
      relayStatus: 'stopped',
    });
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    expect(useChatStore.getState().chatStateSync[key]?.phase).toBe(
      'refresh_error',
    );
    expect(reads()).toBe(0);
    await act(async () => {
      useRemoteControlStore.getState().setState({
        ...defaultRemoteControlState(),
        available: true,
        signedIn: true,
        relayStatus: 'connected',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(hold).toHaveBeenCalledTimes(2);
    expect(reads()).toBe(1);
    expect(useChatStore.getState().chatStateSync[key]?.phase).toBe('live');
    hold.mockRestore();
  });

  it('loads an open paired chat whose first snapshot failed once its computer reconnects, with no manual Retry', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    expect(useChatStore.getState().chatStateSync[key]?.phase).toBe(
      'refresh_error',
    );
    // The failed open scope keeps the hold, so the reconnect reaches it.
    expect(fake.released).toEqual([]);
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads()).toBe(2);
    expect(useChatStore.getState().chatStateSync[key]?.phase).toBe('live');
  });

  it('stops retrying a paired chat whose first snapshot failed once its view closes, and releases the idle hold', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    expect(fake.released).toEqual([MAC]);
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads()).toBe(1);
    expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();
  });

  async function reconnect(fake: FakePairedComputersApi): Promise<void> {
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }

  it('does not keep a loaded paired chat for retry after a failed confirmation read, so closing it releases the hold and a reconnect does not reload it (review of #11053)', async () => {
    let reads = 0;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return reads === 2
            ? Promise.reject(new Error('transient tunnel error'))
            : makeWireSnapshot({ revision: 2 });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('installed');
    // A turn confirmation reads the same scope and fails.
    await expect(
      pairedComputerChatBackend().chat.getState({
        projectId: qMac('proj-1'),
        worktreeId: qMac('wt-1'),
      }),
    ).rejects.toThrow('transient tunnel error');
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    expect(fake.released).toEqual([MAC]);
    await reconnect(fake);
    expect(reads).toBe(2);
    expect(useChatStore.getState().chatStateSync[key]).toBeUndefined();
  });

  it('keeps nothing for a first snapshot read that fails after its view closed, so Remote Control coming back does not reload it (review of #11053)', async () => {
    let reads = 0;
    let failRead: (error: Error) => void = () => undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return reads === 1
            ? new Promise((_resolve, reject) => {
                failRead = reject;
              })
            : makeWireSnapshot({ revision: 2 });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    const hydrated = useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reads).toBe(1);
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    failRead(new Error('transient tunnel error'));
    await hydrated;
    expect(fake.released).toEqual([MAC]);
    const holds = fake.held.length;
    await act(async () => {
      useRemoteControlStore.getState().setState({
        ...defaultRemoteControlState(),
        available: true,
        signedIn: true,
        relayStatus: 'stopped',
      });
      useRemoteControlStore.getState().setState({
        ...defaultRemoteControlState(),
        available: true,
        signedIn: true,
        relayStatus: 'connected',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.held.length).toBe(holds);
    expect(reads).toBe(1);
  });

  it('forgets a failed paired chat whose sync status is dropped in a phase other than refresh_error, and releases the idle hold (review of #11053)', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    expect(fake.released).toEqual([]);
    act(() => {
      useChatStore.setState((state) => ({
        chatStateSync: {
          ...state.chatStateSync,
          [key]: { phase: 'live', revision: 2 },
        },
      }));
    });
    act(() => {
      useChatStore.setState((state) => {
        const { [key]: dropped, ...rest } = state.chatStateSync;
        return dropped === undefined ? state : { chatStateSync: rest };
      });
    });
    expect(fake.released).toEqual([MAC]);
    await reconnect(fake);
    expect(reads()).toBe(1);
  });

  it('releases the idle hold once a reconnect recovery ends during which the last failed paired chat closed (review of #11053)', async () => {
    let reads = 0;
    let holdScopes = false;
    let finishScopes: () => void = () => undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel) => {
        if (channel === 'chat:get-state') {
          reads += 1;
          return reads === 1
            ? Promise.reject(new Error('transient tunnel error'))
            : makeWireSnapshot({ revision: 2 });
        }
        if (channel === 'chat:set-state-scopes' && holdScopes) {
          holdScopes = false;
          return new Promise<void>((resolve) => {
            finishScopes = resolve;
          });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    expect(fake.released).toEqual([]);
    holdScopes = true;
    await act(async () => {
      fake.emitState(MAC, { status: 'connecting' });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    expect(fake.released).toEqual([]);
    await act(async () => {
      finishScopes();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.released).toEqual([MAC]);
    expect(reads).toBe(1);
  });

  async function endSession(fake: FakePairedComputersApi): Promise<void> {
    await act(async () => {
      fake.emitState(MAC, {
        status: 'unavailable',
        reason: 'ended',
        message: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function setRelayStatus(
    relayStatus: 'stopped' | 'connecting' | 'connected',
  ): void {
    useRemoteControlStore.getState().setState({
      ...defaultRemoteControlState(),
      available: true,
      signedIn: true,
      relayStatus,
    });
  }

  it('does not hold an ended paired computer again for a failed chat when Remote Control is turned back on, so its holds and releases stay balanced (review of #11053, round 2)', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await endSession(fake);
    expect(fake.released).toEqual([MAC]);
    const holds = fake.held.length;
    await act(async () => {
      setRelayStatus('stopped');
      setRelayStatus('connected');
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.held).toHaveLength(holds);
    expect(fake.held).toHaveLength(fake.released.length);
    expect(reads()).toBe(1);
  });

  it('does not hold or read an ended paired computer again for a failed chat when the relay reconnects (review of #11053, round 2)', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await endSession(fake);
    expect(fake.released).toEqual([MAC]);
    const holds = fake.held.length;
    await act(async () => {
      setRelayStatus('connecting');
      setRelayStatus('connected');
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.held).toHaveLength(holds);
    expect(reads()).toBe(1);
  });

  it('keeps an ended paired computer closed after a refused Reconnect for a chat whose first load failed, until the person clicks again (CAN-8757)', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await endSession(fake);
    const holds = fake.held.length;
    const readsBefore = reads();
    // What Reconnect does: reopen, then read the scope again.
    const reconnect = async (): Promise<void> => {
      await act(async () => {
        reopenPairedSession(qMac('proj-1'));
        useChatStore
          .getState()
          .retryChatStateRefresh(qMac('proj-1'), qMac('wt-1'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    };
    // The person clicks Reconnect, and that hold is refused.
    const hold = jest
      .spyOn(fake.api, 'hold')
      .mockRejectedValueOnce(new Error('Remote Control is off.'));
    try {
      await reconnect();
    } finally {
      hold.mockRestore();
    }
    // The condition clears and the relay comes back: nothing holds or reads
    // that computer again on its own.
    await act(async () => {
      setRelayStatus('connecting');
      setRelayStatus('connected');
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.held).toHaveLength(holds);
    expect(reads()).toBe(readsBefore);
    // The person clicks Reconnect again, and that computer takes the new
    // session: it reads the chat.
    fake.emitState(MAC, CONNECTED_FULL);
    await reconnect();
    expect(fake.held.length).toBeGreaterThan(holds);
    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it("reads nothing when the assistant retries a chat whose refused Reconnect kept its computer ended, since only the person's click reopens it (CAN-8757)", async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await endSession(fake);
    // The person clicks Reconnect, and that hold is refused.
    const hold = jest
      .spyOn(fake.api, 'hold')
      .mockRejectedValueOnce(new Error('Remote Control is off.'));
    try {
      await act(async () => {
        reopenPairedSession(qMac('proj-1'));
        useChatStore
          .getState()
          .retryChatStateRefresh(qMac('proj-1'), qMac('wt-1'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    } finally {
      hold.mockRestore();
    }
    const holds = fake.held.length;
    const readsBefore = reads();
    // The assistant retries the failed refresh, and that computer would
    // take a session: nothing holds or reads it.
    fake.emitState(MAC, CONNECTED_FULL);
    let retried: { readonly ok: boolean } | undefined;
    await act(async () => {
      retried = await dispatchAppAction({
        requestId: 'retry-refused-reconnect',
        source: 'assistant',
        action: {
          type: 'worktree-chat.retry_state_refresh',
          projectId: qMac('proj-1'),
          worktreeId: qMac('wt-1'),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(retried?.ok).toBe(true);
    expect(fake.held).toHaveLength(holds);
    expect(reads()).toBe(readsBefore);
  });

  it("forgets an unpaired computer's ended session, even when a pending Reconnect is refused after the unpair, so pairing it again and opening the chat reads it (CAN-8757)", async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    const macHost = {
      deviceId: MAC,
      name: 'Mac',
      platform: 'darwin' as const,
      pairedAt: '2026-11-26T00:00:00.000Z',
      online: true,
      connection: 'connected' as const,
      error: null,
      ended: false,
      update: null,
    };
    const paired = (hosts: (typeof macHost)[]): void => {
      act(() => {
        useRemoteControlStore.getState().setState({
          ...defaultRemoteControlState(),
          available: true,
          signedIn: true,
          relayStatus: 'connected',
          hosts,
        });
      });
    };
    paired([macHost]);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await endSession(fake);
    // The person clicks Reconnect; its hold is still pending when the
    // person unpairs that computer, and is refused after.
    let refuse: (error: Error) => void = () => undefined;
    const hold = jest.spyOn(fake.api, 'hold').mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    try {
      await act(async () => {
        reopenPairedSession(qMac('proj-1'));
        useChatStore
          .getState()
          .retryChatStateRefresh(qMac('proj-1'), qMac('wt-1'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(hold).toHaveBeenCalledTimes(1);
      paired([]);
      await act(async () => {
        refuse(new Error('Remote Control is off.'));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    } finally {
      hold.mockRestore();
    }
    // The person pairs it again and opens the chat: it holds and reads.
    paired([macHost]);
    fake.emitState(MAC, CONNECTED_FULL);
    const holds = fake.held.length;
    const readsBefore = reads();
    await act(async () => {
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    });
    expect(fake.held.length).toBeGreaterThan(holds);
    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it('still reloads a paired chat whose first snapshot failed when its computer goes offline and comes back, since only an ended session drops it (review of #11053, round 2)', async () => {
    const { fake, reads } = failingFirstSnapshot(1);
    await setOneWindowSwitchForTest(true, fake.api);
    expect(
      await useChatStore
        .getState()
        .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1')),
    ).toBe('failed');
    await act(async () => {
      fake.emitState(MAC, {
        status: 'unavailable',
        reason: 'offline',
        message: null,
      });
      fake.emitState(MAC, CONNECTED_FULL);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads()).toBe(2);
    expect(useChatStore.getState().chatStateSync[key]?.phase).toBe('live');
  });

  /**
   * A paired computer whose first proj-1 snapshot read waits until the test
   * fails it. proj-2 reads load, and are not counted.
   */
  function pendingFirstSnapshot(): {
    readonly fake: FakePairedComputersApi;
    readonly reads: () => number;
    readonly failRead: () => void;
  } {
    let reads = 0;
    let rejectRead: (error: Error) => void = () => undefined;
    const fake = makeFakePairedComputersApi({
      onInvoke: (_deviceId, channel, args) => {
        if (channel === 'chat:get-state') {
          if (JSON.stringify(args).includes('proj-2')) {
            return {
              ...makeWireSnapshot({ revision: 2 }),
              projectId: 'proj-2',
              worktreeId: 'wt-2',
            };
          }
          reads += 1;
          return reads === 1
            ? new Promise((_resolve, reject) => {
                rejectRead = reject;
              })
            : makeWireSnapshot({ revision: 2 });
        }
        if (channel === 'model-registry:get') return REMOTE_MODEL_SNAPSHOT;
        if (channel === 'approval:pending-requests') return [];
        return undefined;
      },
    });
    return {
      fake,
      reads: (): number => reads,
      failRead: (): void => rejectRead(new Error('transient tunnel error')),
    };
  }

  /** Opens proj-2 on the computer, a new session, then closes it. */
  async function openAndCloseOtherChat(
    fake: FakePairedComputersApi,
  ): Promise<void> {
    fake.emitState(MAC, CONNECTED_FULL);
    await useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-2'), qMac('wt-2'));
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-2'), qMac('wt-2'));
  }

  it('keeps nothing for a first snapshot read that fails after its paired computer ended, so Remote Control and the relay coming back do not hold it again (review of #11053, round 3)', async () => {
    const { fake, reads, failRead } = pendingFirstSnapshot();
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    const hydrated = useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reads()).toBe(1);
    await endSession(fake);
    failRead();
    await hydrated;
    const holds = fake.held.length;
    await act(async () => {
      setRelayStatus('stopped');
      setRelayStatus('connected');
      setRelayStatus('connecting');
      setRelayStatus('connected');
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fake.held).toHaveLength(holds);
    expect(fake.held).toHaveLength(fake.released.length);
    // Nothing was kept for the failed read, so no hold outlives a later chat.
    await openAndCloseOtherChat(fake);
    await reconnect(fake);
    expect(fake.held).toHaveLength(fake.released.length);
    expect(reads()).toBe(1);
  });

  it('keeps nothing for a first snapshot read that fails after its paired computer ended and a new hold began (review of #11053, round 3)', async () => {
    const { fake, reads, failRead } = pendingFirstSnapshot();
    await setOneWindowSwitchForTest(true, fake.api);
    setRelayStatus('connected');
    const hydrated = useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-1'), qMac('wt-1'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reads()).toBe(1);
    await endSession(fake);
    fake.emitState(MAC, CONNECTED_FULL);
    const other = useChatStore
      .getState()
      .hydrateChatScopeRevisioned(qMac('proj-2'), qMac('wt-2'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    failRead();
    await hydrated;
    await other;
    useChatStore
      .getState()
      .releaseChatScopeRevisioned(qMac('proj-2'), qMac('wt-2'));
    await reconnect(fake);
    expect(fake.held).toHaveLength(fake.released.length);
    expect(reads()).toBe(1);
  });
});
