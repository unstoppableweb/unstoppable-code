'use client';

import { WorktreeActivityProvider } from '@canopy/ui-app';
import { ActivityActionRow } from '@canopy/ui-shared/components';
import { LaunchIcon } from '@canopy/ui-shared/icons';
import {
  StopIcon,
  FilesIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { RemoteControlMobileTopBar } from './remote-control-mobile-top-bar';
import { WebSlackConnectionSlotProvider } from './web-slack-connection-slot';

import { applyNewTaskModelHarness } from '@/lib/remote-control/new-task-model-setup';
import {
  FILES_ONLY_CHAT_MESSAGE,
  offersFilesOnly,
} from '@/lib/remote-control/files-only-computer';
import { AutoDeleteAttentionPanel } from '@canopy/ui-app/auto-delete-attention';

import {
  CanopyProxyAccountRecoveryProvider,
  DialogModal,
  CopyDetailsButton,
  Notice,
  NoticeButton,
  PageColumn,
} from '@canopy/ui-shared/components';

import { buildRemoteControlWorktreeCreateCommand } from '@/lib/remote-control/state-mutation-service';
import {
  keepSessionCodeSelections,
  readWorktreeCodeSelections,
  renamedFileSelection,
  setWorktreeCodeSelection,
  useWorktreeCodeSelections,
} from '@/lib/remote-control/worktree-code-selections';

import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { waitForSharedMultiRepoDestination } from './shared-multi-repo-destination';
const OrgSharedMultiRepoSetup = dynamic(() =>
  import('@canopy/ui-app/org-project-catalog').then(
    (module) => module.OrgSharedMultiRepoSetup,
  ),
);

import {
  CHAT_UNIT_LABEL,
  defaultCoworkWorkspaceIdForContext,
} from '@canopy/protocol/ui-labels';
import { chatTabLabel } from '@canopy/protocol';
import { worktreeNameFromId } from '@canopy/protocol/worktree-branch-names';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  useChatAttentionAlerts,
  type SubscribeChatAttention,
} from './notifications/use-chat-attention-alerts';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { RemoteControlWorkspaceFilesPanel } from './remote-control-workspace-files-section';
import { workspaceFilesSurfaceEnabled } from '@/lib/cloud-client/cloud-workspace-files';
import {
  cloudWorkspaceFilesRootId,
  cloudWorkspaceFileRelativePath,
} from '@canopy/protocol/cloud-session';
import { bindCloudSubmissionTiming } from '@/lib/cloud-client/cloud-turn-latency';
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import type { SharedMultiRepoCreationStatus } from '@canopy/protocol/org-projects';
import type {
  BotModeRead,
  BotSchedulesRead,
  BotTriggersRead,
  CanopyCapabilities,
  CanopyClient,
  WorktreeCreateOptions,
  WorktreeCreateResult,
} from '@canopy/app-core';
import type {
  RemoteControlChatFileReference,
  RemoteControlConnectionStatus,
  RemoteControlScriptDescriptor,
  RemoteControlScriptRunProjection,
} from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_SYNTHETIC_BRANCH,
  cloudExternalIdOf,
  cloudWorkspaceLocalId,
  toCloudChatLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { CHAT_UNAVAILABLE_MESSAGE, chatRoutePath } from '@/lib/chat-route';
import {
  isCloudLocalId,
  type WorkspacesCanopyClient,
} from '@/lib/canopy-client/workspaces-canopy-client';
import {
  isDirectRowId,
  narrowSidebarCapabilities,
  NO_ROW_TARGET,
  type SidebarHostState,
} from './sidebar/narrow-capabilities';
import { isCloudRepositoryWorkspaceType } from '@/lib/canopy-client/cloud-repository-workspace-type';
import type { PendingStandaloneSend } from '@/lib/remote-control/first-turn-header';
import {
  NewTaskAttachmentStager,
  RetryableNewTaskDeliveryError,
} from '@/lib/remote-control/new-task-attachment-stager';
import {
  projectWorktreeCreationFailure,
  type PendingWorktreeCreation,
} from '@/lib/remote-control/pending-worktree-creation';
import {
  REMOTE_CONTROL_CAPABILITY_APP_ADVISOR,
  REMOTE_CONTROL_CAPABILITY_CHAT_MARK_READ,
  REMOTE_CONTROL_CAPABILITY_CHAT_SET_UNREAD,
  REMOTE_CONTROL_CAPABILITY_WORKTREE_ACTIONS_SCOPE,
  REMOTE_CONTROL_CAPABILITY_WORKTREE_CHAT_SUMMARIES_SCOPE,
} from '@canopy/protocol/remote-control/shell';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  AgentSentSenderOpenerProvider,
  type AgentSentSenderOpener,
} from '@canopy/ui-shared';
import {
  MoreRow,
  ConnectionStatusStrip,
  MobileTopBarButton,
  ProjectAvatarBadge,
  ResizeRailIndicator,
  Sheet,
  useIsMobile,
  useIsPhone,
} from '@canopy/ui-shared/components';
import {
  Menu,
  PlusIcon,
  SidebarHiddenRightWideIcon as AppCatalogSidebarHiddenRightWideIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useDelayedFlag } from '@canopy/ui-shared/lib';
import type { SuggestedPrompt } from './suggestedPrompts';
import { RemoteControlAppAdvisorConnectPrompt } from './remote-control-app-advisor-connect-prompt';
import { RemoteControlAppAdvisorOverlay } from './remote-control-app-advisor-overlay';
import type { SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import { useRemoteControlSidebarItemGroups } from './use-remote-control-sidebar-item-groups';
import { useRemoteControlOrgProjectCatalog } from './org-project-catalog-context';
import { RemoteControlAppAdvisorNav } from './remote-control-app-advisor-nav';
import {
  LEGACY_WORK_ENTRY_ID,
  selectAppAdvisorChatSummaries,
  selectAppAdvisorWorkEntries,
} from './remote-control-app-advisor-chat';
import { IDLE_WORKSPACE_ITEMS } from './use-remote-control-workspace-items';
import { RemoteControlStandaloneWorkspacePanel } from './remote-control-standalone-workspace-panel';
import { RemoteControlFileExplorerPanel } from './panels/remote-control-file-explorer-panel';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import { RemoteControlChatView } from './remote-control-chat-view';
import {
  WORKTREE_CREATE_PENDING_MESSAGE,
  WorktreeCreateAlreadyInFlightError,
  WorktreeCreatePendingError,
} from './new-task-create-errors';
import {
  RemoteControlNewTaskView,
  type NewTaskWorkspaceRequest,
  type RemoteControlNewTaskDraft,
} from './RemoteControlNewTaskView';
import {
  COMPOSER_HERO_APP_FRAME_CLASSNAME,
  COMPOSER_HERO_CHROME_ROW_CLASSNAME,
} from './composer-hero-layout';
import { ComposerLegalFootnote } from './composer-legal-footnote';
import {
  botIdOfOpenIntent,
  type RemoteControlOpenIntent,
} from './remote-control-open-intent';
import { BrandLogo } from '@/components/canopy-logo';
import {
  rebindNewTaskFileReferences,
  rewriteNewTaskFileReferences,
} from './new-task-file-references';
import { ChatDraftOwnerProvider } from '@/lib/remote-control/chat-drafts';
import { cloudFileReferencesForMessage } from '@/lib/remote-control/remote-file-references';
import { useLifecycleJournalRefusalOffers } from '@/lib/remote-control/lifecycle-journal-refusal-offers';
import {
  RemoteControlSharedActivityPanel,
  useRemoteControlActivityRailPresence,
} from './remote-control-shared-activity-panel';
import {
  fileViewerKey,
  isActivitySectionInteractive,
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  useCanopyClient,
  type SidebarActivityEntry,
} from '@canopy/app-state';
import {
  deriveBotsSection,
  findActiveCustomBot,
  scopeBots,
  useBotArchive,
  useBotArchiveRequest,
  useBotsSidebarActions,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotsListPage,
  BotsSidebarSection,
  BotWorkspaceUnavailable,
  type BotOpenOrigin,
  type ReadOnlyBotSettingsDialogProps,
} from '@canopy/ui-app/bots';
import {
  RemoteControlBotChat,
  type BotContextProject,
} from './remote-control-bot-chat';
import { WebBotHoverPreview } from './sidebar/web-bot-hover-preview';
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';
import { useWebSuggestedBots } from '@/components/bots/use-web-suggested-bots';
import {
  botPinNames,
  WebBotTriggersTab,
} from '@/components/bots/web-bot-triggers-tab';
import { WebBotModeSetting } from '@/components/bots/web-bot-mode-setting';
import { WebBotSchedulesTab } from '@/components/bots/web-bot-schedules-tab';
import { WebBotEmptyState } from '@/components/bots/web-bot-empty-state';
import { LifecycleJournalQuarantineHost } from '@canopy/ui-app/lifecycle-journal';
import { preloadablePage } from '@canopy/ui-app/settings/pages/preloadable-page';
import {
  ProjectDeletionDiscardHost,
  useProjectRepositoryReview,
  WorktreeDiscardHost,
} from '@canopy/ui-app/worktree-discard';
import { useRemoteControlWorktreeArchiveRefusals } from './use-remote-control-worktree-archive-refusals';
import type { RemoteControlWorktreeArchiveFailure } from '@/lib/remote-control/worktree-archive-refusals';
import { worktreeRemovalFailureToast } from './notifications/worktree-removal-failure-toast';
import {
  buildPipelineRunCommand,
  buildPipelineRunCommandById,
  listPipelinesForTarget,
} from './pipeline-commands';
import { syncedPipelineDescriptors } from './synced-pipeline-descriptors';
import type { DesktopInventoryKind } from '@canopy/protocol/desktop-inventory';
import { useSyncedDesktopInventory } from './plugins/use-synced-desktop-inventory';
import {
  syncedInventoryPause,
  type SyncedInventoryPause,
} from '@/lib/desktop-inventory/synced-inventory-client';
import {
  isRunInFlight,
  listInFlightScriptKeys,
  listScriptsForTarget,
  scriptRunPayload,
  type ScriptListEntry,
} from './remote-control-scripts-panel';
import { RemoteControlCodeViewerPanel } from './remote-control-shared-file-viewer';
import { remoteControlRawViewLabel } from './remote-control-raw-view-label';
import {
  RemoteControlDetectedScriptsEntry,
  scriptReviewToastWorktree,
  useRemoteControlScriptActionsToasts,
  type RemoteControlScriptActionsController,
} from './remote-control-script-actions';
import { deliverableTreeChatsOf } from '@/lib/cloud-client/deliverables-fallback';
import type {
  RemoteControlChatSetUnreadPayload,
  RemoteControlCodeViewerSelection,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlFileRootEntity,
  RemoteControlScriptDescriptorEntity,
  RemoteControlScriptRunEntity,
  RemoteControlSessionShellState,
  RemoteControlWorkspaceLanding,
  RemoteControlWorktreeLanding,
  RemoteControlWorkspaceProvisioning,
} from './remote-control-types';
import {
  applyRemoteControlChatReadReceipts,
  updateRemoteControlChatReadReceipts,
  type RemoteControlChatReadReceipts,
} from './remote-control-chats-read-receipts';
import {
  useWebSidebarActivityHost,
  webActivityUnreadSignature,
  webWorktreeReadStateChats,
} from './use-web-sidebar-activity-host';
import { useWebPendingProjects } from './sidebar/use-web-pending-projects';
import type { DirectProviderUsageControls } from '@/components/chat/use-direct-provider-usage';
import {
  observedRemoteControlChatRead,
  useRemoteControlChatReadAcknowledgement,
} from './use-remote-control-chat-read-acknowledgement';
import {
  followViewedChat,
  noManuallyUnreadChats,
  remoteControlChatSetUnreadKey,
  recordChatUnreadMark,
  viewedChatReadKey,
  withoutReadReceipt,
} from './remote-control-manually-unread-chats';
import {
  REMOTE_CONTROL_HYDRATION_DELAY_MS,
  RemoteControlSectionHydrating,
} from './remote-control-hydration-loading';
import { useRemoteControlStateRequest } from './use-remote-control-state-request';
import { useWorktreeBatchRemovalCommand } from './use-worktree-batch-removal-command';
import {
  STANDALONE_CHAT_ARCHIVE_FAILURE_MESSAGE,
  useStandaloneChatArchiveCommand,
} from '@/lib/remote-control/use-standalone-chat-archive-command';
import { usePanelResize } from './use-panel-resize';
import { useBrandOptional } from '@/components/brand-provider';
import { SidebarBrandRow } from './SidebarBrandRow';
import type { ChatSelectionChange } from './chat-selection-change';
import {
  useChatRouteSync,
  type ChatRouteHost,
  type ChatRouteTarget,
} from './use-chat-route-sync';
import {
  useOptionalSidebarBotOrder,
  useOptionalSidebarSectionCollapsed,
} from './sidebar/web-sidebar-sections';
import { useSidebarSectionsStore } from './sidebar/sidebar-context';
import { useRemoteControlModPanePanelSync } from './panels/remote-control-mod-pane-panels';
import {
  CodeShell,
  ContinueSection,
  orderedWorkspaces,
  snapshotWorkspaceMatchesContext,
  useComposerDraftHolder,
  workspaceColor,
  workspaceLayout,
  WorktreeTopBar,
  type CodeShellRegions,
  type ContextActivitySource,
  type ContinueAttentionItem,
  type SidebarChatSearchResult,
  type SidebarChatSearchWorktreeChat,
  type SidebarSurfaceProps,
  type WorktreeTopBarScriptHostActions,
} from '@canopy/ui-app';
import type { SidebarMutationPolicy } from './sidebar/sidebar-policy';
import { continueAttentionFromShellState } from './continue-attention-from-shell-state';
import { continueLastViewedFromShellState } from './continue-last-viewed-from-shell-state';
import {
  useSidebarChrome,
  useSidebarDrawer,
  useSidebarDrawerOpen,
  useSidebarLiveSource,
} from './sidebar/use-sidebar-live-source';
import { resolveStandaloneProjectLocalId } from './remote-control-standalone-chat-panel';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { buildPipelinePopoverEntries } from '@/lib/canopy-client/sidebar-projection';
import { createTerminalPopoverRowsQuery } from './sidebar/terminal-popover-rows';
import { canOpenAgentSentSender } from './agent-sent-sender-access';
import { useRemoteControlTargetSelection } from './use-remote-control-target-selection';
import { useRemoteControlFeedbackContext } from './use-remote-control-feedback-context';
import {
  readPersistedRemoteControlChatId,
  writePersistedRemoteControlChatId,
} from './remote-control-selection-persistence';
import {
  markImplicitWorktreeChatSelection,
  useRemoteControlQuestionLanding,
} from './remote-control-question-landing';
import { RemoteControlPanelGrid } from './panels/remote-control-panel-grid';
import { remoteControlSubagentViewerCapabilities } from './subagents/remote-control-subagent-capabilities';
import { remoteControlFilePanelInstance } from './panels/remote-control-panel-registry';
import {
  closeRemoteControlFilePanel,
  openRemoteControlFilePanel,
  openWorkspacePanel,
  retargetRemoteControlFilePanel,
} from './panels/file-panel-open';
import { revealCloudTerminalPanel } from './panels/terminal-panel-activation';
import { isTargetAvailable } from './remote-control-targets';
import { ToastHost, type PinnedToast } from './notifications/ToastHost';
import { writeGuestDraft } from '@/lib/guest-draft-store';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { useCloudPullRequestRefresh } from './use-cloud-pull-request-refresh';
import { createToastStore, type ToastStore } from './notifications/toast-store';
import { RemoteControlToastProvider } from './notifications/remote-control-toast-context';
import { WebTerminalNotifications } from './terminal/web-terminal-notifications';
import {
  useWebTerminalSelectionHost,
  webTerminalWorktreeKey,
} from './terminal/use-web-terminal-selection-host';
import type { TerminalCompletionNotice } from '@canopy/ui-app/terminal-core';
import { SurfaceFindHost, useFindShortcut } from '@canopy/ui-app/find';
import { PanelVisibilityContext } from '@canopy/ui-app/panel-contexts';
import { usePanelLayoutStore } from '@canopy/ui-app/panel-layout-store';
import { remoteControlPanelWorktreeKey } from './panels/panel-layout-persistence';
import { selectWorktreeChatSummaries } from './remote-control-chat-selectors';
import { useOptimisticSidebarOrder } from './use-optimistic-sidebar-order';
import { CloudArchivedGlobalLink } from '@/components/chat/archived/cloud-archived-nav-link';
import {
  RemoteControlArchivedWorkEntriesPage,
  readRemoteControlArchivedWorkEntries,
} from './remote-control-archived-work-entries-page';
import { sidebarNavItemActions } from './sidebar-nav-actions';
import { useLedgerFeedNavEnabled } from '@/components/ledger/ledger-feed-nav';
import { useArtifactsNavEnabled } from '@/components/share/artifacts/artifacts-nav';
import { useWorkflowsPageNavEnabled } from '@/components/workflows/workflows-nav';
import type { CloudTerminalControl } from '@/lib/cloud-client/terminal/cloud-terminal-runtime';

const CloudPullRequestStatusActions = dynamic(
  () =>
    import('./cloud-pull-request-header').then(
      (module) => module.CloudPullRequestStatusActions,
    ),
  { ssr: false },
);
const CloudPullRequestActionError = dynamic(
  () =>
    import('./cloud-pull-request-header').then(
      (module) => module.CloudPullRequestActionError,
    ),
  { ssr: false },
);
const CloudPullRequestCreateAction = dynamic(
  () =>
    import('./cloud-pull-request-header').then(
      (module) => module.CloudPullRequestCreateAction,
    ),
  { ssr: false },
);
const CloudPullRequestBaseBranchDrift = dynamic(
  () =>
    import('./cloud-pull-request-header').then(
      (module) => module.CloudPullRequestBaseBranchDrift,
    ),
  { ssr: false },
);

const RemoteControlAppAdvisorSettingsModal = dynamic(
  () =>
    import('./remote-control-app-advisor-settings-modal').then(
      (module) => module.RemoteControlAppAdvisorSettingsModal,
    ),
  { ssr: false },
);

const RemoteControlBotSettingsDialog =
  preloadablePage<ReadOnlyBotSettingsDialogProps>(() =>
    import('./remote-control-bot-settings-dialog').then((module) => ({
      default: module.RemoteControlBotSettingsDialog,
    })),
  );

const CHAT_CHROME_SCOPE = { path: CHAT_PAGE, descendants: true };

const SHELL_INVENTORY_KINDS: readonly DesktopInventoryKind[] = ['pipelines'];
const NEW_TASK_CREATE_TIMEOUT_MS = 30_000;
const CLIENT_ARCHIVE_OWNER = 'client';

const NEW_TASK_FILES_NEED_DESKTOP_UPDATE =
  'Update the desktop app and reconnect to send files in a new task. Text messages still work.';

function sendsAsCloudFirstMessage(
  submission: RemoteControlNewTaskDraft,
): boolean {
  return (
    submission.mode === 'chat' &&
    submission.tryItLaunch === undefined &&
    !hasNewTaskFiles(submission)
  );
}

function hasNewTaskFiles(submission: RemoteControlNewTaskDraft): boolean {
  return (
    (submission.cloudAttachmentFiles?.length ?? 0) > 0 ||
    submission.fileReferences.length > 0
  );
}

interface RemoteControlShellProps {
  pinnedToasts?: readonly PinnedToast[];
  toastStore?: ToastStore;
  remoteControlClient?: CanopyClient & {
    readonly cloudTerminal?: CloudTerminalControl | null;
    readonly loadRemoteOrchestratorSettings: WorkspacesCanopyClient['loadRemoteOrchestratorSettings'];
  };
  sessionId: string;
  draftOwnerKey?: string;
  recoveryScopeKey?: string | null;
  remoteAuthorityId?: string | null;
  viewerUserId?: string;
  botTriggersEnabled?: boolean;
  providerUsageHost?: DirectProviderUsageControls;
  visibleStatus: RemoteControlConnectionStatus;
  remoteControlStatus?: RemoteControlConnectionStatus;
  remoteControlCommandsDisabled?: boolean;
  commandsDisabled: boolean;
  state: RemoteControlSessionShellState;
  onTargetChange?: (target: RemoteControlSidebarTarget) => void;
  subscribeChatAttention?: SubscribeChatAttention;
  sidebarActivitySources?: readonly ContextActivitySource[];
  sidebarReleaseSeed?: RemoteControlSessionShellState | null;
  hydrating?: boolean;
  sessionCapabilities?: Record<string, boolean>;
  scriptActions?: RemoteControlScriptActionsController | null;
  onSendCommand: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<{
    commandId: string;
    queuedWhileReconnecting: boolean;
    result?: Record<string, unknown>;
    error?: string;
    ok?: boolean;
    chatId?: string;
  }>;
  sidebarCreateWorkspaceOverride?: (
    sidebarAnchor?: HTMLButtonElement,
  ) => boolean;
  sidebarConnectDevice?: () => void;
  cloudTrashEnabled?: boolean;
  cloudArchivedHasItems?: boolean;
  archivedContent?: ReactNode;
  archivedScope?: string | null;
  onCloseArchived?: () => void;
  sidebarArchivedSection?: SidebarSurfaceProps['renderArchivedSection'];
  sidebarHiddenWorktreesPlacement?: SidebarSurfaceProps['hiddenWorktreesPlacement'];
  sidebarWorktreeRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  sidebarShowDebugInfo?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    chatId?: string,
  ) => void;
  sidebarWorkspaceSettingsOverride?: (
    workspaceLocalId: string,
    initialTab?: string,
  ) => boolean;
  sidebarCloudAddRepository?: {
    readonly isAvailable: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ) => boolean;
    readonly open: (workspaceLocalId: string, worktreeLocalId: string) => void;
    readonly isResumable?: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ) => boolean;
  };
  sidebarTransformWorktreeMenuItems?: SidebarSurfaceProps['transformWorktreeMenuItems'];
  sidebarRenderWorktreeStatus?: SidebarSurfaceProps['renderWorktreeStatus'];
  sidebarSharedWorkspaceIds?: SidebarSurfaceProps['sharedWorkspaceIds'];
  sidebarHiddenWorktreeIds?: SidebarSurfaceProps['hiddenWorktreeIds'];
  sidebarFooterCallout?: ReactNode;
  sidebarProjectsUnavailable?: boolean;
  sidebarAdditionalRows?: ReactNode;
  sidebarState?: RemoteControlSessionShellState;
  sidebarFooter?: ReactNode;
  sidebarContextRow?: ReactNode;
  sidebarOwnsChrome?: boolean;
  sidebarFrameAvailable?: boolean;
  openIntent?: RemoteControlOpenIntent | null;
  newTaskTrailingSlot?: ReactNode;
  chatEmptyState?: ReactNode;
  composerFirstEmptyState?: boolean;
  handoffSendPending?: boolean;
  newTaskHeading?: string;
  suggestedPrompts?: readonly SuggestedPrompt[];
  resolveSuggestedPromptsForWorkspace?: (
    workspaceLocalId: string,
  ) => Promise<readonly SuggestedPrompt[] | null>;
  suggestedPromptsRevision?: number;
  defaultToNewTask?: boolean;
  chatRoute?: ChatRouteHost;
  restoredTarget?: RemoteControlSidebarTarget | null;
  workspaceLanding?: RemoteControlWorkspaceLanding | null;
  worktreeLanding?: RemoteControlWorktreeLanding | null;
  workspaceProvisioning?: RemoteControlWorkspaceProvisioning;
  newTaskComposerNotice?: ReactNode;
  onNewTaskWorkspaceChange?: (workspaceLocalId: string | undefined) => void;
  newTaskComposerNoticeHandledSubmitError?: string;
  newTaskSuggestionsReplacement?: ReactNode;
  newTaskComposerReplacement?: ReactNode;
  chatComposerNotice?: (context: {
    readonly chatId: string;
    readonly selectTarget: (target: {
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }) => void;
  }) => ReactNode;
  onRetargetCreditRecovery?: (commandId: string, chatId: string) => void;
  chatTurnAction?: (context: {
    readonly chatId: string;
    readonly disabled: boolean;
    readonly selectTarget: (target: {
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }) => void;
  }) => ReactNode;
  chatTranscriptEpochById?: Readonly<Record<string, number>>;
  chatSnapshotMessagesAuthoritativeById?: Readonly<Record<string, boolean>>;
  isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  isChatCommandDisabled?: (chatId: string | undefined) => boolean | undefined;
  isChatTranscriptPending?: (chatId: string | undefined) => boolean;
  sharedChatIds?: readonly string[];
  viewOnlySharedChatIds?: readonly string[];
  olderFormatChatIds?: readonly string[];
  accessLostSharedChatContainers?: Readonly<Record<string, string | null>>;
  syncedInventoryRelayDeviceId?: string | null;
}

interface PendingNewTaskDelivery {
  workspaceLocalId: string;
  worktreeLocalId: string;
  submission: RemoteControlNewTaskDraft;
  canonicalChatId?: string;
  hydrationCommandId?: string;
  deliveryCommandId?: string;
  dispatching?: boolean;
  error?: string;
  retryable?: boolean;
}

function newTaskAttachmentChatId(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
  claimedChatId: string | undefined,
): string | null {
  const rowChatId = cloudExternalIdOf(worktreeLocalId);
  if (
    claimedChatId === undefined ||
    cloudExternalIdOf(claimedChatId) === rowChatId
  ) {
    return rowChatId;
  }
  const claimed = toCloudChatLocalId(claimedChatId);
  return state.chatSummaries.some(
    (summary) =>
      summary.chatId === claimed && summary.worktreeLocalId === worktreeLocalId,
  )
    ? cloudExternalIdOf(claimed)
    : null;
}

interface PendingCreateCompletion {
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

type PendingCreatedWorktree =
  PendingWorktreeCreation<RemoteControlNewTaskDraft> & {
    firstMessageUnconfirmed?: boolean;
  };

function pendingCreateStorageKey(sessionId: string): string {
  return `portal:pending-create:${sessionId}`;
}

const MENU_ACTIVITY_READ_INTERVAL_MS = 10_000;

const MAX_CHAT_SUMMARY_HYDRATION_ATTEMPTS = 3;

const CHATS_DRAFT_TITLE = `New ${CHAT_UNIT_LABEL}`;

function generateClientChatId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `cc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function toProtocolScriptDescriptor(
  descriptor: RemoteControlScriptDescriptorEntity,
): RemoteControlScriptDescriptor | undefined {
  if (!descriptor.scriptKey) return undefined;
  return {
    localId: descriptor.localId,
    name: descriptor.name,
    scriptKey: descriptor.scriptKey,
    source: descriptor.source,
    workspaceLocalId: descriptor.workspaceLocalId,
    worktreeLocalId: descriptor.worktreeLocalId,
    scriptName: descriptor.scriptName,
    target: descriptor.target,
    repoId: descriptor.repoId,
    repoName: descriptor.repoName,
  };
}

function toProtocolScriptRun(
  run: RemoteControlScriptRunEntity,
): RemoteControlScriptRunProjection | undefined {
  if (!run.scriptKey) return undefined;
  return {
    localId: run.localId,
    name: run.name,
    scriptKey: run.scriptKey,
    status: run.status,
    workspaceLocalId: run.workspaceLocalId,
    worktreeLocalId: run.worktreeLocalId,
    scriptName: run.scriptName,
    target: run.target,
    repoId: run.repoId,
    repoName: run.repoName,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    outputTail: run.outputTail,
  };
}

function listLaunchEntries(
  state: Parameters<typeof listScriptsForTarget>[0],
  worktreeLocalId: string,
): ScriptListEntry[] {
  return listScriptsForTarget(state, worktreeLocalId).filter(
    ({ descriptor }) => descriptor.scriptName === 'launch',
  );
}

function isRepolessWorkspace(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): boolean {
  return (
    state.workspaces.find((workspace) => workspace.localId === workspaceLocalId)
      ?.type === 'cowork'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readPendingCreate(sessionId: string): PendingCreatedWorktree | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(pendingCreateStorageKey(sessionId)) ?? 'null',
    );
    if (
      !isRecord(parsed) ||
      typeof parsed.requestId !== 'number' ||
      typeof parsed.workspaceLocalId !== 'string' ||
      !Array.isArray(parsed.existingWorktreeIds) ||
      !parsed.existingWorktreeIds.every((id) => typeof id === 'string')
    ) {
      return null;
    }
    return {
      requestId: parsed.requestId,
      workspaceLocalId: parsed.workspaceLocalId,
      existingWorktreeIds: parsed.existingWorktreeIds,
      ...(typeof parsed.commandId === 'string'
        ? { commandId: parsed.commandId }
        : {}),
      ...(typeof parsed.createdWorktreeId === 'string'
        ? { createdWorktreeId: parsed.createdWorktreeId }
        : {}),
      ambiguousCreateError:
        'Task creation was still pending when this page reloaded.',
      autoSelect: false,
      restored: true,
    };
  } catch {
    return null;
  }
}

function writePendingCreate(
  sessionId: string,
  pending: PendingCreatedWorktree | null,
): void {
  try {
    const key = pendingCreateStorageKey(sessionId);
    if (!pending) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(
      key,
      JSON.stringify({
        requestId: pending.requestId,
        workspaceLocalId: pending.workspaceLocalId,
        existingWorktreeIds: pending.existingWorktreeIds,
        commandId: pending.commandId,
        createdWorktreeId: pending.createdWorktreeId,
      }),
    );
  } catch {}
}

function canOpenWebBotSettings(bot: BotRecord): boolean {
  return bot.kind === 'custom' && bot.archive === undefined;
}

export { sidebarNavItemActions };

const NO_READ_RECEIPTS: RemoteControlChatReadReceipts = new Map();
function standaloneReadIdentity(chat: {
  localId: string;
  projectLocalId?: string;
}): string {
  return sidebarActivityStandaloneChatKey(
    chat.projectLocalId ?? '',
    chat.localId,
  );
}

export function RemoteControlShell(props: RemoteControlShellProps): ReactNode {
  const router = useRouter();
  const openProxyAccountSettings = useCallback((): void => {
    router.push(settingsRouteToPath({ scope: 'account', page: 'account' }));
  }, [router]);
  return (
    <CanopyProxyAccountRecoveryProvider
      onOpenSettings={openProxyAccountSettings}
    >
      <ChatDraftOwnerProvider
        account={props.draftOwnerKey ?? props.sessionId}
        computer={props.syncedInventoryRelayDeviceId ?? null}
      >
        <RemoteControlShellContent {...props} />
      </ChatDraftOwnerProvider>
    </CanopyProxyAccountRecoveryProvider>
  );
}

function RemoteControlShellContent({
  pinnedToasts,
  toastStore: pageToastStore,
  remoteControlClient,
  sessionId,
  draftOwnerKey,
  recoveryScopeKey = null,
  visibleStatus,
  remoteControlStatus = visibleStatus,
  commandsDisabled,
  remoteControlCommandsDisabled = commandsDisabled,
  state,
  onTargetChange,
  subscribeChatAttention,
  sidebarActivitySources,
  sidebarReleaseSeed = null,
  hydrating = false,
  sessionCapabilities,
  remoteAuthorityId = null,
  viewerUserId,
  botTriggersEnabled = false,
  providerUsageHost,
  scriptActions = null,
  onSendCommand,
  sidebarCreateWorkspaceOverride,
  sidebarConnectDevice,
  sidebarShowDebugInfo,
  cloudTrashEnabled = false,
  cloudArchivedHasItems = false,
  archivedContent,
  archivedScope,
  onCloseArchived: onCloseCloudArchived,
  sidebarArchivedSection,
  sidebarHiddenWorktreesPlacement,
  sidebarWorktreeRetentionDaysFor,
  sidebarWorkspaceSettingsOverride,
  sidebarCloudAddRepository,
  sidebarTransformWorktreeMenuItems,
  sidebarRenderWorktreeStatus,
  sidebarSharedWorkspaceIds,
  sidebarHiddenWorktreeIds,
  sidebarFooterCallout,
  sidebarAdditionalRows,
  sidebarProjectsUnavailable,
  sidebarState,
  sidebarFooter,
  sidebarContextRow,
  sidebarOwnsChrome = false,
  sidebarFrameAvailable = true,
  openIntent = null,
  newTaskTrailingSlot,
  chatEmptyState,
  composerFirstEmptyState = false,
  handoffSendPending = false,
  newTaskHeading,
  suggestedPrompts,
  resolveSuggestedPromptsForWorkspace,
  suggestedPromptsRevision,
  defaultToNewTask = false,
  chatRoute,
  restoredTarget,
  workspaceLanding = null,
  worktreeLanding = null,
  workspaceProvisioning,
  newTaskComposerNotice,
  onNewTaskWorkspaceChange,
  newTaskComposerNoticeHandledSubmitError,
  newTaskSuggestionsReplacement,
  newTaskComposerReplacement,
  chatComposerNotice,
  onRetargetCreditRecovery,
  chatTurnAction,
  chatTranscriptEpochById,
  chatSnapshotMessagesAuthoritativeById,
  isWorkspaceCommandDisabled,
  isChatCommandDisabled,
  isChatTranscriptPending,
  sharedChatIds,
  viewOnlySharedChatIds,
  olderFormatChatIds,
  accessLostSharedChatContainers,
  syncedInventoryRelayDeviceId,
}: RemoteControlShellProps): ReactNode {
  const optimisticSidebarOrder = useOptimisticSidebarOrder(
    sidebarState ?? state,
    () =>
      void onSendCommand({
        type: 'portal.state.request',
        payload: { scope: 'overview', refresh: true },
      }).catch(() => {}),
  );
  const { catalog: organizationProjectCatalog } =
    useRemoteControlOrgProjectCatalog();
  const brand = useBrandOptional();
  const workspaceContextOrganizations = useWorkspaceContextOrganizations();
  const sharedDestinationProjection = useRef({
    client: remoteControlClient,
    sessionId,
    available: !commandsDisabled,
    workspaces: state.workspaces,
  });
  useEffect(() => {
    sharedDestinationProjection.current = {
      client: remoteControlClient,
      sessionId,
      available: !commandsDisabled,
      workspaces: state.workspaces,
    };
    return (): void => {
      sharedDestinationProjection.current.available = false;
    };
  }, [remoteControlClient, sessionId, commandsDisabled, state.workspaces]);
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const syncedInventory = useSyncedDesktopInventory({
    kinds: SHELL_INVENTORY_KINDS,
    relayDeviceId: syncedInventoryRelayDeviceId ?? null,
  });
  const syncedPipelines = useMemo(
    () =>
      syncedPipelineDescriptors(
        syncedInventory.phase.kind === 'ready'
          ? syncedInventory.phase.inventory
          : null,
      ),
    [syncedInventory.phase],
  );
  const pausedDeviceName = syncedInventoryPause(
    syncedInventory.phase.kind === 'ready'
      ? syncedInventory.phase.inventory
      : null,
  )?.deviceName;
  const syncPause = useMemo(
    (): SyncedInventoryPause | null =>
      pausedDeviceName === undefined ? null : { deviceName: pausedDeviceName },
    [pausedDeviceName],
  );
  const remoteControlLabel = REMOTE_CONTROL_LABEL;
  const targetSelection = useRemoteControlTargetSelection({
    sessionId,
    state,
    commandsDisabled,
    send: onSendCommand,
    ...(restoredTarget === undefined ? {} : { restoredTarget }),
  });
  const target = targetSelection.target;
  useEffect(() => {
    onTargetChange?.(target);
  }, [onTargetChange, target]);
  const [ownToastStore] = useState(createToastStore);
  const toastStore = pageToastStore ?? ownToastStore;
  useFindShortcut();
  const reportGroupError = (error: unknown): void => {
    toastStore.add({
      type: 'warning',
      message:
        error instanceof Error
          ? error.message
          : 'The sidebar group could not be updated.',
    });
  };
  const canMutateGroups = (scope: SidebarItemGroupScope): boolean => {
    const id = scope.appAdvisor ? 'app-advisor' : scope.workspaceLocalId;
    return (
      !commandsDisabled &&
      (id.startsWith('cloud:ws:') || visibleStatus === 'active') &&
      !isWorkspaceCommandDisabled?.(id) &&
      (
        remoteControlClient?.capabilitiesFor?.(id) ??
        remoteControlClient?.capabilities
      )?.itemGrouping === true
    );
  };
  const sidebarGroups = useRemoteControlSidebarItemGroups(
    optimisticSidebarOrder.state,
    remoteControlClient ?? null,
    canMutateGroups,
    reportGroupError,
  );

  const [terminalPopoverRows] = useState(createTerminalPopoverRowsQuery);
  const pendingLaunchBaselinesRef = useRef(
    new Map<string, { baselineRunId: string | null; commandId?: string }>(),
  );
  const pendingCancelBaselinesRef = useRef(
    new Map<
      string,
      { targetRunIds: readonly string[]; commandIds: string[] }
    >(),
  );
  const completedCommandIdsRef = useRef(state.completedCommandIds);
  const [pendingLaunchWorktreeIds, setPendingLaunchWorktreeIds] = useState(
    new Set<string>(),
  );
  const [pendingCancelWorktreeIds, setPendingCancelWorktreeIds] = useState(
    new Set<string>(),
  );

  useEffect(() => {
    pendingLaunchBaselinesRef.current.clear();
    pendingCancelBaselinesRef.current.clear();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingLaunchWorktreeIds(new Set());
    setPendingCancelWorktreeIds(new Set());
  }, [sessionId]);

  useEffect(
    () => () => {
      pendingCancelBaselinesRef.current.clear();
    },
    [],
  );

  const clearPendingLaunch = useCallback((worktreeLocalId: string): void => {
    pendingLaunchBaselinesRef.current.delete(worktreeLocalId);
    setPendingLaunchWorktreeIds((current) => {
      const next = new Set(current);
      next.delete(worktreeLocalId);
      return next;
    });
  }, []);

  const clearPendingCancel = useCallback((worktreeLocalId: string): void => {
    pendingCancelBaselinesRef.current.delete(worktreeLocalId);
    setPendingCancelWorktreeIds((current) => {
      const next = new Set(current);
      next.delete(worktreeLocalId);
      return next;
    });
  }, []);

  useEffect(() => {
    completedCommandIdsRef.current = state.completedCommandIds;
    if (pendingLaunchBaselinesRef.current.size === 0) return;
    const acknowledgedWorktreeIds: string[] = [];
    for (const [
      worktreeLocalId,
      pendingLaunch,
    ] of pendingLaunchBaselinesRef.current) {
      const latestRun = listLaunchEntries(state, worktreeLocalId)[0]?.latestRun;
      if (
        isRunInFlight(latestRun) ||
        (latestRun?.localId != null &&
          latestRun.localId !== pendingLaunch.baselineRunId) ||
        (pendingLaunch.commandId !== undefined &&
          state.completedCommandIds.includes(pendingLaunch.commandId))
      ) {
        acknowledgedWorktreeIds.push(worktreeLocalId);
      }
    }
    if (acknowledgedWorktreeIds.length === 0) return;
    for (const worktreeLocalId of acknowledgedWorktreeIds) {
      pendingLaunchBaselinesRef.current.delete(worktreeLocalId);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingLaunchWorktreeIds((current) => {
      const next = new Set(current);
      for (const worktreeLocalId of acknowledgedWorktreeIds) {
        next.delete(worktreeLocalId);
      }
      return next;
    });
  }, [state]);

  useEffect(() => {
    if (pendingCancelBaselinesRef.current.size === 0) return;
    const clearedWorktreeIds: string[] = [];
    for (const [
      worktreeLocalId,
      pendingCancel,
    ] of pendingCancelBaselinesRef.current) {
      const activeRunIds = listLaunchEntries(state, worktreeLocalId).flatMap(
        ({ latestRun }) =>
          isRunInFlight(latestRun) && latestRun?.localId != null
            ? [latestRun.localId]
            : [],
      );
      const anyLatchedRunActive = activeRunIds.some((id) =>
        pendingCancel.targetRunIds.includes(id),
      );
      const allCommandsCompleted =
        pendingCancel.commandIds.length > 0 &&
        pendingCancel.commandIds.every((id) =>
          state.completedCommandIds.includes(id),
        );
      if (!anyLatchedRunActive || allCommandsCompleted) {
        clearedWorktreeIds.push(worktreeLocalId);
      }
    }
    if (clearedWorktreeIds.length === 0) return;
    for (const worktreeLocalId of clearedWorktreeIds) {
      pendingCancelBaselinesRef.current.delete(worktreeLocalId);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingCancelWorktreeIds((current) => {
      const next = new Set(current);
      for (const worktreeLocalId of clearedWorktreeIds) {
        next.delete(worktreeLocalId);
      }
      return next;
    });
  }, [state]);
  const [codeSelection, setCodeSelection] =
    useState<RemoteControlCodeViewerSelection | null>(null);
  const worktreeCodeSelections = useWorktreeCodeSelections();
  useEffect(() => {
    keepSessionCodeSelections(sessionId);
  }, [sessionId]);
  const [codeSelectionNonce, setCodeSelectionNonce] = useState(0);
  const openCodeViewer = (
    selection: RemoteControlCodeViewerSelection,
  ): void => {
    setCodeSelection(selection);
    setCodeSelectionNonce((nonce) => nonce + 1);
  };
  const followRenamedFiles = (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
    moved: ReadonlySet<string>,
  ): void => {
    const follow = (
      selection: RemoteControlCodeViewerSelection,
    ): RemoteControlCodeViewerSelection | null =>
      selection.kind === 'file' && moved.has(fileViewerKey(selection.request))
        ? renamedFileSelection(selection, from, toRelativePath)
        : null;
    setCodeSelection((current) =>
      current === null ? null : (follow(current) ?? current),
    );
    for (const [worktreeKey, selection] of readWorktreeCodeSelections()) {
      const renamed = follow(selection);
      if (renamed === null) continue;
      setWorktreeCodeSelection(worktreeKey, renamed);
      retargetRemoteControlFilePanel(
        worktreeKey,
        remoteControlFilePanelInstance(selection),
        renamed.title,
        remoteControlFilePanelInstance(renamed),
      );
    }
  };
  const [addRepositoryWorkspaceId, setAddRepositoryWorkspaceId] = useState<
    string | null
  >(null);
  const addRepositoryWorkspace = state.workspaces.find(
    (workspace) => workspace.localId === addRepositoryWorkspaceId,
  );
  const [centerOverlay, setCenterOverlay] = useState<
    'app-advisor' | 'bots-list' | 'bot' | null
  >(null);
  const appAdvisorOpen = centerOverlay === 'app-advisor';
  const setAppAdvisorOpen = useCallback(
    (next: boolean | ((open: boolean) => boolean)): void => {
      setCenterOverlay((current) =>
        (typeof next === 'function' ? next(current === 'app-advisor') : next)
          ? 'app-advisor'
          : null,
      );
    },
    [],
  );
  const [botsListFocusId, setBotsListFocusId] = useState<string | null>(null);
  const [botsListArchiveId, setBotsListArchiveId] = useState<string | null>(
    null,
  );
  const [shownBotId, setShownBotId] = useState<string | null>(null);
  const [botSettingsBotId, setBotSettingsBotId] = useState<string | null>(null);
  const [shownBotOpening, setShownBotOpening] = useState<{
    readonly nonce: number;
    readonly contextProject?: BotContextProject;
  }>({ nonce: 0 });
  const sidebarSections = useSidebarSectionsStore();
  const botsSectionCollapsed = useOptionalSidebarSectionCollapsed(
    sidebarSections,
    'bots',
  );
  const botsSectionOrder = useOptionalSidebarBotOrder(sidebarSections);
  const reorderBotsSection = (order: readonly string[]): void => {
    void sidebarSections?.setBotOrder(order);
  };
  const setBotsSectionCollapsed = (collapsed: boolean): void => {
    void sidebarSections?.setSectionCollapsed('bots', collapsed);
  };
  const [advisorSessionId, setAdvisorSessionId] = useState(sessionId);
  if (advisorSessionId !== sessionId) {
    setAdvisorSessionId(sessionId);
    setAppAdvisorOpen(false);
  }

  const handleWorkspaceCollapsedChange = (
    workspaceLocalId: string,
    collapsed: boolean,
  ): void => {
    if (
      remoteControlClient &&
      !isWorkspaceCommandDisabled?.(workspaceLocalId)
    ) {
      void remoteControlClient
        .command('workspace.update', {
          workspaceId: workspaceLocalId,
          collapsed,
        })
        .catch(() => {});
    }
  };
  const [selectedAppAdvisorWorkEntryId, setSelectedAppAdvisorWorkEntryId] =
    useState<string | null>(null);
  const [appAdvisorChatRequest, setAppAdvisorChatRequest] = useState<{
    chatId: string;
  } | null>(null);
  const handleAppAdvisorChatRequestHandled = useCallback(
    (handled: { readonly chatId: string }): void =>
      setAppAdvisorChatRequest((current) =>
        current === handled ? null : current,
      ),
    [],
  );
  const [appAdvisorNavCollapsed, setAppAdvisorNavCollapsed] = useState(false);
  const [appAdvisorSettingsOpen, setAppAdvisorSettingsOpen] = useState(false);
  const [appAdvisorViewedChatId, setAppAdvisorViewedChatId] = useState<
    string | null
  >(null);
  const [appAdvisorReadReceipts, setAppAdvisorReadReceipts] =
    useState<RemoteControlChatReadReceipts>(() => new Map());
  const appAdvisorReadChats = useMemo(
    () =>
      (state.appAdvisorChats ?? []).map((summary) => ({
        ...summary,
        hasActiveChat: summary.turnActive,
      })),
    [state.appAdvisorChats],
  );
  const nextAppAdvisorReadReceipts = updateRemoteControlChatReadReceipts(
    appAdvisorReadReceipts,
    appAdvisorReadChats,
    appAdvisorViewedChatId,
  );
  if (nextAppAdvisorReadReceipts !== appAdvisorReadReceipts) {
    setAppAdvisorReadReceipts(nextAppAdvisorReadReceipts);
  }
  const appAdvisorWorkEntries = useMemo(
    () =>
      selectAppAdvisorWorkEntries({
        appAdvisorChats: applyRemoteControlChatReadReceipts(
          appAdvisorReadChats,
          nextAppAdvisorReadReceipts,
        ),
        appAdvisorWorkEntries: state.appAdvisorWorkEntries,
      }),
    [
      appAdvisorReadChats,
      nextAppAdvisorReadReceipts,
      state.appAdvisorWorkEntries,
    ],
  );
  const desktopCurrentAppAdvisorWorkEntryId = useMemo(() => {
    const current = selectAppAdvisorChatSummaries(state).find(
      (summary) => summary.desktopCurrent,
    );
    return current ? (current.workEntryId ?? LEGACY_WORK_ENTRY_ID) : undefined;
  }, [state]);
  const effectiveAppAdvisorWorkEntryId =
    selectedAppAdvisorWorkEntryId &&
    appAdvisorWorkEntries.some(
      (entry) => entry.id === selectedAppAdvisorWorkEntryId,
    )
      ? selectedAppAdvisorWorkEntryId
      : desktopCurrentAppAdvisorWorkEntryId &&
          appAdvisorWorkEntries.some(
            (entry) => entry.id === desktopCurrentAppAdvisorWorkEntryId,
          )
        ? desktopCurrentAppAdvisorWorkEntryId
        : appAdvisorWorkEntries[0]?.id;
  const handleCreateAppAdvisorWorkEntry = (groupId?: string): void => {
    if (groupId && !canMutateGroups({ appAdvisor: true })) return;
    const confirmCreatedItem = groupId
      ? sidebarGroups.captureCreatedItem({ appAdvisor: true }, groupId)
      : undefined;
    const chatId = crypto.randomUUID();
    if (!groupId) setSelectedAppAdvisorWorkEntryId(chatId);
    void onSendCommand({
      type: 'portal.app_advisor.create_tab',
      payload: { chatId, ...(groupId ? { sidebarItemGroupId: groupId } : {}) },
    })
      .then((result) => {
        if (result.error) {
          if (!groupId) setSelectedAppAdvisorWorkEntryId(null);
          reportGroupError(new Error(result.error));
          return;
        }
        if (groupId) {
          if (result.result?.ok !== true) {
            reportGroupError(
              new Error(
                'Work entry creation was not confirmed. Refresh before retrying.',
              ),
            );
            return;
          }
          if (confirmCreatedItem?.(chatId))
            setSelectedAppAdvisorWorkEntryId(chatId);
        }
      })
      .catch(reportGroupError);
  };
  const [opening, setOpening] = useState(0);
  const [requestedWorktreeChat, setRequestedWorktreeChat] = useState<{
    worktreeLocalId: string;
    chatId: string;
  } | null>(null);
  const [selectedWorktreeChat, setSelectedWorktreeChat] = useState<
    | {
        worktreeLocalId: string;
        chatId: string;
      }
    | undefined
  >(() => {
    if (target.kind !== 'worktree') return undefined;
    const chatId = readPersistedRemoteControlChatId(
      sessionId,
      target.workspaceLocalId,
      target.worktreeLocalId,
    );
    if (
      !chatId ||
      !state.chatSummaries.some(
        (chat) =>
          chat.chatId === chatId &&
          chat.workspaceLocalId === target.workspaceLocalId &&
          chat.worktreeLocalId === target.worktreeLocalId,
      )
    ) {
      return undefined;
    }
    return markImplicitWorktreeChatSelection({
      worktreeLocalId: target.worktreeLocalId,
      chatId,
    });
  });
  useEffect(() => {
    if (target.kind !== 'worktree' || selectedWorktreeChat !== undefined) {
      return;
    }
    const chatId = readPersistedRemoteControlChatId(
      sessionId,
      target.workspaceLocalId,
      target.worktreeLocalId,
    );
    if (
      !chatId ||
      !state.chatSummaries.some(
        (chat) =>
          chat.chatId === chatId &&
          chat.workspaceLocalId === target.workspaceLocalId &&
          chat.worktreeLocalId === target.worktreeLocalId,
      )
    ) {
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedWorktreeChat(
      markImplicitWorktreeChatSelection({
        worktreeLocalId: target.worktreeLocalId,
        chatId,
      }),
    );
  }, [sessionId, state.chatSummaries, target, selectedWorktreeChat]);

  const [pendingCreatedWorktree, setPendingCreatedWorktree] =
    useState<PendingCreatedWorktree | null>(() => readPendingCreate(sessionId));
  const nextCreateRequestId = useRef(pendingCreatedWorktree?.requestId ?? 0);
  const createInFlight = useRef(pendingCreatedWorktree !== null);
  const pendingCreateCompletions = useRef<Map<number, PendingCreateCompletion>>(
    new Map(),
  );
  const openedHeldCreates = useRef(new Set<number>());
  useEffect(
    () => () => {
      for (const completion of pendingCreateCompletions.current.values()) {
        clearTimeout(completion.timeoutId);
      }
      pendingCreateCompletions.current.clear();
      createInFlight.current = false;
    },
    [],
  );
  useEffect(() => {
    writePendingCreate(sessionId, pendingCreatedWorktree);
  }, [pendingCreatedWorktree, sessionId]);
  const [pendingNewTaskDelivery, setPendingNewTaskDelivery] =
    useState<PendingNewTaskDelivery | null>(null);
  const [pendingCreatedCoworkChat, setPendingCreatedCoworkChat] = useState<
    (PendingStandaloneSend & { workspaceLocalId: string }) | null
  >(null);
  const [chatsDraft, setChatsDraft] = useState<{
    chatId: string;
    workspaceLocalId: string;
    sidebarItemGroupId?: string;
    createdAt: string;
  } | null>(null);
  const [chatReadReceipts, setChatReadReceipts] = useState<{
    sessionId: string;
    receipts: RemoteControlChatReadReceipts;
  }>(() => ({ sessionId, receipts: NO_READ_RECEIPTS }));
  const [worktreeChatReadReceipts, setWorktreeChatReadReceipts] = useState<{
    readonly sessionId: string;
    readonly receipts: RemoteControlChatReadReceipts;
  }>(() => ({ sessionId, receipts: NO_READ_RECEIPTS }));
  const [manuallyUnreadChats, setManuallyUnreadChats] = useState(() =>
    noManuallyUnreadChats(sessionId),
  );
  const [openedCoworkSend, setOpenedCoworkSend] =
    useState<PendingStandaloneSend | null>(null);
  const pendingCoworkCompletion = useRef<{
    chatId: string;
    resolve: () => void;
    reject: (error: Error) => void;
    timeoutId?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const retryCoworkChatId = useRef<{
    workspaceLocalId: string;
    chatId: string;
  } | null>(null);
  const attachmentDeliveries = useRef(
    new NewTaskAttachmentStager(generateClientChatId),
  );
  useEffect(() => {
    const deliveries = attachmentDeliveries.current;
    return () => deliveries.discardUnsent();
  }, []);
  const retryCreateChatId = useRef<{
    workspaceLocalId: string;
    chatId: string;
    submission?: RemoteControlNewTaskDraft;
  } | null>(null);
  const [sharedTaskWorkspaceId, setSharedTaskWorkspaceId] = useState<
    string | undefined
  >();
  const [newTaskOpen, setNewTaskOpen] = useState(
    defaultToNewTask && (chatRoute?.initialChatId ?? null) === null,
  );
  const [chatRouteNavigationSeq, setChatRouteNavigationSeq] = useState(0);
  const markChatRouteNavigation = useCallback((): void => {
    setChatRouteNavigationSeq((seq) => seq + 1);
  }, []);
  const [appliedOpenIntent, setAppliedOpenIntent] =
    useState<RemoteControlOpenIntent | null>(null);
  const [pendingBotsIntent, setPendingBotsIntent] =
    useState<RemoteControlOpenIntent | null>(null);
  const [landedWorkspace, setLandedWorkspace] =
    useState<RemoteControlWorkspaceLanding | null>(null);
  const [workspaceRequest, setWorkspaceRequest] =
    useState<NewTaskWorkspaceRequest | null>(null);
  const requestWorkspace = (localId: string, unlessMissing?: true): void =>
    setWorkspaceRequest((current) => ({
      localId,
      requestId: (current?.requestId ?? 0) + 1,
      unlessMissing,
    }));
  if (openIntent && appliedOpenIntent !== openIntent) {
    setAppliedOpenIntent(openIntent);
    if (openIntent === 'new-task') {
      setCodeSelection(null);
      setNewTaskOpen(true);
    } else if (openIntent === 'open-selection') {
      setNewTaskOpen(false);
    } else if (openIntent === 'app-advisor') {
      setAppAdvisorOpen(true);
    } else {
      setNewTaskOpen(false);
      setPendingBotsIntent(openIntent);
    }
  }

  const isMobile = useIsMobile();
  const isPhone = useIsPhone();
  const [createChatFromTopBar, setCreateChatFromTopBar] = useState<
    (() => void) | null
  >(null);
  const [newTaskWorkspaceLabel, setNewTaskWorkspaceLabel] = useState<
    string | null
  >(null);
  const registerCreateChat = useCallback(
    (create: (() => void) | null): void => {
      setCreateChatFromTopBar((): (() => void) | null => create);
    },
    [],
  );
  const sidebarDrawer = useSidebarDrawer();
  const ledgerFeedEnabled = useLedgerFeedNavEnabled();
  const workflowsPageEnabled = useWorkflowsPageNavEnabled();
  const artifactsNavEnabled = useArtifactsNavEnabled();
  const sidebarDrawerOpen = useSidebarDrawerOpen();
  const [openDrawer, setOpenDrawer] = useState<'right' | null>(null);
  useEffect(() => {
    if (!sidebarDrawerOpen) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenDrawer(null);
  }, [sidebarDrawerOpen]);
  const [pairedArchive, setPairedArchive] = useState<{
    sessionId: string;
    workspaceId: string;
  } | null>(null);
  const cloudArchiveOpen = archivedContent != null;
  const [lastCloudArchiveOpen, setLastCloudArchiveOpen] =
    useState(cloudArchiveOpen);
  if (cloudArchiveOpen !== lastCloudArchiveOpen) {
    setLastCloudArchiveOpen(cloudArchiveOpen);
    if (cloudArchiveOpen) setPairedArchive(null);
  }
  const pairedArchiveOwner =
    remoteControlClient?.capabilities.archivedWorkEntries === true
      ? CLIENT_ARCHIVE_OWNER
      : null;
  const pairedArchiveAvailable = pairedArchiveOwner !== null;
  const pairedArchiveWorkspace =
    pairedArchiveAvailable &&
    pairedArchive !== null &&
    pairedArchive.sessionId === pairedArchiveOwner
      ? state.workspaces.find(
          (workspace) => workspace.localId === pairedArchive.workspaceId,
        )
      : undefined;
  const onCloseArchived = useCallback((): void => {
    setPairedArchive(null);
    onCloseCloudArchived?.();
  }, [onCloseCloudArchived]);
  const archivedOpen =
    archivedContent != null || pairedArchiveWorkspace !== undefined;
  const markUserChatRouteNavigation = (): void => {
    if (!archivedOpen) markChatRouteNavigation();
  };
  const showCloudArchived = cloudTrashEnabled && cloudArchivedHasItems;
  const archivedScopeKey = archivedOpen
    ? `archived:${pairedArchiveWorkspace?.localId ?? archivedScope ?? ''}`
    : null;
  const [lastArchivedScopeKey, setLastArchivedScopeKey] =
    useState(archivedScopeKey);
  if (archivedScopeKey !== lastArchivedScopeKey) {
    setLastArchivedScopeKey(archivedScopeKey);
    setOpenDrawer(null);
    sidebarDrawer.close();
    if (archivedOpen) setAppAdvisorOpen(false);
  }

  const effectiveTarget = target;
  const effectiveSelectedWorktreeChat = useMemo(() => {
    if (
      effectiveTarget.kind !== 'worktree' ||
      selectedWorktreeChat === undefined ||
      selectedWorktreeChat.worktreeLocalId === effectiveTarget.worktreeLocalId
    ) {
      return selectedWorktreeChat;
    }
    const selectedChatSurvivedPromotion = state.chatSummaries.some(
      (chat) =>
        chat.chatId === selectedWorktreeChat.chatId &&
        chat.workspaceLocalId === effectiveTarget.workspaceLocalId &&
        chat.worktreeLocalId === effectiveTarget.worktreeLocalId,
    );
    return selectedChatSurvivedPromotion
      ? {
          worktreeLocalId: effectiveTarget.worktreeLocalId,
          chatId: selectedWorktreeChat.chatId,
        }
      : selectedWorktreeChat;
  }, [effectiveTarget, selectedWorktreeChat, state.chatSummaries]);

  useEffect(() => {
    if (
      effectiveTarget.kind !== 'worktree' ||
      effectiveSelectedWorktreeChat === undefined ||
      effectiveSelectedWorktreeChat === selectedWorktreeChat
    ) {
      return;
    }
    writePersistedRemoteControlChatId(
      sessionId,
      effectiveTarget.workspaceLocalId,
      effectiveTarget.worktreeLocalId,
      effectiveSelectedWorktreeChat.chatId,
    );
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedWorktreeChat(effectiveSelectedWorktreeChat);
  }, [
    effectiveSelectedWorktreeChat,
    effectiveTarget,
    selectedWorktreeChat,
    sessionId,
  ]);
  const workspaceScopedCommandsDisabled = (
    workspaceLocalId: string | undefined,
  ): boolean => {
    if (commandsDisabled) return true;
    if (!isWorkspaceCommandDisabled || !workspaceLocalId) return false;
    return isWorkspaceCommandDisabled(workspaceLocalId);
  };
  const targetWorkspaceLocalId =
    effectiveTarget.kind === 'workspace' || effectiveTarget.kind === 'worktree'
      ? effectiveTarget.workspaceLocalId
      : undefined;
  const scriptReviewWorktreeFor = (workspaceLocalId: string): string | null => {
    if (
      effectiveTarget.kind === 'worktree' &&
      effectiveTarget.workspaceLocalId === workspaceLocalId
    )
      return effectiveTarget.worktreeLocalId;
    const worktrees = state.worktrees.filter(
      (worktree) => worktree.workspaceLocalId === workspaceLocalId,
    );
    return worktrees.length === 1 ? (worktrees[0]?.localId ?? null) : null;
  };
  useRemoteControlScriptActionsToasts(
    scriptActions,
    toastStore,
    (workspaceLocalId) =>
      scriptReviewToastWorktree(
        state.worktrees,
        workspaceLocalId,
        effectiveTarget.kind === 'worktree' &&
          effectiveTarget.workspaceLocalId === workspaceLocalId
          ? effectiveTarget.worktreeLocalId
          : null,
      ),
  );
  const effectiveWorktreeChatSummaries =
    effectiveTarget.kind === 'worktree'
      ? selectWorktreeChatSummaries(state, effectiveTarget.worktreeLocalId)
      : [];
  const effectiveWorktreeChatId =
    effectiveTarget.kind === 'worktree'
      ? effectiveSelectedWorktreeChat?.worktreeLocalId ===
        effectiveTarget.worktreeLocalId
        ? effectiveSelectedWorktreeChat.chatId
        : (effectiveWorktreeChatSummaries.find(
            (summary) => summary.active === true,
          )?.chatId ??
          effectiveWorktreeChatSummaries[0]?.chatId ??
          state.chatMessages.find(
            (message) =>
              message.scope === 'worktree' &&
              message.worktreeLocalId === effectiveTarget.worktreeLocalId,
          )?.localChatId)
      : undefined;
  const activeChatId =
    effectiveTarget.kind === 'standalone-chat'
      ? effectiveTarget.standaloneChatId
      : effectiveWorktreeChatId;
  const chatScopedCommandsDisabled = (
    workspaceLocalId: string | undefined,
    chatId: string | undefined,
  ): boolean => {
    const chatOverride = isChatCommandDisabled?.(chatId);
    return chatOverride ?? workspaceScopedCommandsDisabled(workspaceLocalId);
  };
  const handleSelectedWorktreeChatIdChange = useCallback(
    (chatId: string | undefined, change?: ChatSelectionChange): void => {
      if (effectiveTarget.kind !== 'worktree' || chatId === undefined) {
        setSelectedWorktreeChat(undefined);
        return;
      }
      if (change?.automatic !== true) markChatRouteNavigation();
      const next = {
        worktreeLocalId: effectiveTarget.worktreeLocalId,
        chatId,
      };
      setSelectedWorktreeChat(
        change?.automatic === true
          ? markImplicitWorktreeChatSelection(next)
          : next,
      );
    },
    [effectiveTarget, markChatRouteNavigation],
  );

  const { isHydratingScope, isScopeReady } = useRemoteControlStateRequest({
    sessionId,
    target: effectiveTarget,
    activeTab: 'chat',
    commandsDisabled,
    completedCommandIds: state.completedCommandIds,
    failedCommandErrors: state.failedCommandErrors,
    scopeVisible: !newTaskOpen && centerOverlay === null,
    send: onSendCommand,
  });
  const landOnQuestionChat = useCallback(
    (chatId: string): void => {
      handleSelectedWorktreeChatIdChange(chatId, { automatic: true });
    },
    [handleSelectedWorktreeChatIdChange],
  );
  useRemoteControlQuestionLanding({
    entry:
      !newTaskOpen &&
      centerOverlay === null &&
      effectiveTarget.kind === 'worktree'
        ? {
            workspaceLocalId: effectiveTarget.workspaceLocalId,
            worktreeLocalId: effectiveTarget.worktreeLocalId,
          }
        : null,
    summaries:
      effectiveTarget.kind === 'worktree'
        ? effectiveWorktreeChatSummaries.filter(
            (summary) =>
              summary.workspaceLocalId === effectiveTarget.workspaceLocalId,
          )
        : [],
    selection: selectedWorktreeChat,
    currentChatId: effectiveWorktreeChatId,
    hydrating: !isScopeReady,
    openedOnChat: (chatRoute?.initialChatId ?? null) !== null,
    onLand: landOnQuestionChat,
  });
  const handleCloseAppAdvisor = useCallback((): void => {
    setAppAdvisorSettingsOpen(false);
    setAppAdvisorOpen(false);
  }, [setAppAdvisorOpen]);
  const handleLoadAppAdvisorSettings = useCallback(async () => {
    if (remoteAuthorityId === null) return null;
    return (
      remoteControlClient?.loadRemoteOrchestratorSettings(remoteAuthorityId) ??
      null
    );
  }, [remoteAuthorityId, remoteControlClient]);

  const menuActivityReadAtRef = useRef(new Map<string, number>());
  const readMenuRowActivity = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): void => {
      if (commandsDisabled) return;
      const key = `${sessionId}\0${workspaceLocalId}\0${worktreeLocalId}`;
      const reads = menuActivityReadAtRef.current;
      const now = Date.now();
      const readAt = reads.get(key);
      if (readAt !== undefined && now - readAt < MENU_ACTIVITY_READ_INTERVAL_MS)
        return;
      reads.set(key, now);
      const forget = (): void => {
        if (reads.get(key) === now) reads.delete(key);
      };
      const target = { workspaceLocalId, worktreeLocalId };
      void onSendCommand({
        type: 'portal.state.request',
        target,
        payload: { scope: 'scripts', target },
      }).then((result) => {
        if (result.error) forget();
      }, forget);
    },
    [commandsDisabled, onSendCommand, sessionId],
  );
  const actionHydrationRef = useRef<{
    sessionId: string;
    issued: Set<string>;
    chatSummaryAttempts: number;
  }>({ sessionId, issued: new Set(), chatSummaryAttempts: 0 });
  const [chatSearchHydration, setChatSearchHydration] = useState<{
    requested: boolean;
    commandId?: string;
  }>({ requested: false });
  useEffect(() => {
    if (actionHydrationRef.current.sessionId !== sessionId) {
      actionHydrationRef.current = {
        sessionId,
        issued: new Set(),
        chatSummaryAttempts: 0,
      };
      setChatSearchHydration({ requested: false });
    }
    if (commandsDisabled) return;
    const hydrationSession = actionHydrationRef.current;

    const sendHydration = (
      key: string,
      request: Parameters<typeof onSendCommand>[0],
    ): void => {
      if (hydrationSession.issued.has(key)) return;
      hydrationSession.issued.add(key);
      void onSendCommand(request)
        .then((result) => {
          if (result.error) {
            hydrationSession.issued.delete(key);
          }
        })
        .catch(() => {
          hydrationSession.issued.delete(key);
        });
    };

    if (
      sessionCapabilities?.[
        REMOTE_CONTROL_CAPABILITY_WORKTREE_CHAT_SUMMARIES_SCOPE
      ] === true &&
      !hydrationSession.issued.has('worktree_chat_summaries') &&
      hydrationSession.chatSummaryAttempts < MAX_CHAT_SUMMARY_HYDRATION_ATTEMPTS
    ) {
      hydrationSession.issued.add('worktree_chat_summaries');
      hydrationSession.chatSummaryAttempts += 1;
      setChatSearchHydration({ requested: true });
      void onSendCommand({
        type: 'portal.state.request',
        payload: { scope: 'worktree_chat_summaries' },
      })
        .then((result) => {
          if (actionHydrationRef.current !== hydrationSession) return;
          if (result.error) {
            hydrationSession.issued.delete('worktree_chat_summaries');
            setChatSearchHydration({ requested: false });
            return;
          }
          setChatSearchHydration({
            requested: true,
            commandId: result.commandId,
          });
        })
        .catch(() => {
          if (actionHydrationRef.current !== hydrationSession) return;
          hydrationSession.issued.delete('worktree_chat_summaries');
          setChatSearchHydration({ requested: false });
        });
    }

    if (
      sessionCapabilities?.[
        REMOTE_CONTROL_CAPABILITY_WORKTREE_ACTIONS_SCOPE
      ] === true
    ) {
      sendHydration('worktree_actions', {
        type: 'portal.state.request',
        payload: { scope: 'worktree_actions' },
      });
      return;
    }

    for (const worktree of state.worktrees) {
      if (worktree.pipelineStatus === undefined) continue;
      sendHydration(
        `pipelines:${worktree.workspaceLocalId}:${worktree.localId}`,
        {
          type: 'portal.state.request',
          target: {
            workspaceLocalId: worktree.workspaceLocalId,
            worktreeLocalId: worktree.localId,
          },
          payload: {
            scope: 'pipelines',
            target: {
              workspaceLocalId: worktree.workspaceLocalId,
              worktreeLocalId: worktree.localId,
            },
          },
        },
      );
    }
  }, [
    chatSearchHydration.requested,
    commandsDisabled,
    onSendCommand,
    sessionCapabilities,
    sessionId,
    state.worktrees,
  ]);

  useEffect(() => {
    const commandId = chatSearchHydration.commandId;
    if (commandId === undefined) return;
    if (state.failedCommandErrors[commandId] === undefined) return;
    actionHydrationRef.current.issued.delete('worktree_chat_summaries');
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setChatSearchHydration({ requested: false });
  }, [chatSearchHydration.commandId, state.failedCommandErrors]);

  const panelHydrating = hydrating || isHydratingScope;

  const requestNewTaskWorktreeState = useCallback(
    async (request: {
      workspaceLocalId: string;
      worktreeLocalId: string;
    }): Promise<{ commandId: string }> => {
      const result = await onSendCommand({
        type: 'portal.state.request',
        target: request,
        payload: { scope: 'worktree', target: request, refresh: true },
      });
      if (result.error) {
        throw new Error(result.error);
      }
      return { commandId: result.commandId };
    },
    [onSendCommand],
  );

  const applySelection = (next: RemoteControlSidebarTarget): void => {
    setOpening((count) => count + 1);
    setCodeSelection(null);
    setNewTaskOpen(false);
    setRequestedWorktreeChat(null);
    setChatsDraft(null);
    setAppAdvisorOpen(false);
    setPendingCreatedWorktree((pending) =>
      pending ? { ...pending, autoSelect: false } : null,
    );
    targetSelection.select(next);
  };
  const handleSelect = (next: RemoteControlSidebarTarget): void => {
    markUserChatRouteNavigation();
    onCloseArchived?.();
    if (next.kind === 'workspace') requestWorkspace(next.workspaceLocalId);
    applySelection(next);
  };
  const handleSelectRef = useRef(handleSelect);
  useEffect(() => {
    handleSelectRef.current = handleSelect;
  });

  const workspaceIdsKey = state.workspaces
    .map((workspace) => workspace.localId)
    .join('\n');
  const agentSentSenderOpener = useMemo<AgentSentSenderOpener>(() => {
    const workspaceIds = new Set(workspaceIdsKey.split('\n'));
    return {
      canOpen: (sender) => canOpenAgentSentSender(sender, workspaceIds),
      open: (sender) => {
        if (sender.kind === 'pipeline' || sender.kind === 'cloud_chat') return;
        if (sender.kind === 'bot') {
          onCloseArchived?.();
          setSelectedAppAdvisorWorkEntryId(sender.taskId);
          setAppAdvisorChatRequest({ chatId: sender.chatId });
          setAppAdvisorOpen(true);
          return;
        }
        if (sender.projectType === 'cowork') {
          handleSelectRef.current({
            kind: 'standalone-chat',
            standaloneChatId: sender.chatId,
          });
          return;
        }
        handleSelectRef.current({
          kind: 'worktree',
          workspaceLocalId: sender.projectId,
          worktreeLocalId: sender.taskId,
        });
        setSelectedWorktreeChat({
          worktreeLocalId: sender.taskId,
          chatId: sender.chatId,
        });
      },
    };
  }, [workspaceIdsKey, onCloseArchived, setAppAdvisorOpen]);

  useEffect(() => {
    if (
      workspaceLanding === null ||
      landedWorkspace?.requestId === workspaceLanding.requestId ||
      !state.workspaces.some(
        (workspace) => workspace.localId === workspaceLanding.localId,
      )
    ) {
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLandedWorkspace(workspaceLanding);
    markUserChatRouteNavigation();
    onCloseArchived?.();
    setCodeSelection(null);
    setAppAdvisorOpen(false);
    setOpenDrawer(null);
    setChatsDraft(null);
    targetSelection.select({
      kind: 'workspace',
      workspaceLocalId: workspaceLanding.localId,
    });
    setNewTaskOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceLanding, landedWorkspace, state.workspaces]);

  const landedWorktreeRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      worktreeLanding === null ||
      landedWorktreeRequestRef.current === worktreeLanding.requestId ||
      !state.worktrees.some(
        (worktree) =>
          worktree.localId === worktreeLanding.worktreeLocalId &&
          worktree.workspaceLocalId === worktreeLanding.workspaceLocalId,
      )
    ) {
      return;
    }
    landedWorktreeRequestRef.current = worktreeLanding.requestId;
    handleSelectRef.current({
      kind: 'worktree',
      workspaceLocalId: worktreeLanding.workspaceLocalId,
      worktreeLocalId: worktreeLanding.worktreeLocalId,
    });
  }, [worktreeLanding, state.worktrees]);

  const handleDrawerOpenCode = (
    selection: RemoteControlCodeViewerSelection,
  ): void => {
    openCodeViewer(selection);
    setOpenDrawer(null);
  };

  const refreshCreatedWorktreeOverview = useCallback(
    async (
      requestId: number,
      timeoutMs?: number,
      preservePendingNotice = false,
    ): Promise<void> => {
      setPendingCreatedWorktree((current) =>
        current?.requestId === requestId
          ? {
              ...current,
              refreshingOverview: true,
              refreshCommandId: undefined,
              refreshError: preservePendingNotice
                ? current.refreshError
                : undefined,
            }
          : current,
      );
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const commandPromise = onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'overview', refresh: true },
        });
        const result = await (timeoutMs === undefined
          ? commandPromise
          : Promise.race([
              commandPromise,
              new Promise<never>((_, reject) => {
                timeoutId = setTimeout(
                  () =>
                    reject(
                      new Error(
                        "Couldn't refresh the project overview before it timed out.",
                      ),
                    ),
                  timeoutMs,
                );
              }),
            ]));
        if (result.error) throw new Error(result.error);
        setPendingCreatedWorktree((current) =>
          current?.requestId === requestId
            ? { ...current, refreshCommandId: result.commandId }
            : current,
        );
      } catch (refreshError) {
        const message =
          refreshError instanceof Error
            ? refreshError.message
            : "Couldn't refresh the project overview.";
        setPendingCreatedWorktree((current) =>
          current?.requestId === requestId
            ? { ...current, refreshingOverview: false, refreshError: message }
            : current,
        );
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    },
    [onSendCommand],
  );

  useEffect(() => {
    if (
      !pendingCreatedWorktree?.restored ||
      pendingCreatedWorktree.refreshingOverview ||
      pendingCreatedWorktree.refreshCommandId ||
      pendingCreatedWorktree.refreshError
    ) {
      return;
    }
    const requestId = pendingCreatedWorktree.requestId;
    queueMicrotask(() => {
      void refreshCreatedWorktreeOverview(
        requestId,
        NEW_TASK_CREATE_TIMEOUT_MS,
      );
    });
  }, [pendingCreatedWorktree, refreshCreatedWorktreeOverview]);

  const requestCreateWorktree = async (
    workspaceLocalId: string,
    options: {
      baseWorktreeId?: string;
      forkOpenTabs?: boolean;
      submission?: RemoteControlNewTaskDraft;
      autoSelect?: boolean;
      sidebarItemGroupId?: string;
      worktreeId?: string;
      retryChatId?: string;
      onCreatedId?: (worktreeId: string) => void;
    } = {},
  ): Promise<string | undefined> => {
    if (commandsDisabled) {
      throw new Error(`${REMOTE_CONTROL_LABEL} is disconnected.`);
    }
    if (createInFlight.current) {
      throw new WorktreeCreateAlreadyInFlightError();
    }
    const confirmCreatedItem = options.sidebarItemGroupId
      ? sidebarGroups.captureCreatedItem(
          { workspaceLocalId },
          options.sidebarItemGroupId,
        )
      : undefined;
    createInFlight.current = true;
    const requestId = ++nextCreateRequestId.current;
    const retryClaim = retryCreateChatId.current;
    const claimSettled =
      retryClaim !== null &&
      state.chatSummaries.some(
        (summary) =>
          summary.workspaceLocalId === retryClaim.workspaceLocalId &&
          cloudExternalIdOf(summary.chatId) === retryClaim.chatId &&
          state.worktrees.some(
            (worktree) =>
              worktree.workspaceLocalId === retryClaim.workspaceLocalId &&
              worktree.localId === summary.worktreeLocalId &&
              worktree.setupPhase !== 'git-pending' &&
              worktree.healthIssue?.status !== 'broken',
          ),
      );
    const sameSubmission =
      options.submission !== undefined &&
      (options.submission === retryClaim?.submission ||
        (isCloudLocalId(workspaceLocalId) &&
          pendingCreatedWorktree?.firstMessageUnconfirmed === true &&
          pendingCreatedWorktree.canonicalChatId === retryClaim?.chatId &&
          sendsAsCloudFirstMessage(options.submission)));
    const chatId =
      options.submission?.tryItLaunch?.chatId ??
      options.retryChatId ??
      (retryClaim?.workspaceLocalId === workspaceLocalId &&
      (!claimSettled || sameSubmission)
        ? retryClaim.chatId
        : generateClientChatId());
    const recoverySubmission =
      isCloudLocalId(workspaceLocalId) &&
      pendingCreatedWorktree?.firstMessageUnconfirmed === true &&
      pendingCreatedWorktree.canonicalChatId === chatId
        ? (pendingCreatedWorktree.submission ?? options.submission)
        : options.submission;
    retryCreateChatId.current = {
      workspaceLocalId,
      chatId,
      ...(recoverySubmission ? { submission: recoverySubmission } : {}),
    };
    const existingWorktreeIds = state.worktrees
      .filter((w) => w.workspaceLocalId === workspaceLocalId)
      .map((w) => w.localId);
    const pending = {
      requestId,
      workspaceLocalId,
      existingWorktreeIds,
      canonicalChatId: chatId,
      ...(recoverySubmission ? { submission: recoverySubmission } : {}),
      autoSelect: options.autoSelect ?? true,
    };
    setPendingCreatedWorktree(pending);
    let completionTimedOut = false;
    const completionPromise = new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        completionTimedOut = true;
        pendingCreateCompletions.current.delete(requestId);
        const timeoutError = new WorktreeCreatePendingError();
        setPendingCreatedWorktree((current) =>
          current?.requestId === requestId
            ? {
                ...current,
                refreshingOverview: false,
                refreshCommandId: undefined,
                refreshError: timeoutError.message,
              }
            : current,
        );
        reject(timeoutError);
      }, NEW_TASK_CREATE_TIMEOUT_MS);
      pendingCreateCompletions.current.set(requestId, {
        timeoutId,
        resolve: () => {
          clearTimeout(timeoutId);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timeoutId);
          reject(error);
        },
      });
    });
    const responseTimeout = completionPromise.then<never>(
      () => new Promise<never>(() => {}),
    );
    let commandId: string | undefined;
    let receivedCreateResponse = false;
    try {
      const result = await Promise.race([
        onSendCommand(
          buildRemoteControlWorktreeCreateCommand({
            workspaceLocalId,
            existingWorktreeIds,
            chatId,
            ...(options.worktreeId === undefined
              ? {}
              : { worktreeId: options.worktreeId }),
            sidebarItemGroupId: options.sidebarItemGroupId,
            baseWorktreeId: options.baseWorktreeId,
            forkOpenTabs: options.forkOpenTabs,
            submission: options.submission,
            holdFirstMessage:
              options.submission !== undefined &&
              isCloudLocalId(workspaceLocalId) &&
              sendsAsCloudFirstMessage(options.submission),
          }),
        ),
        responseTimeout,
      ]);
      receivedCreateResponse = true;
      if (result.error) {
        const firstMessageUnconfirmed =
          result.result?.firstMessageUnconfirmed === true;
        setPendingCreatedWorktree((current) =>
          current?.requestId === requestId
            ? {
                ...current,
                firstMessageUnconfirmed,
                submission: firstMessageUnconfirmed
                  ? current.submission
                  : options.submission,
              }
            : current,
        );
        throw new Error(result.error);
      }
      commandId = result.commandId;
      const createdWorktreeId =
        result.result && typeof result.result.id === 'string'
          ? result.result.id
          : undefined;
      const firstMessageHeld = result.result?.firstMessageHeld === true;
      if (createdWorktreeId) confirmCreatedItem?.(createdWorktreeId);
      setPendingCreatedWorktree((current) =>
        current?.requestId === requestId
          ? {
              ...current,
              commandId,
              ...(createdWorktreeId ? { createdWorktreeId } : {}),
              ...(firstMessageHeld ? { firstMessageHeld: true } : {}),
            }
          : current,
      );
      if (createdWorktreeId) options.onCreatedId?.(createdWorktreeId);
      await completionPromise;
      return createdWorktreeId;
    } catch (error) {
      if (!receivedCreateResponse) {
        const message =
          error instanceof Error ? error.message : "Couldn't create the task.";
        setPendingCreatedWorktree((current) =>
          current?.requestId === requestId
            ? { ...current, ambiguousCreateError: message }
            : current,
        );
        void refreshCreatedWorktreeOverview(
          requestId,
          undefined,
          completionTimedOut,
        );
        return completionPromise.then(() => undefined);
      }
      if (completionTimedOut) {
        throw error;
      }
      const completion = pendingCreateCompletions.current.get(requestId);
      if (completion) clearTimeout(completion.timeoutId);
      pendingCreateCompletions.current.delete(requestId);
      createInFlight.current = false;
      const message =
        error instanceof Error ? error.message : "Couldn't create the task.";
      const openedWhileCreating = openedHeldCreates.current.delete(requestId);
      if (openedWhileCreating) setNewTaskOpen(true);
      setPendingCreatedWorktree((current) =>
        current?.requestId !== requestId
          ? current
          : current.submission && (!current.autoSelect || openedWhileCreating)
            ? {
                ...current,
                commandId: undefined,
                createdWorktreeId: undefined,
                createError: message,
                refreshingOverview: false,
                refreshCommandId: undefined,
                refreshError: undefined,
              }
            : null,
      );
      throw error;
    }
  };

  const handleCreateWorktree = (
    workspaceLocalId: string,
    groupId?: string,
    createOptions?: WorktreeCreateOptions,
  ): Promise<WorktreeCreateResult> => {
    onCloseArchived?.();
    if (groupId && !canMutateGroups({ workspaceLocalId }))
      return Promise.reject(
        new Error('Sidebar grouping is unavailable on this desktop.'),
      );
    return new Promise<WorktreeCreateResult>((resolve, reject) => {
      let reported = false;
      requestCreateWorktree(workspaceLocalId, {
        ...(createOptions?.worktreeId === undefined
          ? {}
          : { worktreeId: createOptions.worktreeId }),
        sidebarItemGroupId: groupId,
        autoSelect: false,
        onCreatedId: (worktreeId) => {
          reported = true;
          resolve({ status: 'completed', worktreeId });
        },
      }).then(
        (createdWorktreeId) => {
          if (reported) return;
          resolve(
            createdWorktreeId === undefined
              ? { status: 'pending' }
              : { status: 'completed', worktreeId: createdWorktreeId },
          );
        },
        (error: unknown) => {
          if (!reported) {
            reject(error);
            return;
          }
          toastStore.add({
            type: 'warning',
            message:
              error instanceof Error
                ? error.message
                : 'Worktree could not be created. Try again.',
          });
        },
      );
    });
  };
  const handleCreateBranchWorktree = (
    workspaceLocalId: string,
    baseWorktreeId?: string,
  ): Promise<WorktreeCreateResult> => {
    onCloseArchived?.();
    return requestCreateWorktree(workspaceLocalId, {
      baseWorktreeId,
      forkOpenTabs: baseWorktreeId !== undefined,
      autoSelect: false,
    }).then(() => ({ status: 'pending' }));
  };

  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const stageNewTaskAttachments = useCallback(
    (chatId: string, files: readonly File[], remote: boolean) =>
      attachmentDeliveries.current.stage({
        chatId,
        files,
        remote,
        webCore,
      }),
    [webCore],
  );

  const canopyClient = useCanopyClient();
  useRemoteControlModPanePanelSync(sessionId);
  const capabilitiesForWorkspace = useCallback(
    (workspaceLocalId: string) =>
      canopyClient.capabilitiesFor?.(workspaceLocalId) ??
      canopyClient.capabilities,
    [canopyClient],
  );
  const targetFilesOnly =
    targetWorkspaceLocalId !== undefined &&
    offersFilesOnly(capabilitiesForWorkspace(targetWorkspaceLocalId));
  const requestCreateCoworkChat = async (
    submission: RemoteControlNewTaskDraft,
    startedAt: number,
  ): Promise<void> => {
    if (commandsDisabled) {
      throw new Error(`${REMOTE_CONTROL_LABEL} is disconnected.`);
    }
    const chatId =
      chatsDraft?.workspaceLocalId === submission.workspaceLocalId
        ? chatsDraft.chatId
        : retryCoworkChatId.current?.workspaceLocalId ===
            submission.workspaceLocalId
          ? retryCoworkChatId.current.chatId
          : generateClientChatId();
    retryCoworkChatId.current = {
      workspaceLocalId: submission.workspaceLocalId,
      chatId,
    };
    const files = submission.cloudAttachmentFiles ?? [];
    let delivery:
      | Awaited<ReturnType<typeof stageNewTaskAttachments>>
      | undefined;
    let rebound: {
      text: string;
      fileReferences: RemoteControlChatFileReference[];
    } = {
      text: submission.text,
      fileReferences: [],
    };
    if (
      files.length > 0 ||
      submission.fileReferences.length > 0 ||
      submission.executionHarness
    ) {
      if (
        (files.length > 0 || submission.fileReferences.length > 0) &&
        capabilitiesForWorkspace(submission.workspaceLocalId)
          .standaloneChatCreate !== true
      )
        throw new Error(
          'Update the desktop app and reconnect to send files in a new chat. Text messages still work.',
        );
      const created = await onSendCommand({
        type: 'portal.standalone_chat.create',
        target: { standaloneChatLocalId: chatId },
        payload: {
          projectLocalId: submission.workspaceLocalId,
          chatId,
          ...(chatsDraft?.workspaceLocalId === submission.workspaceLocalId &&
          chatsDraft.sidebarItemGroupId
            ? { sidebarItemGroupId: chatsDraft.sidebarItemGroupId }
            : {}),
        },
      });
      if (
        created.error ||
        created.result?.ok !== true ||
        created.result.chatId !== chatId ||
        created.result.projectLocalId !== submission.workspaceLocalId ||
        typeof created.result.projectId !== 'string' ||
        created.result.projectId.length === 0 ||
        typeof created.result.worktreeId !== 'string' ||
        created.result.worktreeId.length === 0
      ) {
        throw new Error(
          created.error ??
            'Desktop chat creation has not been confirmed. Your attachments have not been uploaded.',
        );
      }
      rebound = await rebindNewTaskFileReferences({
        text: submission.text,
        fileReferences: submission.fileReferences,
        source: submission.fileReferenceSource,
        destination: {
          projectId: created.result.projectId,
          worktreeId: created.result.worktreeId,
        },
        sendCommand: onSendCommand,
      });
      if (hasNewTaskFiles(submission))
        delivery = await stageNewTaskAttachments(chatId, files, true);
    }
    if (submission.executionHarness && submission.model) {
      await applyNewTaskModelHarness({
        model: submission.model,
        executionHarness: submission.executionHarness,
        workspaceLocalId: submission.workspaceLocalId,
        chatId,
        sendCommand: onSendCommand,
      });
    }
    const modelConfig: { thinkingLevel?: string; fastMode?: boolean } = {};
    if (submission.thinkingLevel !== undefined) {
      modelConfig.thinkingLevel = submission.thinkingLevel;
    }
    if (submission.fastMode !== undefined) {
      modelConfig.fastMode = submission.fastMode;
    }
    const hasModelConfig = Object.keys(modelConfig).length > 0;
    const sendSignature = JSON.stringify({
      projectLocalId: submission.workspaceLocalId,
      chatId,
      message: submission.text,
      fileReferences: rebound.fileReferences,
      modelConfig,
      model: submission.model,
      providerType: submission.providerType,
      executionHarness: submission.executionHarness,
    });
    if (delivery?.sendStarted && delivery.sendSignature !== sendSignature)
      throw new RetryableNewTaskDeliveryError(
        'Check the previous send in that chat before changing this draft. Try the original draft again to check its result.',
      );
    if (delivery) {
      delivery.sendSignature = sendSignature;
      delivery.sendStarted = true;
    }
    const confirmCreatedItem =
      chatsDraft?.workspaceLocalId === submission.workspaceLocalId &&
      chatsDraft.sidebarItemGroupId
        ? sidebarGroups.captureCreatedItem(
            { workspaceLocalId: submission.workspaceLocalId },
            chatsDraft.sidebarItemGroupId,
          )
        : undefined;
    const userMessageId = delivery?.userMessageId ?? generateClientChatId();
    const response = await onSendCommand({
      type: 'portal.standalone_chat.send',
      target: { standaloneChatLocalId: chatId },
      payload: {
        projectLocalId: submission.workspaceLocalId,
        ...(chatsDraft?.workspaceLocalId === submission.workspaceLocalId &&
        chatsDraft.sidebarItemGroupId
          ? { sidebarItemGroupId: chatsDraft.sidebarItemGroupId }
          : {}),
        chatId,
        message: rebound.text,
        userMessageId,
        ...(delivery ? { cloudAttachments: delivery.attachments } : {}),
        ...(submission.fileReferences.length > 0
          ? { fileReferences: rebound.fileReferences }
          : {}),
        ...(submission.thinkingLevel !== undefined
          ? { thinkingLevel: submission.thinkingLevel }
          : {}),
        ...(hasModelConfig ? { modelConfig } : {}),
        ...(submission.model && !submission.executionHarness
          ? { model: submission.model }
          : {}),
        ...(submission.providerType && !submission.executionHarness
          ? { providerType: submission.providerType }
          : {}),
      },
    });
    if (response.error) {
      retryCoworkChatId.current = {
        workspaceLocalId: submission.workspaceLocalId,
        chatId,
      };
      throw new Error(response.error);
    }
    const confirmed = response.ok === true;
    if (confirmed) confirmCreatedItem?.(chatId);
    const timeoutMessage = confirmed
      ? 'The chat was created on the desktop but has not synced here yet. Check the sidebar for the new chat; your draft is preserved.'
      : 'Chat creation is still pending on the desktop. Check the sidebar for the new chat before retrying to avoid a duplicate.';
    const completion = new Promise<void>((resolve, reject) => {
      pendingCoworkCompletion.current = {
        chatId,
        resolve,
        reject,
        timeoutId: setTimeout(() => {
          pendingCoworkCompletion.current = null;
          retryCoworkChatId.current = {
            workspaceLocalId: submission.workspaceLocalId,
            chatId,
          };
          setPendingCreatedCoworkChat(null);
          reject(new Error(timeoutMessage));
        }, NEW_TASK_CREATE_TIMEOUT_MS),
      };
    });
    setPendingCreatedCoworkChat({
      chatId,
      startedAt,
      userMessageId,
      workspaceLocalId: submission.workspaceLocalId,
      commandId: response.commandId,
    });
    void onSendCommand({
      type: 'portal.state.request',
      payload: {
        scope: 'standalone_chat',
        target: {
          projectLocalId: submission.workspaceLocalId,
          standaloneChatLocalId: chatId,
        },
        refresh: true,
      },
    }).catch(() => {});
    await completion;
    attachmentDeliveries.current.forget(chatId);
  };

  const handleSubmitNewTask = async (
    submission: RemoteControlNewTaskDraft,
    startedAt: number,
  ): Promise<void> => {
    const workspace = state.workspaces.find(
      (candidate) => candidate.localId === submission.workspaceLocalId,
    );
    if (!workspace) {
      throw new Error(
        'The selected project is no longer available. Choose another project and try again.',
      );
    }
    if (
      chatsDraft &&
      chatsDraft.workspaceLocalId !== submission.workspaceLocalId
    ) {
      setChatsDraft(null);
    }
    if (workspaceLayout(workspace) === 'flat') {
      await requestCreateCoworkChat(submission, startedAt);
      return;
    }
    if (
      !isCloudLocalId(submission.workspaceLocalId) &&
      !(submission.mode === 'pipeline' && submission.pipelineId) &&
      hasNewTaskFiles(submission) &&
      capabilitiesForWorkspace(submission.workspaceLocalId)
        .chatCreateTabSettings !== true
    )
      throw new Error(NEW_TASK_FILES_NEED_DESKTOP_UPDATE);
    await requestCreateWorktree(submission.workspaceLocalId, {
      baseWorktreeId: submission.baseWorktreeId,
      submission,
    });
  };

  const retrySavedNewTaskCreate = (): void => {
    const pending = pendingCreatedWorktree;
    if (!pending?.submission || !pending.createError) return;
    void requestCreateWorktree(pending.workspaceLocalId, {
      baseWorktreeId: pending.submission.baseWorktreeId,
      submission: pending.submission,
      retryChatId: pending.canonicalChatId,
      autoSelect: false,
    }).catch(() => {});
  };

  const dispatchNewTaskSubmission = useCallback(
    async (
      submission: RemoteControlNewTaskDraft,
      worktreeLocalId: string,
      targetRoots: RemoteControlFileRootEntity[],
      canonicalChatId?: string,
      attachmentChatId?: string,
    ): Promise<string> => {
      let rewritten: {
        text: string;
        fileReferences: RemoteControlChatFileReference[];
      } = {
        text: submission.text,
        fileReferences: [],
      };
      const remote = !isCloudLocalId(worktreeLocalId);
      const createRemoteChat =
        remote &&
        (capabilitiesForWorkspace(submission.workspaceLocalId)
          .chatCreateTabSettings === true ||
          submission.executionHarness !== undefined);
      if (!remote) {
        const cloudDraft = rewriteNewTaskFileReferences({
          text: submission.text,
          fileReferences: submission.fileReferences,
          sourceRoots: submission.fileReferenceSourceRoots ?? [],
          targetRoots,
        });
        rewritten = {
          text: cloudDraft.text,
          fileReferences: cloudFileReferencesForMessage(
            cloudDraft.fileReferences,
          ),
        };
      }
      if (submission.mode === 'pipeline' && submission.pipelineId) {
        if (remote) {
          const rebound = await rebindNewTaskFileReferences({
            text: submission.text,
            fileReferences: submission.fileReferences,
            source: submission.fileReferenceSource,
            destination: {
              projectId: submission.workspaceLocalId,
              worktreeId: worktreeLocalId,
            },
            sendCommand: onSendCommand,
          });
          rewritten = rebound;
        }
        const response = await onSendCommand(
          buildPipelineRunCommandById(
            submission.pipelineId,
            submission.workspaceLocalId,
            worktreeLocalId,
            {
              eventName: 'task_ready',
              eventData: { task_ready: { task_text: rewritten.text } },
              ...(remote && rewritten.fileReferences.length > 0
                ? { fileReferences: rewritten.fileReferences }
                : {}),
              ...(submission.pipelineInputs
                ? { inputs: submission.pipelineInputs }
                : {}),
              ...(submission.pipelineRevision
                ? { expectedRevision: submission.pipelineRevision }
                : {}),
              ...(submission.pipelineRevision &&
              submission.pipelineDefinitionWorktreeId
                ? {
                    definitionWorktreeId:
                      submission.pipelineDefinitionWorktreeId,
                  }
                : {}),
              ...(submission.thinkingLevel !== undefined ||
              submission.fastMode !== undefined
                ? {
                    modelConfig: {
                      ...(submission.thinkingLevel !== undefined
                        ? { thinkingLevel: submission.thinkingLevel }
                        : {}),
                      ...(submission.fastMode !== undefined
                        ? { fastMode: submission.fastMode }
                        : {}),
                    },
                  }
                : {}),
            },
          ),
        );
        if (response.error) throw new Error(response.error);
        return response.commandId;
      }
      const stagedCloudFiles = submission.cloudAttachmentFiles ?? [];
      if (remote && !createRemoteChat && hasNewTaskFiles(submission))
        throw new Error(NEW_TASK_FILES_NEED_DESKTOP_UPDATE);
      const cloudAttachmentChatId = !remote
        ? (attachmentChatId ?? cloudExternalIdOf(worktreeLocalId))
        : createRemoteChat
          ? canonicalChatId
          : undefined;
      if (
        (createRemoteChat || hasNewTaskFiles(submission)) &&
        !cloudAttachmentChatId
      )
        throw new Error(
          'The created chat is not available yet. Your message remains in the draft.',
        );
      if (createRemoteChat) {
        const created = await onSendCommand({
          type: 'portal.chat.create_tab',
          target: {
            workspaceLocalId: submission.workspaceLocalId,
            worktreeLocalId,
          },
          payload: {
            projectId: submission.workspaceLocalId,
            worktreeId: worktreeLocalId,
            chatId: cloudAttachmentChatId,
            ...(submission.model && !submission.executionHarness
              ? { model: submission.model }
              : {}),
            ...(submission.model &&
            !submission.executionHarness &&
            submission.providerType
              ? { providerType: submission.providerType }
              : {}),
            ...(submission.pluginSelections
              ? { pluginSelections: submission.pluginSelections }
              : {}),
          },
        });
        if (
          created.error ||
          (created.result?.outcome !== 'applied' &&
            created.result?.outcome !== 'already_applied')
        )
          throw new RetryableNewTaskDeliveryError(
            created.error ??
              'Desktop chat creation has not been confirmed. Your draft has not been sent.',
          );
        if (
          submission.executionHarness &&
          submission.model &&
          cloudAttachmentChatId
        ) {
          await applyNewTaskModelHarness({
            model: submission.model,
            executionHarness: submission.executionHarness,
            workspaceLocalId: submission.workspaceLocalId,
            worktreeLocalId,
            chatId: cloudAttachmentChatId,
            sendCommand: onSendCommand,
          });
        }
        const rebound = await rebindNewTaskFileReferences({
          text: submission.text,
          fileReferences: submission.fileReferences,
          source: submission.fileReferenceSource,
          destination: {
            projectId: submission.workspaceLocalId,
            worktreeId: worktreeLocalId,
          },
          sendCommand: onSendCommand,
        });
        rewritten = rebound;
      }
      const delivery =
        hasNewTaskFiles(submission) && cloudAttachmentChatId
          ? await stageNewTaskAttachments(
              cloudAttachmentChatId,
              stagedCloudFiles,
              remote,
            )
          : undefined;
      const cloudAttachments = delivery?.attachments ?? [];
      const payload: Record<string, unknown> = {
        projectId: submission.workspaceLocalId,
        worktreeId: worktreeLocalId,
        userMessageId:
          submission.tryItLaunch?.requestId ??
          delivery?.userMessageId ??
          `msg-${Date.now()}`,
        text: rewritten.text,
        planMode: submission.planMode,
      };
      if (createRemoteChat && canonicalChatId) payload.chatId = canonicalChatId;
      if (
        isCloudLocalId(worktreeLocalId) &&
        submission.cloudTurnTiming !== undefined
      ) {
        bindCloudSubmissionTiming(payload, submission.cloudTurnTiming);
      }
      const modelConfig: { thinkingLevel?: string; fastMode?: boolean } = {};
      if (submission.thinkingLevel !== undefined) {
        modelConfig.thinkingLevel = submission.thinkingLevel;
      }
      if (submission.fastMode !== undefined) {
        modelConfig.fastMode = submission.fastMode;
      }
      if (Object.keys(modelConfig).length > 0) {
        payload.modelConfig = modelConfig;
      }
      if (rewritten.fileReferences.length > 0) {
        payload.fileReferences = rewritten.fileReferences;
      }
      if (cloudAttachments.length > 0) {
        payload.cloudAttachments = cloudAttachments;
      }
      if (submission.model && !submission.executionHarness)
        payload.model = submission.model;
      if (submission.modelSelectionMode === 'auto') {
        payload.modelSelectionMode = 'auto';
      }
      if (submission.providerType && !submission.executionHarness) {
        payload.providerType = submission.providerType;
      }
      if (submission.pluginSelections) {
        payload.pluginSelections = submission.pluginSelections;
      }
      const sendSignature = JSON.stringify(payload);
      if (delivery?.sendStarted && delivery.sendSignature !== sendSignature)
        throw new RetryableNewTaskDeliveryError(
          'Check the previous send in that chat before changing this draft. Try the original draft again to check its result.',
        );
      if (delivery) {
        delivery.sendSignature = sendSignature;
        delivery.sendStarted = true;
      }
      const response = await onSendCommand({
        type: 'portal.chat.send',
        target: {
          workspaceLocalId: submission.workspaceLocalId,
          worktreeLocalId,
        },
        payload,
      }).catch((error: unknown) => {
        if (!remote || !delivery) throw error;
        throw new RetryableNewTaskDeliveryError(
          error instanceof Error
            ? error.message
            : 'The desktop send response was lost. Try the saved task again to check its result.',
        );
      });
      if (response.error) throw new Error(response.error);
      if (response.ok === true && cloudAttachmentChatId)
        attachmentDeliveries.current.forget(cloudAttachmentChatId);
      return response.commandId;
    },
    [capabilitiesForWorkspace, onSendCommand, stageNewTaskAttachments],
  );

  const hydrateNewTaskDelivery = useCallback(
    (pending: PendingNewTaskDelivery): void => {
      setPendingNewTaskDelivery({
        workspaceLocalId: pending.workspaceLocalId,
        worktreeLocalId: pending.worktreeLocalId,
        submission: pending.submission,
        canonicalChatId: pending.canonicalChatId,
      });
      if (pending.submission.fileReferences.length === 0) {
        return;
      }
      void requestNewTaskWorktreeState({
        workspaceLocalId: pending.workspaceLocalId,
        worktreeLocalId: pending.worktreeLocalId,
      })
        .then(({ commandId }) => {
          setPendingNewTaskDelivery((current) =>
            current?.submission === pending.submission &&
            current.worktreeLocalId === pending.worktreeLocalId
              ? { ...current, hydrationCommandId: commandId }
              : current,
          );
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error
              ? error.message
              : "Couldn't prepare file references.";
          setPendingNewTaskDelivery((current) =>
            current?.submission === pending.submission &&
            current.worktreeLocalId === pending.worktreeLocalId
              ? { ...current, error: message, retryable: true }
              : current,
          );
        });
    },
    [requestNewTaskWorktreeState],
  );

  useEffect(() => {
    const refreshCommandId = pendingCreatedWorktree?.refreshCommandId;
    if (!refreshCommandId) return;
    const streamedError = state.failedCommandErrors[refreshCommandId];
    const completed = state.completedCommandIds.includes(refreshCommandId);
    if (!streamedError && !completed) return;
    if (completed && pendingCreatedWorktree.ambiguousCreateError) {
      const newWorktrees = state.worktrees.filter(
        (worktree) =>
          worktree.workspaceLocalId ===
            pendingCreatedWorktree.workspaceLocalId &&
          !pendingCreatedWorktree.existingWorktreeIds.includes(
            worktree.localId,
          ),
      );
      if (newWorktrees.length === 0) {
        const requestId = pendingCreatedWorktree.requestId;
        const completion = pendingCreateCompletions.current.get(requestId);
        pendingCreateCompletions.current.delete(requestId);
        createInFlight.current = false;
        const message = `${pendingCreatedWorktree.ambiguousCreateError} No new worktree appeared after refreshing.`;
        queueMicrotask(() => {
          setPendingCreatedWorktree((current) =>
            projectWorktreeCreationFailure(current, requestId, message),
          );
          completion?.reject(new Error(message));
        });
        return;
      }
      if (newWorktrees.length === 1) {
        queueMicrotask(() => {
          setPendingCreatedWorktree((current) =>
            current?.refreshCommandId === refreshCommandId
              ? {
                  ...current,
                  createdWorktreeId: newWorktrees[0].localId,
                  ambiguousCreateError: undefined,
                  restored: false,
                  refreshingOverview: false,
                  refreshCommandId: undefined,
                  refreshError: undefined,
                }
              : current,
          );
        });
        return;
      }
      const requestId = pendingCreatedWorktree.requestId;
      const completion = pendingCreateCompletions.current.get(requestId);
      pendingCreateCompletions.current.delete(requestId);
      if (pendingCreatedWorktree.restored) {
        createInFlight.current = false;
        queueMicrotask(() => {
          setPendingCreatedWorktree((current) =>
            current?.requestId === requestId ? null : current,
          );
        });
        return;
      }
      const message =
        'Multiple new worktrees appeared, so the task target could not be identified. Reload before creating another task.';
      queueMicrotask(() => {
        setPendingCreatedWorktree((current) =>
          current?.refreshCommandId === refreshCommandId
            ? {
                ...current,
                refreshingOverview: false,
                refreshCommandId: undefined,
                refreshError: message,
                refreshRetryable: false,
              }
            : current,
        );
        completion?.reject(new Error(message));
      });
      return;
    }
    queueMicrotask(() => {
      setPendingCreatedWorktree((current) =>
        current?.refreshCommandId === refreshCommandId
          ? {
              ...current,
              refreshingOverview: false,
              refreshCommandId: undefined,
              ...(streamedError
                ? { refreshError: streamedError }
                : { refreshError: undefined }),
            }
          : current,
      );
    });
  }, [
    pendingCreatedWorktree,
    state.completedCommandIds,
    state.failedCommandErrors,
    state.worktrees,
  ]);

  useEffect(() => {
    if (!pendingCreatedWorktree || pendingCreatedWorktree.createError) return;
    const commandId = pendingCreatedWorktree.commandId;
    const streamedResult = commandId
      ? state.completedCommandResults[commandId]
      : undefined;
    const streamedWorktreeId =
      streamedResult && typeof streamedResult.id === 'string'
        ? streamedResult.id
        : undefined;
    const createdWorktreeId =
      pendingCreatedWorktree.createdWorktreeId ?? streamedWorktreeId;
    const setupFailure = state.worktreeSetupFailure;
    if (
      setupFailure?.workspaceLocalId ===
        pendingCreatedWorktree.workspaceLocalId &&
      setupFailure.worktreeLocalId === createdWorktreeId
    ) {
      const completion = pendingCreateCompletions.current.get(
        pendingCreatedWorktree.requestId,
      );
      pendingCreateCompletions.current.delete(pendingCreatedWorktree.requestId);
      completion?.reject(new Error(setupFailure.error));
      createInFlight.current = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingCreatedWorktree((current) =>
        projectWorktreeCreationFailure(
          current,
          pendingCreatedWorktree.requestId,
          setupFailure.error,
        ),
      );
      return;
    }
    const streamedError = commandId
      ? state.failedCommandErrors[commandId]
      : undefined;
    if (commandId && streamedError) {
      const completion = pendingCreateCompletions.current.get(
        pendingCreatedWorktree.requestId,
      );
      pendingCreateCompletions.current.delete(pendingCreatedWorktree.requestId);
      if (completion) {
        completion.reject(new Error(streamedError));
      } else {
        createInFlight.current = false;
        queueMicrotask(() => {
          setPendingCreatedWorktree((current) =>
            projectWorktreeCreationFailure(
              current,
              pendingCreatedWorktree.requestId,
              streamedError,
            ),
          );
        });
      }
      return;
    }
    const { requestId } = pendingCreatedWorktree;
    const heldRow =
      pendingCreatedWorktree.canonicalChatId === undefined
        ? undefined
        : state.worktrees.find(
            (worktree) =>
              worktree.workspaceLocalId ===
                pendingCreatedWorktree.workspaceLocalId &&
              worktree.cloudFirstMessage?.chatId ===
                pendingCreatedWorktree.canonicalChatId,
          );
    if (
      heldRow !== undefined &&
      pendingCreatedWorktree.autoSelect &&
      !openedHeldCreates.current.has(requestId)
    ) {
      openedHeldCreates.current.add(requestId);
      const completion = pendingCreateCompletions.current.get(requestId);
      if (completion) clearTimeout(completion.timeoutId);
      handleSelect({
        kind: 'worktree',
        workspaceLocalId: pendingCreatedWorktree.workspaceLocalId,
        worktreeLocalId: heldRow.localId,
      });
    }
    if (!createdWorktreeId) return;
    const created = state.worktrees.find(
      (worktree) =>
        worktree.workspaceLocalId === pendingCreatedWorktree.workspaceLocalId &&
        worktree.localId === createdWorktreeId,
    );
    if (pendingCreatedWorktree.firstMessageHeld === true) {
      const completion = pendingCreateCompletions.current.get(requestId);
      pendingCreateCompletions.current.delete(requestId);
      retryCreateChatId.current = null;
      completion?.resolve();
      createInFlight.current = false;
      setPendingCreatedWorktree(null);
      const opened = openedHeldCreates.current.delete(requestId);
      if (!opened && created && pendingCreatedWorktree.autoSelect) {
        handleSelect({
          kind: 'worktree',
          workspaceLocalId: pendingCreatedWorktree.workspaceLocalId,
          worktreeLocalId: created.localId,
        });
      }
      return;
    }
    if (!created) return;
    if (created.setupPhase === 'git-pending') return;
    const completion = pendingCreateCompletions.current.get(
      pendingCreatedWorktree.requestId,
    );
    if (created.healthIssue?.status === 'broken') {
      pendingCreateCompletions.current.delete(pendingCreatedWorktree.requestId);
      const message =
        created.healthIssue.reason ??
        'Worktree setup failed. Check the repository state, then try again.';
      completion?.reject(new Error(message));
      createInFlight.current = false;
      queueMicrotask(() => {
        setPendingCreatedWorktree((current) =>
          projectWorktreeCreationFailure(
            current,
            pendingCreatedWorktree.requestId,
            message,
          ),
        );
      });
      return;
    }
    const stagedSubmission = pendingCreatedWorktree.submission;
    const stagedLaunch = stagedSubmission?.tryItLaunch;
    if (stagedSubmission && stagedLaunch?.intent === 'stage-draft') {
      const chatId = stagedLaunch.chatId;
      if (
        !chatId ||
        !writeGuestDraft(CHAT_SHELL_SESSION_ID, {
          target: { kind: 'chat', chatId: `cloud:${chatId}` },
          text: stagedSubmission.text,
          fileReferences: stagedSubmission.fileReferences,
          pluginSelections: stagedSubmission.pluginSelections,
          destination: 'cloud',
          tryItLaunch: stagedLaunch,
        })
      ) {
        completion?.reject(new Error('Could not save the draft. Try again.'));
        return;
      }
    }
    pendingCreateCompletions.current.delete(pendingCreatedWorktree.requestId);
    retryCreateChatId.current = null;
    completion?.resolve();
    createInFlight.current = false;
    setPendingCreatedWorktree(null);
    if (pendingCreatedWorktree.autoSelect) {
      handleSelect({
        kind: 'worktree',
        workspaceLocalId: pendingCreatedWorktree.workspaceLocalId,
        worktreeLocalId: created.localId,
      });
    }
    const submission = pendingCreatedWorktree.submission;
    if (submission && submission.tryItLaunch?.intent !== 'stage-draft') {
      hydrateNewTaskDelivery({
        workspaceLocalId: submission.workspaceLocalId,
        worktreeLocalId: created.localId,
        submission,
        canonicalChatId: pendingCreatedWorktree.canonicalChatId,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrateNewTaskDelivery, pendingCreatedWorktree, state]);

  useEffect(() => {
    if (!pendingCreatedCoworkChat) return;
    const streamedError =
      state.failedCommandErrors[pendingCreatedCoworkChat.commandId];
    if (!streamedError) return;
    const completion = pendingCoworkCompletion.current;
    pendingCoworkCompletion.current = null;
    if (completion?.timeoutId !== undefined) clearTimeout(completion.timeoutId);
    retryCoworkChatId.current = {
      workspaceLocalId: pendingCreatedCoworkChat.workspaceLocalId,
      chatId: pendingCreatedCoworkChat.chatId,
    };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingCreatedCoworkChat(null);
    completion?.reject(new Error(streamedError));
  }, [pendingCreatedCoworkChat, state.failedCommandErrors]);

  useEffect(() => {
    if (!pendingCreatedCoworkChat) return;
    if (
      state.failedCommandErrors[pendingCreatedCoworkChat.commandId] !==
      undefined
    ) {
      return;
    }
    const created = state.standaloneChats.find(
      (chat) => chat.localId === pendingCreatedCoworkChat.chatId,
    );
    if (!created) return;
    const completion = pendingCoworkCompletion.current;
    if (completion?.chatId === pendingCreatedCoworkChat.chatId) {
      pendingCoworkCompletion.current = null;
      if (completion.timeoutId !== undefined) {
        clearTimeout(completion.timeoutId);
      }
      completion.resolve();
    }
    retryCoworkChatId.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenedCoworkSend({
      chatId: pendingCreatedCoworkChat.chatId,
      commandId: pendingCreatedCoworkChat.commandId,
      startedAt: pendingCreatedCoworkChat.startedAt,
      userMessageId: pendingCreatedCoworkChat.userMessageId,
    });
    setPendingCreatedCoworkChat(null);
    handleSelect({
      kind: 'standalone-chat',
      standaloneChatId: created.localId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pendingCreatedCoworkChat,
    state.failedCommandErrors,
    state.standaloneChats,
  ]);

  useEffect(() => {
    if (
      !pendingNewTaskDelivery ||
      pendingNewTaskDelivery.error ||
      pendingNewTaskDelivery.dispatching
    ) {
      return;
    }
    const needsFileRootHydration =
      pendingNewTaskDelivery.submission.fileReferences.length > 0;
    if (needsFileRootHydration) {
      if (!pendingNewTaskDelivery.hydrationCommandId) {
        return;
      }
      const hydrationError =
        state.failedCommandErrors[pendingNewTaskDelivery.hydrationCommandId];
      if (hydrationError) {
        queueMicrotask(() => {
          setPendingNewTaskDelivery((current) => {
            if (
              !current ||
              current.hydrationCommandId !==
                pendingNewTaskDelivery.hydrationCommandId
            ) {
              return current;
            }
            return {
              ...current,
              hydrationCommandId: undefined,
              error: hydrationError,
              retryable: true,
            };
          });
        });
        return;
      }
      if (
        !state.completedCommandIds.includes(
          pendingNewTaskDelivery.hydrationCommandId,
        )
      ) {
        return;
      }
    }
    const targetRoots = state.fileRoots.filter(
      (root) =>
        root.workspaceLocalId === pendingNewTaskDelivery.workspaceLocalId &&
        root.worktreeLocalId === pendingNewTaskDelivery.worktreeLocalId,
    );
    if (
      pendingNewTaskDelivery.submission.fileReferences.length > 0 &&
      targetRoots.length === 0
    ) {
      queueMicrotask(() => {
        setPendingNewTaskDelivery((current) => {
          if (
            !current ||
            current.hydrationCommandId !==
              pendingNewTaskDelivery.hydrationCommandId ||
            current.error
          ) {
            return current;
          }
          return {
            ...current,
            error: 'The new worktree file roots are not available yet.',
            retryable: true,
          };
        });
      });
      return;
    }
    const delivery = pendingNewTaskDelivery;
    const attachmentChatId =
      (delivery.submission.cloudAttachmentFiles?.length ?? 0) > 0 &&
      isCloudLocalId(delivery.worktreeLocalId)
        ? newTaskAttachmentChatId(
            state,
            delivery.worktreeLocalId,
            delivery.canonicalChatId,
          )
        : undefined;
    if (attachmentChatId === null) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingNewTaskDelivery((current) =>
      current?.submission === delivery.submission &&
      current.worktreeLocalId === delivery.worktreeLocalId
        ? { ...current, dispatching: true }
        : current,
    );
    void dispatchNewTaskSubmission(
      delivery.submission,
      delivery.worktreeLocalId,
      targetRoots,
      delivery.canonicalChatId,
      attachmentChatId,
    )
      .then((deliveryCommandId) => {
        setPendingNewTaskDelivery((current) =>
          current?.submission === delivery.submission &&
          current.worktreeLocalId === delivery.worktreeLocalId
            ? { ...current, deliveryCommandId }
            : current,
        );
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error
            ? error.message
            : "Couldn't send the saved draft.";
        setPendingNewTaskDelivery((current) =>
          current?.submission === delivery.submission &&
          current.worktreeLocalId === delivery.worktreeLocalId
            ? {
                ...current,
                dispatching: false,
                error: message,
                retryable: error instanceof RetryableNewTaskDeliveryError,
              }
            : current,
        );
      });
  }, [dispatchNewTaskSubmission, pendingNewTaskDelivery, state]);

  useEffect(() => {
    const deliveryCommandId = pendingNewTaskDelivery?.deliveryCommandId;
    if (!deliveryCommandId) return;
    const deliveryError = state.failedCommandErrors[deliveryCommandId];
    if (deliveryError) {
      queueMicrotask(() => {
        setPendingNewTaskDelivery((current) =>
          current?.deliveryCommandId === deliveryCommandId
            ? {
                ...current,
                deliveryCommandId: undefined,
                dispatching: false,
                error: deliveryError,
                retryable: false,
              }
            : current,
        );
      });
      return;
    }
    if (!state.completedCommandIds.includes(deliveryCommandId)) return;
    queueMicrotask(() => {
      setPendingNewTaskDelivery((current) =>
        current?.deliveryCommandId === deliveryCommandId ? null : current,
      );
    });
  }, [pendingNewTaskDelivery?.deliveryCommandId, state]);

  const notifyWorktreeRemovalFailure = useCallback(
    (message: string): void => {
      toastStore.add({ type: 'error', message });
    },
    [toastStore],
  );
  const openFailedRemovalWorktreeRef = useRef<
    (workspaceLocalId: string, worktreeLocalId: string) => boolean
  >(() => false);
  const notifyBackgroundRemovalFailure = useCallback(
    (failure: RemoteControlWorktreeArchiveFailure): void => {
      toastStore.add(
        worktreeRemovalFailureToast(failure, (workspaceId, worktreeId) =>
          openFailedRemovalWorktreeRef.current(workspaceId, worktreeId),
        ),
      );
    },
    [toastStore],
  );
  const trackWorktreeArchive = useRemoteControlWorktreeArchiveRefusals({
    completedCommandIds: state.completedCommandIds,
    completedCommandResults: state.completedCommandResults,
    failedCommandErrors: state.failedCommandErrors,
    notify: notifyBackgroundRemovalFailure,
  });

  const handleArchiveWorktree = (
    workspaceLocalId: string,
    worktreeLocalId: string,
    mode?: 'archive' | 'delete',
  ): void => {
    if (commandsDisabled) return;
    const desktopRow = !isCloudLocalId(workspaceLocalId);
    const typedRefusal =
      desktopRow && remoteControlClient?.capabilities.worktreeDiscard === true;
    void onSendCommand({
      type: 'portal.worktree.archive',
      target: { workspaceLocalId, worktreeLocalId },
      payload: {
        workspaceId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        ...(mode ? { mode } : {}),
        ...(typedRefusal ? { typedRefusal } : {}),
      },
    })
      .then((submitted) => {
        if (!desktopRow) return;
        const worktree = state.worktrees.find(
          (row) =>
            row.workspaceLocalId === workspaceLocalId &&
            row.localId === worktreeLocalId,
        );
        trackWorktreeArchive(submitted.commandId, {
          recoverySupported:
            remoteControlClient?.capabilities.worktreeRecovery === true,
          workspaceLocalId,
          worktreeLocalId,
          worktreeName:
            (worktree?.label?.trim() ? worktree.label : undefined) ??
            (worktree?.branch?.trim() ? worktree.branch : undefined) ??
            (worktree?.displayName?.trim()
              ? worktree.displayName
              : undefined) ??
            worktreeNameFromId(worktreeLocalId),
          retry: () =>
            handleArchiveWorktreeRef.current(
              workspaceLocalId,
              worktreeLocalId,
              mode,
            ),
        });
      })
      .then(() =>
        onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'overview', refresh: true },
        }),
      )
      .catch(() => {});
  };
  const handleArchiveWorktreeRef = useRef(handleArchiveWorktree);
  useEffect(() => {
    handleArchiveWorktreeRef.current = handleArchiveWorktree;
  });

  const handleDeleteWorkspace = async (
    workspaceLocalId: string,
  ): Promise<void> => {
    if (commandsDisabled || !remoteControlClient) {
      throw new Error('Project deletion is unavailable.');
    }
    await remoteControlClient.command('workspace.delete', {
      workspaceId: workspaceLocalId,
    });
  };

  const projectRepositoryReview = useProjectRepositoryReview(
    remoteControlClient,
    recoveryScopeKey,
  );
  const handleReviewProjectDeletion: NonNullable<
    SidebarSurfaceProps['onReviewProjectDeletion']
  > = ({ workspaceId, projectName, afterFailedDelete }) =>
    projectRepositoryReview.review({
      workspaceId,
      projectName,
      afterFailedDelete,
      remove: async (confirmedRepositories) => {
        if (commandsDisabled || !remoteControlClient)
          throw new Error('Project deletion is unavailable.');
        await remoteControlClient.command('workspace.delete', {
          workspaceId,
          confirmedRepositories,
        });
      },
    });

  useLifecycleJournalRefusalOffers(state.failedCommandErrors);

  const refreshOverview = useCallback(
    (): Promise<unknown> =>
      onSendCommand({
        type: 'portal.state.request',
        payload: { scope: 'overview', refresh: true },
      }),
    [onSendCommand],
  );

  const handleAddRepositorySharedReady = useCallback(
    async (status: SharedMultiRepoCreationStatus): Promise<void> => {
      organizationProjectCatalog.refresh();
      await refreshOverview();
      const destination = await waitForSharedMultiRepoDestination(
        () => sharedDestinationProjection.current,
        { client: remoteControlClient, sessionId },
        status,
      );
      workspaceContextOrganizations.setWorkspaceContext({
        kind: 'organization',
        organizationId: status.organizationId,
      });
      handleSelectRef.current({
        kind: 'workspace',
        workspaceLocalId: destination.localId,
      });
      setAddRepositoryWorkspaceId(null);
      setSharedTaskWorkspaceId(destination.localId);
      setNewTaskOpen(true);
    },
    [
      organizationProjectCatalog,
      refreshOverview,
      remoteControlClient,
      sessionId,
      workspaceContextOrganizations,
    ],
  );

  const removeWorktreeInBatch = useWorktreeBatchRemovalCommand({
    recoverySupported:
      remoteControlClient?.capabilities.worktreeRecovery === true,
    completedCommandResults: state.completedCommandResults,
    enabled: !commandsDisabled,
    sendCommand: onSendCommand,
    completedCommandIds: state.completedCommandIds,
    failedCommandErrors: state.failedCommandErrors,
    isCloudWorkspace: isCloudLocalId,
    refreshOverview,
  });

  const readPairedArchivePage = useCallback(
    (workspaceId: string, offset: number, signal: AbortSignal) =>
      readRemoteControlArchivedWorkEntries(
        workspaceId,
        offset,
        signal,
        onSendCommand,
      ),
    [onSendCommand],
  );
  const archiveSessionId = JSON.stringify([draftOwnerKey, sessionId]);
  const runStandaloneChatArchive = useStandaloneChatArchiveCommand({
    sessionId: archiveSessionId,
    enabled:
      !commandsDisabled &&
      !remoteControlCommandsDisabled &&
      remoteControlStatus === 'active',
    sendCommand: onSendCommand,
    completedCommandIds: state.completedCommandIds,
    completedCommandResults: state.completedCommandResults,
    failedCommandErrors: state.failedCommandErrors,
    standaloneChats: state.standaloneChats,
    refreshOverview,
  });
  const [archiveFailures, setArchiveFailures] = useState<{
    sessionId: string;
    byEntry: ReadonlyMap<string, string>;
  }>({ sessionId: archiveSessionId, byEntry: new Map() });
  if (archiveFailures.sessionId !== archiveSessionId) {
    setArchiveFailures({ sessionId: archiveSessionId, byEntry: new Map() });
  }
  const archiveEntryKey = (
    chat: Parameters<
      NonNullable<SidebarSurfaceProps['onArchiveStandaloneChat']>
    >[0],
  ): string =>
    JSON.stringify([chat.projectLocalId, chat.workEntryId ?? chat.localId]);
  const archiveStandaloneChat: SidebarSurfaceProps['onArchiveStandaloneChat'] =
    runStandaloneChatArchive === undefined
      ? undefined
      : async (chat) => {
          const entry = archiveEntryKey(chat);
          setArchiveFailures((current) => {
            if (
              current.sessionId !== archiveSessionId ||
              !current.byEntry.has(entry)
            )
              return current;
            const byEntry = new Map(current.byEntry);
            byEntry.delete(entry);
            return { ...current, byEntry };
          });
          try {
            await runStandaloneChatArchive(chat);
          } catch (error) {
            const message =
              error instanceof Error && error.message
                ? error.message
                : STANDALONE_CHAT_ARCHIVE_FAILURE_MESSAGE;
            setArchiveFailures((current) =>
              current.sessionId === archiveSessionId
                ? {
                    ...current,
                    byEntry: new Map(current.byEntry).set(entry, message),
                  }
                : current,
            );
          }
        };

  const handleUpdateWorktree = (
    workspaceLocalId: string,
    worktreeLocalId: string,
    patch: {
      label?: string | null;
      hidden?: boolean;
    },
  ): void => {
    if (commandsDisabled) return;
    void onSendCommand({
      type: 'portal.worktree.update',
      target: { workspaceLocalId, worktreeLocalId },
      payload: {
        workspaceId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        ...patch,
      },
    })
      .then(refreshOverview)
      .catch(() => {});
  };

  const handleReorderWorkspaces = (
    activeWorkspaceId: string,
    overWorkspaceId: string,
    optimistic: boolean,
  ): void => {
    if (commandsDisabled) return;
    const optimisticGeneration = optimistic
      ? optimisticSidebarOrder.reorderWorkspaces(
          activeWorkspaceId,
          overWorkspaceId,
        )
      : null;
    void (async () => {
      try {
        const response = await onSendCommand({
          type: 'portal.workspace.reorder',
          payload: { activeWorkspaceId, overWorkspaceId },
        });
        if (response.error) {
          if (optimisticGeneration !== null)
            optimisticSidebarOrder.revertWorkspaceOrder(optimisticGeneration);
          void refreshOverview().catch(() => {});
          return;
        }
      } catch {
        if (optimisticGeneration !== null) {
          optimisticSidebarOrder.revertWorkspaceOrder(optimisticGeneration);
        }
        void refreshOverview().catch(() => {});
        return;
      }
      if (optimisticGeneration !== null)
        optimisticSidebarOrder.acknowledgeWorkspaceOrder(optimisticGeneration);
    })();
  };

  const handleReorderWorktrees = (
    workspaceLocalId: string,
    activeWorktreeId: string,
    overWorktreeId: string,
    optimistic: boolean,
  ): void => {
    if (commandsDisabled) return;
    const optimisticGeneration = optimistic
      ? optimisticSidebarOrder.reorderWorktrees(
          workspaceLocalId,
          activeWorktreeId,
          overWorktreeId,
        )
      : null;
    void (async () => {
      try {
        const response = await onSendCommand({
          type: 'portal.worktree.reorder',
          target: { workspaceLocalId },
          payload: {
            workspaceId: workspaceLocalId,
            activeWorktreeId,
            overWorktreeId,
          },
        });
        if (response.error) {
          if (optimisticGeneration !== null)
            optimisticSidebarOrder.revertWorktreeOrder(
              workspaceLocalId,
              optimisticGeneration,
            );
          void refreshOverview().catch(() => {});
          return;
        }
      } catch {
        if (optimisticGeneration !== null) {
          optimisticSidebarOrder.revertWorktreeOrder(
            workspaceLocalId,
            optimisticGeneration,
          );
        }
        void refreshOverview().catch(() => {});
        return;
      }
      if (optimisticGeneration !== null)
        optimisticSidebarOrder.acknowledgeWorktreeOrder(
          workspaceLocalId,
          optimisticGeneration,
        );
    })();
  };

  const handleLaunchWorktree = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): void => {
    if (commandsDisabled) return;
    const launchEntries = listLaunchEntries(state, worktreeLocalId);
    const entry = launchEntries[0];
    if (!entry) return;
    if (
      launchEntries.some(({ latestRun }) => isRunInFlight(latestRun)) ||
      pendingLaunchBaselinesRef.current.has(worktreeLocalId)
    ) {
      return;
    }
    const payload = scriptRunPayload(
      entry.descriptor,
      workspaceLocalId,
      worktreeLocalId,
    );
    if (!payload) return;
    const pendingLaunch: {
      baselineRunId: string | null;
      commandId?: string;
    } = {
      baselineRunId: entry.latestRun?.localId ?? null,
    };
    pendingLaunchBaselinesRef.current.set(worktreeLocalId, pendingLaunch);
    setPendingLaunchWorktreeIds((current) => {
      const next = new Set(current);
      next.add(worktreeLocalId);
      return next;
    });
    void onSendCommand({
      type: 'portal.script.run',
      target: {
        workspaceLocalId,
        worktreeLocalId,
        scriptLocalId: entry.descriptor.scriptKey ?? entry.descriptor.localId,
      },
      payload,
    })
      .then(({ commandId }) => {
        if (
          pendingLaunchBaselinesRef.current.get(worktreeLocalId) !==
          pendingLaunch
        ) {
          return;
        }
        pendingLaunch.commandId = commandId;
        if (completedCommandIdsRef.current.includes(commandId)) {
          clearPendingLaunch(worktreeLocalId);
        }
      })
      .catch(() => {
        if (
          pendingLaunchBaselinesRef.current.get(worktreeLocalId) ===
          pendingLaunch
        ) {
          clearPendingLaunch(worktreeLocalId);
        }
      });
  };

  const handleCancelLaunch = (
    workspaceLocalId: string,
    worktreeLocalId: string,
    run: RemoteControlScriptRunProjection,
  ): void => {
    if (commandsDisabled) return;
    if (!run.scriptKey) return;
    const activeCancelTargets: { runLocalId: string; scriptKey: string }[] = [];
    for (const { latestRun } of listLaunchEntries(state, worktreeLocalId)) {
      if (!isRunInFlight(latestRun)) continue;
      const runLocalId = latestRun?.localId;
      const scriptKey = latestRun?.scriptKey;
      if (runLocalId == null || !scriptKey) continue;
      activeCancelTargets.push({ runLocalId, scriptKey });
    }
    if (activeCancelTargets.length === 0) return;
    const targetRunIds = activeCancelTargets.map((t) => t.runLocalId);
    const existing = pendingCancelBaselinesRef.current.get(worktreeLocalId);
    if (
      existing &&
      targetRunIds.every((id) => existing.targetRunIds.includes(id))
    ) {
      return;
    }
    const pendingCancel: {
      targetRunIds: readonly string[];
      commandIds: string[];
    } = { targetRunIds, commandIds: [] };
    pendingCancelBaselinesRef.current.set(worktreeLocalId, pendingCancel);
    setPendingCancelWorktreeIds((current) => {
      const next = new Set(current);
      next.add(worktreeLocalId);
      return next;
    });
    void Promise.allSettled(
      activeCancelTargets.map(({ scriptKey }) =>
        onSendCommand({
          type: 'portal.script.cancel',
          target: { workspaceLocalId, worktreeLocalId },
          payload: {
            scriptKey,
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
          },
        }).then(({ commandId }) => {
          if (
            pendingCancelBaselinesRef.current.get(worktreeLocalId) ===
            pendingCancel
          ) {
            pendingCancel.commandIds.push(commandId);
          }
        }),
      ),
    ).then(() => {
      if (
        pendingCancelBaselinesRef.current.get(worktreeLocalId) !== pendingCancel
      ) {
        return;
      }
      if (pendingCancel.commandIds.length === 0) {
        clearPendingCancel(worktreeLocalId);
        return;
      }
      if (
        pendingCancel.commandIds.every((id) =>
          completedCommandIdsRef.current.includes(id),
        )
      ) {
        clearPendingCancel(worktreeLocalId);
      }
    });
  };

  const handleStopRunningScripts = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): void => {
    if (commandsDisabled) return;
    for (const scriptKey of listInFlightScriptKeys(
      state,
      workspaceLocalId,
      worktreeLocalId,
    )) {
      void onSendCommand({
        type: 'portal.script.cancel',
        target: { workspaceLocalId, worktreeLocalId },
        payload: {
          scriptKey,
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
        },
      }).catch(() => {});
    }
  };

  const handleDispatchPipeline = async (
    workspaceLocalId: string,
    worktreeLocalId: string,
    pipelineLocalId: string,
  ): Promise<void> => {
    if (commandsDisabled) throw new Error('Commands are unavailable.');
    const entry = listPipelinesForTarget(
      state,
      { workspaceLocalId, worktreeLocalId },
      syncedPipelines,
    ).find(({ pipeline }) => pipeline.localId === pipelineLocalId);
    if (!entry) throw new Error('The workflow is no longer available.');
    const result = await onSendCommand(
      buildPipelineRunCommand(
        entry.pipeline,
        workspaceLocalId,
        worktreeLocalId,
      ),
    );
    if (result.error) throw new Error(result.error);
  };

  const handleLoadClaudeMd = async (
    workspaceLocalId: string,
  ): Promise<string | null> => {
    if (!remoteControlClient) return null;
    return remoteControlClient.query('workspace.claudeMd.get', {
      workspaceId: workspaceLocalId,
    });
  };

  const handleSaveClaudeMd = async (
    workspaceLocalId: string,
    content: string,
  ): Promise<void> => {
    if (!remoteControlClient)
      throw new Error('Project settings are unavailable.');
    await remoteControlClient.command('workspace.claudeMd.save', {
      workspaceId: workspaceLocalId,
      content,
    });
  };

  const handleUpdateWorkspace = async (
    workspaceLocalId: string,
    patch: { name?: string; color?: string },
  ): Promise<void> => {
    if (!remoteControlClient)
      throw new Error('Project settings are unavailable.');
    await remoteControlClient.command('workspace.update', {
      workspaceId: workspaceLocalId,
      ...patch,
    });
  };

  const handleSaveWorkspaceArchiveRetention = async (
    workspaceLocalId: string,
    archiveRetentionDays: number,
  ): Promise<void> => {
    if (!remoteControlClient)
      throw new Error('Project settings are unavailable.');
    await remoteControlClient.command('workspace.setArchiveRetention', {
      workspaceId: workspaceLocalId,
      archiveRetentionDays,
    });
  };

  const handleLoadScripts = async (
    workspaceLocalId: string,
  ): Promise<Record<string, string> | null> => {
    if (!remoteControlClient) return null;
    const commands = await remoteControlClient.query('workspace.scripts.get', {
      workspaceId: workspaceLocalId,
    });
    if (commands === null) return null;
    const out: Record<string, string> = {};
    if (
      commands !== null &&
      typeof commands === 'object' &&
      !Array.isArray(commands)
    ) {
      for (const [key, value] of Object.entries(commands)) {
        if (typeof value === 'string') out[key] = value;
      }
    }
    return out;
  };

  const handleSaveScripts = async (
    workspaceLocalId: string,
    commands: Record<string, string>,
  ): Promise<void> => {
    if (!remoteControlClient)
      throw new Error('Project settings are unavailable.');
    await remoteControlClient.command('workspace.scripts.save', {
      workspaceId: workspaceLocalId,
      commands,
    });
  };

  const orderedOwnedWorkspaces = orderedWorkspaces(state).filter(
    (workspace) => workspace.sharedFrom !== true,
  );
  const fallbackCreateTaskWorkspaceId =
    orderedOwnedWorkspaces.find(
      (workspace) => workspaceLayout(workspace) === 'tree',
    )?.localId ?? orderedOwnedWorkspaces[0]?.localId;
  const requestedCreateTaskWorkspaceId =
    effectiveTarget.kind === 'worktree' || effectiveTarget.kind === 'workspace'
      ? effectiveTarget.workspaceLocalId
      : effectiveTarget.kind === 'standalone-chat'
        ? (resolveStandaloneProjectLocalId(
            state,
            effectiveTarget.standaloneChatId,
          ) ?? fallbackCreateTaskWorkspaceId)
        : fallbackCreateTaskWorkspaceId;
  const createTaskWorkspaceId = orderedOwnedWorkspaces.some(
    (workspace) => workspace.localId === requestedCreateTaskWorkspaceId,
  )
    ? requestedCreateTaskWorkspaceId
    : fallbackCreateTaskWorkspaceId;
  const leaveChatsDraft = (): void => {
    if (chatsDraft !== null && createTaskWorkspaceId)
      requestWorkspace(createTaskWorkspaceId, true);
    setChatsDraft(null);
  };
  const handleCreateTask = ((): (() => void) | undefined => {
    if (!createTaskWorkspaceId) return undefined;
    return () => {
      setSharedTaskWorkspaceId(undefined);
      markUserChatRouteNavigation();
      onCloseArchived?.();
      setCodeSelection(null);
      setNewTaskOpen(true);
      setAppAdvisorOpen(false);
      setOpenDrawer(null);
      leaveChatsDraft();
    };
  })();
  const chatsWorkspaceId = defaultCoworkWorkspaceIdForContext(
    workspaceContextOrganizations.enabled
      ? workspaceContextOrganizations.workspaceContext
      : undefined,
  );
  const handleCreateStandaloneGroupItem = (
    workspaceLocalId: string,
    groupId: string,
  ): void => {
    if (!canMutateGroups({ workspaceLocalId })) return;
    markUserChatRouteNavigation();
    onCloseArchived?.();
    setCodeSelection(null);
    setAppAdvisorOpen(false);
    setOpenDrawer(null);
    setChatsDraft({
      chatId: generateClientChatId(),
      workspaceLocalId,
      sidebarItemGroupId: groupId,
      createdAt: new Date().toISOString(),
    });
    requestWorkspace(workspaceLocalId);
    setNewTaskOpen(true);
  };
  const handleCreateChatsSectionChat = (): void => {
    markUserChatRouteNavigation();
    onCloseArchived?.();
    setCodeSelection(null);
    setAppAdvisorOpen(false);
    setOpenDrawer(null);
    setChatsDraft((current) =>
      current?.workspaceLocalId === chatsWorkspaceId
        ? current
        : {
            chatId: generateClientChatId(),
            workspaceLocalId: chatsWorkspaceId,
            createdAt: new Date().toISOString(),
          },
    );
    requestWorkspace(chatsWorkspaceId);
    setNewTaskOpen(true);
  };
  const createTaskTooltip = createTaskWorkspaceId
    ? undefined
    : 'Add a project first';
  const hasWorkspace = state.workspaces.length > 0;
  const chatsWorkspacePresent = state.workspaces.some(
    (workspace) => workspace.localId === chatsWorkspaceId,
  );
  const hasActiveStandaloneChat = state.standaloneChats.some(
    (chat) => chat.archived !== true,
  );
  const sidebarEmpty = !hasWorkspace && !hasActiveStandaloneChat;
  const firstWorkspaceProvisionOutstanding =
    workspaceProvisioning?.status === 'pending' ||
    workspaceProvisioning?.status === 'error';
  const sidebarSyncing =
    hydrating ||
    (sidebarEmpty &&
      (state.refreshing === true || firstWorkspaceProvisionOutstanding));
  const showSidebarLoading = useDelayedFlag(
    sidebarSyncing && !hasWorkspace,
    REMOTE_CONTROL_HYDRATION_DELAY_MS,
  );
  const sidebarContentState: SidebarSurfaceProps['contentState'] =
    sidebarEmpty && sidebarSyncing && !showSidebarLoading
      ? 'waiting'
      : sidebarEmpty && showSidebarLoading
        ? 'loading'
        : sidebarEmpty
          ? 'empty'
          : 'ready';

  const hasChatContent =
    state.worktrees.length > 0 ||
    state.chatSummaries.length > 0 ||
    hasActiveStandaloneChat;
  const [settleDecision, setSettleDecision] = useState<
    'first-run' | 'returning' | null
  >(null);
  const settleDecidedRef = useRef(false);
  const settleReopenedRef = useRef(false);
  const [composerFirstDraftHeld, setComposerFirstDraftHeld] = useState(false);
  const newTaskDraftHolder = useComposerDraftHolder(
    JSON.stringify([sessionId, draftOwnerKey ?? sessionId]),
  );
  const chatContentQuiet = !hydrating && state.refreshing !== true;
  const ownedWorkspaces = state.workspaces.filter(
    (workspace) => workspace.sharedFrom !== true,
  );
  const workspaceCount = ownedWorkspaces.length;
  const remoteWorkspaceCount = ownedWorkspaces.filter(
    (workspace) => !isCloudLocalId(workspace.localId),
  ).length;
  const cloudWorkspaceCount = workspaceCount - remoteWorkspaceCount;
  const returningWorkspaceEvidence =
    remoteWorkspaceCount > 0 || cloudWorkspaceCount > 1;
  useEffect(() => {
    if (!composerFirstEmptyState) return;
    if (settleDecidedRef.current) {
      if (
        remoteWorkspaceCount > 0 &&
        !settleReopenedRef.current &&
        !composerFirstDraftHeld
      ) {
        settleReopenedRef.current = true;
        queueMicrotask(() => setSettleDecision('returning'));
      }
      return;
    }
    if (!chatContentQuiet) return;
    settleDecidedRef.current = true;
    const decision = returningWorkspaceEvidence ? 'returning' : 'first-run';
    queueMicrotask(() => setSettleDecision(decision));
  }, [
    composerFirstEmptyState,
    chatContentQuiet,
    returningWorkspaceEvidence,
    remoteWorkspaceCount,
    composerFirstDraftHeld,
  ]);
  const hadChatContentRef = useRef(false);
  const [hadChatContent, setHadChatContent] = useState(false);
  useEffect(() => {
    if (!composerFirstEmptyState || !hasChatContent) return;
    if (hadChatContentRef.current) return;
    hadChatContentRef.current = true;
    queueMicrotask(() => setHadChatContent(true));
  }, [composerFirstEmptyState, hasChatContent]);
  const [leftComposerFirst, setLeftComposerFirst] = useState(false);
  const openedOnChat = (chatRoute?.initialChatId ?? null) !== null;
  const composerFirstEligible =
    composerFirstEmptyState &&
    !openedOnChat &&
    !hasChatContent &&
    !hadChatContent &&
    !leftComposerFirst &&
    settleDecision !== 'returning';
  const composerFirstHydrating =
    composerFirstEligible &&
    settleDecision === null &&
    (!chatContentQuiet || returningWorkspaceEvidence);
  const targetWorkspace =
    effectiveTarget.kind === 'workspace'
      ? state.workspaces.find(
          (workspace) => workspace.localId === effectiveTarget.workspaceLocalId,
        )
      : undefined;
  const flatWorkspaceTargetSelected =
    targetWorkspace !== undefined &&
    workspaceLayout(targetWorkspace) === 'flat';
  const [flatTargetLocalId, setFlatTargetLocalId] = useState<string>();
  if (effectiveTarget.kind === 'workspace') {
    const { workspaceLocalId } = effectiveTarget;
    if (flatWorkspaceTargetSelected && flatTargetLocalId !== workspaceLocalId)
      setFlatTargetLocalId(workspaceLocalId);
    if (
      !targetWorkspace &&
      !newTaskOpen &&
      flatTargetLocalId === workspaceLocalId
    )
      setNewTaskOpen(true);
  }
  const showNewTaskView =
    newTaskOpen || flatWorkspaceTargetSelected || composerFirstEligible;
  const showActivityRail = !newTaskOpen && effectiveTarget.kind === 'worktree';
  const showCloudWorkspaceFiles =
    !showNewTaskView &&
    effectiveTarget.kind === 'workspace' &&
    effectiveTarget.workspaceLocalId.startsWith('cloud:ws:') &&
    !workspaceScopedCommandsDisabled(effectiveTarget.workspaceLocalId) &&
    workspaceFilesSurfaceEnabled();
  const showStandaloneWorkspacePanel =
    !newTaskOpen && effectiveTarget.kind === 'standalone-chat';
  const activityPanelName = targetFilesOnly ? 'Files' : 'Activity';
  const rightPanelName = showActivityRail ? activityPanelName : 'Project';
  const standaloneChatId =
    effectiveTarget.kind === 'standalone-chat'
      ? effectiveTarget.standaloneChatId
      : undefined;
  const workspaceItems = IDLE_WORKSPACE_ITEMS;
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const rightRailVariable =
    showStandaloneWorkspacePanel || showCloudWorkspaceFiles
      ? '--standalone-workspace-panel-width'
      : '--activity-panel-width';

  const searchWorktreeChats = useMemo(
    (): readonly SidebarChatSearchWorktreeChat[] =>
      state.chatSummaries.flatMap((summary) =>
        summary.scope === 'worktree'
          ? [
              {
                chatId: summary.chatId,
                title: chatTabLabel(summary),
                workspaceLocalId: summary.workspaceLocalId,
                worktreeLocalId: summary.worktreeLocalId,
                order: summary.order,
                createdAt: summary.createdAt,
              },
            ]
          : [],
      ),
    [state.chatSummaries],
  );
  const chatSearchHydrating =
    chatSearchHydration.requested &&
    (chatSearchHydration.commandId === undefined ||
      (!state.completedCommandIds.includes(chatSearchHydration.commandId) &&
        state.failedCommandErrors[chatSearchHydration.commandId] ===
          undefined));
  const handleChatSearchSelect = (result: SidebarChatSearchResult): void => {
    if (result.kind === 'standalone-chat') {
      handleSelect({
        kind: 'standalone-chat',
        standaloneChatId: result.chatId,
      });
    } else {
      handleSelect({
        kind: 'worktree',
        workspaceLocalId: result.workspaceLocalId,
        worktreeLocalId: result.worktreeLocalId,
      });
      setSelectedWorktreeChat({
        worktreeLocalId: result.worktreeLocalId,
        chatId: result.chatId,
      });
      setRequestedWorktreeChat({
        worktreeLocalId: result.worktreeLocalId,
        chatId: result.chatId,
      });
    }
    sidebarDrawer.close();
  };

  const sidebarHostState: SidebarHostState = {
    commandsDisabled,
    visibleStatus,
  };
  const baselineCapabilities =
    remoteControlClient?.capabilities ?? WEB_CAPABILITIES;
  const workspaceLocalIdByWorktreeLocalId = useMemo((): ReadonlyMap<
    string,
    string
  > => {
    const workspaceIds = new Map<string, string>();
    for (const worktree of state.worktrees) {
      workspaceIds.set(worktree.localId, worktree.workspaceLocalId);
    }
    return workspaceIds;
  }, [state.worktrees]);
  const softArchiveWorkspaceLocalIds = useMemo((): ReadonlySet<string> => {
    const workspaceIds = new Set<string>();
    for (const workspace of state.workspaces) {
      if (
        (workspace.type === 'cowork' &&
          workspaceLayout(workspace) === 'tree') ||
        (isCloudRepositoryWorkspaceType(workspace.type) &&
          workspace.localId.startsWith('cloud:ws:'))
      ) {
        workspaceIds.add(workspace.localId);
      }
    }
    return workspaceIds;
  }, [state.workspaces]);
  const capabilitiesForTarget = (localId: string): CanopyCapabilities => {
    const workspaceLocalId =
      workspaceLocalIdByWorktreeLocalId.get(localId) ?? localId;
    return narrowSidebarCapabilities(
      remoteControlClient?.capabilitiesFor?.(localId) ?? baselineCapabilities,
      sidebarHostState,
      {
        softArchive: softArchiveWorkspaceLocalIds.has(workspaceLocalId),
        cloud: workspaceLocalId.startsWith('cloud:ws:'),
        direct: isDirectRowId(workspaceLocalId),
      },
    );
  };

  const pullRequestTarget =
    !newTaskOpen &&
    effectiveTarget.kind === 'worktree' &&
    isCloudLocalId(effectiveTarget.workspaceLocalId) &&
    capabilitiesForTarget(
      effectiveTarget.worktreeLocalId,
    ).activitySectionIds?.includes('pull-request') === true
      ? effectiveTarget
      : null;
  const refreshPullRequest = useCallback(
    (args: { workspaceLocalId: string; worktreeLocalId: string }) =>
      canopyClient.command('pr.refresh', args),
    [canopyClient],
  );
  useCloudPullRequestRefresh({
    enabled: pullRequestTarget !== null,
    workspaceLocalId: pullRequestTarget?.workspaceLocalId ?? '',
    worktreeLocalId: pullRequestTarget?.worktreeLocalId ?? '',
    refresh: refreshPullRequest,
    prStatus:
      pullRequestTarget === null
        ? undefined
        : state.prStatuses[pullRequestTarget.worktreeLocalId],
  });

  const activityRailPresence = useRemoteControlActivityRailPresence({
    state,
    target:
      isMobile && effectiveTarget.kind === 'worktree' ? effectiveTarget : null,
    selectedChatId: effectiveWorktreeChatId,
    sessionId,
    hydrating: panelHydrating,
    chatAttachmentsEnabled:
      effectiveTarget.kind === 'worktree' &&
      capabilitiesForTarget(effectiveTarget.worktreeLocalId).chatAttachments ===
        true,
    ...(effectiveTarget.kind === 'worktree'
      ? {
          activitySectionIds: capabilitiesForTarget(
            effectiveTarget.worktreeLocalId,
          ).activitySectionIds,
          taskSummary: capabilitiesForTarget(effectiveTarget.worktreeLocalId)
            .taskSummary,
        }
      : {}),
    resolveAttachments: isMobile,
    includeFilesTab: true,
  });
  const hasRightPanel =
    (showActivityRail &&
      (targetFilesOnly ||
        activityRailPresence.hasContent ||
        !activityRailPresence.resolved)) ||
    showStandaloneWorkspacePanel ||
    showCloudWorkspaceFiles;
  const rightDrawerTargetKey = ((): string => {
    const composer = newTaskOpen ? 'new-task:' : '';
    switch (effectiveTarget.kind) {
      case 'worktree':
        return `${composer}worktree:${effectiveTarget.workspaceLocalId}:${effectiveTarget.worktreeLocalId}`;
      case 'workspace':
        return `${composer}workspace:${effectiveTarget.workspaceLocalId}`;
      case 'standalone-chat':
        return `${composer}standalone-chat:${effectiveTarget.standaloneChatId}`;
      case 'empty':
        return `${composer}empty`;
    }
  })();
  useEffect(() => {
    queueMicrotask(() =>
      setOpenDrawer((current) => (current === 'right' ? null : current)),
    );
  }, [rightDrawerTargetKey]);

  const appAdvisorAvailable =
    sessionCapabilities?.[REMOTE_CONTROL_CAPABILITY_APP_ADVISOR] === true ||
    remoteControlClient?.capabilities.appAdvisorChats === true;
  const appAdvisorOverlayVisible = !archivedOpen && appAdvisorOpen;
  const botsLabsEnabled = useBotsLabsEnabled();
  const rawBotsSnapshot = useSharedBotsSnapshot();
  const botsScopeContext =
    workspaceContextOrganizations.enabled &&
    workspaceContextOrganizations.loaded
      ? workspaceContextOrganizations.workspaceContext
      : undefined;
  const botsWorkspaceOwners = useMemo(
    () =>
      new Map(
        state.workspaces.map((workspace) => [
          workspace.localId,
          workspace.owner,
        ]),
      ),
    [state.workspaces],
  );
  const botsScope = useMemo(
    () =>
      scopeBots(rawBotsSnapshot, {
        context: botsScopeContext,
        projectOwner: (projectId) => {
          if (!botsWorkspaceOwners.has(projectId)) return null;
          const owner = botsWorkspaceOwners.get(projectId);
          if (owner === undefined || owner.type === 'personal')
            return { kind: 'personal' };
          return owner.type === 'organization'
            ? { kind: 'organization', organizationId: owner.organizationId }
            : null;
        },
        memberships: workspaceContextOrganizations.organizations.map(
          (organization) => organization.id,
        ),
      }),
    [
      botsScopeContext,
      botsWorkspaceOwners,
      rawBotsSnapshot,
      workspaceContextOrganizations.organizations,
    ],
  );
  const botsSnapshot = botsScope.snapshot;
  const botsSectionVisible =
    botsLabsEnabled && deriveBotsSection(botsSnapshot) !== null;
  useEffect(() => {
    if (botsSectionVisible)
      RemoteControlBotSettingsDialog.preload().catch(() => undefined);
  }, [botsSectionVisible]);
  const router = useRouter();
  const shownOrganization = workspaceContextOrganizations.workspaceContext;
  const openPath = useCallback(
    (path: string): void => router.push(path),
    [router],
  );
  const suggestedBots = useWebSuggestedBots({
    enabled: botsSectionVisible,
    bots: canopyClient.bots,
    accountId: viewerUserId,
    organization:
      shownOrganization.kind === 'organization'
        ? (workspaceContextOrganizations.organizations.find(
            (listed) => listed.id === shownOrganization.organizationId,
          ) ?? null)
        : null,
    webCore,
    openPath,
  });
  if (pendingBotsIntent !== null && botsSectionVisible) {
    setPendingBotsIntent(null);
    const pendingBotId = botIdOfOpenIntent(pendingBotsIntent);
    if (pendingBotId === null) {
      setBotsListFocusId(null);
      setCenterOverlay('bots-list');
    } else {
      setShownBotId(pendingBotId);
      setShownBotOpening((current) => ({ nonce: current.nonce + 1 }));
      setCenterOverlay('bot');
    }
  }
  if (centerOverlay === 'bots-list' && !botsSectionVisible)
    setCenterOverlay(null);
  const botsListVisible = !archivedOpen && centerOverlay === 'bots-list';
  if (botsListArchiveId !== null && centerOverlay !== 'bots-list')
    setBotsListArchiveId(null);
  const botsClient =
    canopyClient.capabilities.bots === true ? canopyClient.bots : undefined;
  const botsArchive = useBotArchive(botsClient, botsSnapshot);
  const botTriggersRead = useMemo(():
    | ((botId: string) => Promise<BotTriggersRead | null>)
    | undefined => {
    if (!botTriggersEnabled || botsClient?.botTriggers === undefined)
      return undefined;
    const client = botsClient;
    return (botId) => client.botTriggers?.(botId) ?? Promise.resolve(null);
  }, [botTriggersEnabled, botsClient]);
  const botSchedulesRead = useMemo(():
    | ((botId: string) => Promise<BotSchedulesRead | null>)
    | undefined => {
    if (botsClient?.botSchedules === undefined) return undefined;
    const client = botsClient;
    return (botId) => client.botSchedules?.(botId) ?? Promise.resolve(null);
  }, [botsClient]);
  const botModeRead = useMemo(():
    | ((botId: string) => Promise<BotModeRead | null>)
    | undefined => {
    if (botsClient?.botMode === undefined) return undefined;
    const client = botsClient;
    return (botId) => client.botMode?.(botId) ?? Promise.resolve(null);
  }, [botsClient]);
  const { close: closeBotArchive } = botsArchive;
  useEffect(() => {
    closeBotArchive();
  }, [remoteAuthorityId, closeBotArchive]);
  useEffect(() => {
    if (!botsListVisible) closeBotArchive();
  }, [botsListVisible, closeBotArchive]);
  const clearBotsListArchiveRequest = useCallback(
    (): void => setBotsListArchiveId(null),
    [],
  );
  useBotArchiveRequest(
    botsArchive,
    botsSnapshot,
    botsListVisible ? botsListArchiveId : null,
    clearBotsListArchiveRequest,
  );
  const closeSidebarDrawer = sidebarDrawer.close;
  const openedFilesLandingRef = useRef<number | null>(null);
  const landingPanelKey =
    worktreeLanding === null
      ? null
      : remoteControlPanelWorktreeKey({ sessionId, ...worktreeLanding });
  const landingLayoutLoaded = usePanelLayoutStore(
    (store) =>
      landingPanelKey !== null && store.layouts[landingPanelKey] !== undefined,
  );
  useEffect(() => {
    if (
      archivedOpen ||
      !targetFilesOnly ||
      worktreeLanding === null ||
      landingPanelKey === null ||
      (!isMobile && !landingLayoutLoaded) ||
      openedFilesLandingRef.current === worktreeLanding.requestId ||
      rightDrawerTargetKey !==
        `worktree:${worktreeLanding.workspaceLocalId}:${worktreeLanding.worktreeLocalId}`
    ) {
      return;
    }
    openedFilesLandingRef.current = worktreeLanding.requestId;
    if (!isMobile) {
      openWorkspacePanel(landingPanelKey, 'file-explorer', true);
      return;
    }
    closeSidebarDrawer();
    queueMicrotask(() => setOpenDrawer('right'));
  }, [
    archivedOpen,
    closeSidebarDrawer,
    isMobile,
    landingLayoutLoaded,
    landingPanelKey,
    rightDrawerTargetKey,
    targetFilesOnly,
    worktreeLanding,
  ]);
  const archiveBotFromRow = useCallback(
    (bot: BotRecord): void => {
      closeSidebarDrawer();
      onCloseArchived?.();
      setBotsListFocusId(bot.botId);
      setBotsListArchiveId(bot.botId);
      setCenterOverlay('bots-list');
    },
    [closeSidebarDrawer, onCloseArchived],
  );
  const botsSidebarActions = useBotsSidebarActions(botsClient, botsSnapshot, {
    onArchive: archiveBotFromRow,
  });
  const shownBot =
    centerOverlay === 'bot' && botsSectionVisible
      ? findActiveCustomBot(botsSnapshot, shownBotId)
      : null;
  if (centerOverlay === 'bot' && shownBot === null) setCenterOverlay(null);
  const shownBotVisible = !archivedOpen && shownBot !== null;
  const [workingBotId, setWorkingBotId] = useState<string | null>(null);
  const advisorStatus = useMemo(
    () => ({
      working: appAdvisorWorkEntries.some((entry) => entry.turnActive),
      hasUnread: appAdvisorWorkEntries.some((entry) => entry.hasUnread),
      hasPendingQuestion: appAdvisorWorkEntries.some(
        (entry) => entry.hasQuestion,
      ),
    }),
    [appAdvisorWorkEntries],
  );
  const defaultBot =
    botsSectionVisible && botsSnapshot.status === 'ready'
      ? (botsSnapshot.bots.find((bot) => bot.botId === APP_ADVISOR_BOT_ID) ??
        null)
      : null;
  if (
    botSettingsBotId !== null &&
    (shownBot === null || shownBot.botId !== botSettingsBotId)
  )
    setBotSettingsBotId(null);
  const botChatsServed =
    remoteControlClient?.capabilities.appAdvisorChats === true;
  const centerCovered =
    appAdvisorOverlayVisible || botsListVisible || shownBotVisible;
  const centerOpen = !archivedOpen && !centerCovered;
  const centerShown = centerOpen && !showNewTaskView;

  const chatRouteDisplayedPath = ((): string | null => {
    if (showNewTaskView) return CHAT_PAGE;
    switch (effectiveTarget.kind) {
      case 'empty':
        return null;
      case 'worktree':
        if (!isCloudLocalId(effectiveTarget.workspaceLocalId)) return CHAT_PAGE;
        return activeChatId !== undefined && isCloudLocalId(activeChatId)
          ? chatRoutePath(cloudExternalIdOf(activeChatId))
          : null;
      default:
        return CHAT_PAGE;
    }
  })();
  const resolveRouteChat = useCallback(
    (chatId: string): ChatRouteTarget | null => {
      const chatLocalId = toCloudChatLocalId(chatId);
      const summary = state.chatSummaries.find(
        (candidate) =>
          candidate.chatId === chatLocalId && candidate.scope === 'worktree',
      );
      if (!summary?.workspaceLocalId || !summary.worktreeLocalId) return null;
      return {
        workspaceLocalId: summary.workspaceLocalId,
        worktreeLocalId: summary.worktreeLocalId,
        chatLocalId,
      };
    },
    [state.chatSummaries],
  );
  const openRouteChat = (routeTarget: ChatRouteTarget): void => {
    applySelection({
      kind: 'worktree',
      workspaceLocalId: routeTarget.workspaceLocalId,
      worktreeLocalId: routeTarget.worktreeLocalId,
    });
    setLeftComposerFirst(true);
    writePersistedRemoteControlChatId(
      sessionId,
      routeTarget.workspaceLocalId,
      routeTarget.worktreeLocalId,
      routeTarget.chatLocalId,
    );
    setSelectedWorktreeChat({
      worktreeLocalId: routeTarget.worktreeLocalId,
      chatId: routeTarget.chatLocalId,
    });
  };
  useChatRouteSync({
    host: chatRoute,
    displayedPath: chatRouteDisplayedPath,
    paused: archivedOpen || centerCovered,
    userNavigationSeq: chatRouteNavigationSeq,
    resolveChat: resolveRouteChat,
    openChat: openRouteChat,
    openNewTask: (): void => {
      setCodeSelection(null);
      setNewTaskOpen(true);
      setAppAdvisorOpen(false);
      setOpenDrawer(null);
      leaveChatsDraft();
    },
    reportUnavailable: (): void => {
      toastStore.add({ type: 'warning', message: CHAT_UNAVAILABLE_MESSAGE });
    },
  });
  useChatAttentionAlerts(subscribeChatAttention, toastStore, {
    describe: (chatExternalId) => {
      const summary = state.chatSummaries.find(
        (candidate) =>
          candidate.chatId === toCloudChatLocalId(chatExternalId) &&
          candidate.scope === 'worktree',
      );
      return {
        title: summary === undefined ? undefined : chatTabLabel(summary),
        workspaceName: state.workspaces.find(
          (workspace) => workspace.localId === summary?.workspaceLocalId,
        )?.name,
      };
    },
    isChatInView: (chatExternalId) =>
      !archivedOpen &&
      !centerCovered &&
      document.visibilityState === 'visible' &&
      chatRouteDisplayedPath === chatRoutePath(chatExternalId),
    openChat: (chatExternalId) => {
      const routeTarget = resolveRouteChat(chatExternalId);
      if (routeTarget === null) {
        toastStore.add({ type: 'warning', message: CHAT_UNAVAILABLE_MESSAGE });
        return;
      }
      markUserChatRouteNavigation();
      if (archivedOpen) onCloseArchived?.();
      setAppAdvisorOpen(false);
      setNewTaskOpen(false);
      openRouteChat(routeTarget);
    },
  });
  const appAdvisorNavHidden =
    appAdvisorOverlayVisible && appAdvisorAvailable && appAdvisorNavCollapsed;
  const shownChatsDraft =
    chatsDraft !== null && showNewTaskView && !archivedOpen && !centerCovered
      ? chatsDraft
      : null;
  const shownChatsDraftProjected =
    shownChatsDraft !== null &&
    state.standaloneChats.some(
      (chat) => chat.localId === shownChatsDraft.chatId,
    );

  const visibleTerminalWorktreeKey =
    !archivedOpen &&
    !centerCovered &&
    !showNewTaskView &&
    effectiveTarget.kind === 'worktree'
      ? webTerminalWorktreeKey(
          effectiveTarget.workspaceLocalId,
          effectiveTarget.worktreeLocalId,
        )
      : null;
  useWebTerminalSelectionHost(visibleTerminalWorktreeKey);

  const selectFromNavigation = (next: RemoteControlSidebarTarget): void => {
    sidebarDrawer.close();
    setLeftComposerFirst(true);
    handleSelect(next);
  };

  const handleOpenTerminalNotice = (
    notice: TerminalCompletionNotice,
  ): boolean => {
    const next: RemoteControlSidebarTarget = {
      kind: 'worktree',
      workspaceLocalId: notice.projectId,
      worktreeLocalId: notice.worktreeId,
    };
    if (!isTargetAvailable(next, state)) return false;
    if (
      visibleTerminalWorktreeKey !==
      webTerminalWorktreeKey(notice.projectId, notice.worktreeId)
    ) {
      selectFromNavigation(next);
    }
    revealCloudTerminalPanel(
      remoteControlPanelWorktreeKey({
        sessionId,
        workspaceLocalId: notice.projectId,
        worktreeLocalId: notice.worktreeId,
      }),
      notice.terminalId,
    );
    return true;
  };
  const openFailedRemovalWorktree = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): boolean => {
    const next: RemoteControlSidebarTarget = {
      kind: 'worktree',
      workspaceLocalId,
      worktreeLocalId,
    };
    if (!isTargetAvailable(next, state)) return false;
    selectFromNavigation(next);
    return true;
  };
  useLayoutEffect(() => {
    openFailedRemovalWorktreeRef.current = openFailedRemovalWorktree;
  });

  const railBaseSnapshot = sidebarGroups.state;
  const viewedStandaloneChatId =
    !archivedOpen &&
    !centerCovered &&
    !showNewTaskView &&
    effectiveTarget.kind === 'standalone-chat'
      ? effectiveTarget.standaloneChatId
      : null;
  useRemoteControlFeedbackContext({
    state,
    target: effectiveTarget,
    chatId: activeChatId,
    visible: centerShown,
  });
  const nextChatReadReceipts = updateRemoteControlChatReadReceipts(
    chatReadReceipts.sessionId === sessionId
      ? chatReadReceipts.receipts
      : NO_READ_RECEIPTS,
    state.standaloneChats,
    viewedStandaloneChatId === null
      ? null
      : (() => {
          const matches = state.standaloneChats.filter(
            (chat) => chat.localId === viewedStandaloneChatId,
          );
          return matches.length === 1
            ? viewedChatReadKey(
                manuallyUnreadChats,
                sessionId,
                standaloneReadIdentity(matches[0]),
              )
            : null;
        })(),
    standaloneReadIdentity,
  );
  if (
    chatReadReceipts.sessionId !== sessionId ||
    nextChatReadReceipts !== chatReadReceipts.receipts
  ) {
    setChatReadReceipts({ sessionId, receipts: nextChatReadReceipts });
  }
  const railReadSnapshot = {
    ...railBaseSnapshot,
    standaloneChats: applyRemoteControlChatReadReceipts(
      railBaseSnapshot.standaloneChats,
      nextChatReadReceipts,
      standaloneReadIdentity,
    ),
  };
  const railSnapshot =
    shownChatsDraft && !shownChatsDraftProjected
      ? {
          ...railReadSnapshot,
          standaloneChats: [
            {
              localId: shownChatsDraft.chatId,
              projectLocalId: shownChatsDraft.workspaceLocalId,
              title: CHATS_DRAFT_TITLE,
              archived: false,
              workEntryId: shownChatsDraft.chatId,
              workEntryOrder: -1,
              workEntryCreatedAt: shownChatsDraft.createdAt,
            },
            ...railReadSnapshot.standaloneChats,
          ],
        }
      : railReadSnapshot;

  const sidebarQueries = {
    standaloneChatArchiveErrorFor: (
      chat: Parameters<
        NonNullable<SidebarSurfaceProps['onArchiveStandaloneChat']>
      >[0],
    ): string | undefined =>
      archiveFailures.sessionId === archiveSessionId
        ? archiveFailures.byEntry.get(archiveEntryKey(chat))
        : undefined,
    isAddRepositoryResumable: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): boolean =>
      sidebarCloudAddRepository?.isResumable?.(
        workspaceLocalId,
        worktreeLocalId,
      ) === true,
    isAddRepositoryAvailable: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): boolean =>
      sidebarCloudAddRepository?.isAvailable(
        workspaceLocalId,
        worktreeLocalId,
      ) === true ||
      (state.workspaces.some(
        (workspace) =>
          workspace.localId === workspaceLocalId &&
          workspace.backend !== 'cloud' &&
          workspace.owner?.type === 'organization',
      ) &&
        isWorkspaceCommandDisabled?.(workspaceLocalId) !== true),
    getPipelineEntries: (workspaceLocalId: string, worktreeLocalId: string) =>
      listPipelinesForTarget(
        state,
        { workspaceLocalId, worktreeLocalId },
        syncedPipelines,
      ).map(({ pipeline, runningRun }) => ({
        id: pipeline.localId,
        name: pipeline.name,
        running: runningRun !== undefined,
      })),
    getPipelineSyncPause: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): SyncedInventoryPause | null =>
      syncPause !== null &&
      listPipelinesForTarget(
        state,
        { workspaceLocalId, worktreeLocalId },
        syncedPipelines,
      ).some((entry) => entry.fromSyncedInventory)
        ? syncPause
        : null,
    isLaunchAvailable: (worktreeLocalId: string): boolean =>
      listScriptsForTarget(state, worktreeLocalId).some(
        (entry) => entry.descriptor.scriptName === 'launch',
      ),
    onWorktreeMenuOpened: readMenuRowActivity,
    isLaunchRunning: (worktreeLocalId: string): boolean =>
      isRunInFlight(
        listScriptsForTarget(state, worktreeLocalId).find(
          (entry) => entry.descriptor.scriptName === 'launch',
        )?.latestRun,
      ) || pendingLaunchWorktreeIds.has(worktreeLocalId),
    hasRunningScripts: (
      worktreeLocalId: string,
      workspaceLocalId: string,
    ): boolean =>
      listInFlightScriptKeys(state, workspaceLocalId, worktreeLocalId).length >
      0,
    getPipelinePopoverEntries: (
      worktreeLocalId: string,
      workspaceLocalId: string,
    ) => buildPipelinePopoverEntries(state, worktreeLocalId, workspaceLocalId),
    getTerminalPopoverRows: (worktreeLocalId: string) =>
      terminalPopoverRows.read(state, worktreeLocalId),
    subscribeTerminalPopoverRows: terminalPopoverRows.subscribe,
    isWorkspaceCommandDisabled: (workspaceLocalId: string) =>
      isWorkspaceCommandDisabled?.(workspaceLocalId) === true ||
      offersFilesOnly(capabilitiesForWorkspace(workspaceLocalId)),
    worktreeRetentionDaysFor: sidebarWorktreeRetentionDaysFor,
  };
  const sidebarPolicy: SidebarMutationPolicy = commandsDisabled
    ? {
        kind: 'navigation-only',
        reason: 'link-down',
        capabilities: narrowSidebarCapabilities(
          baselineCapabilities,
          sidebarHostState,
          NO_ROW_TARGET,
        ),
        queries: sidebarQueries,
      }
    : {
        kind: 'live',
        capabilities: narrowSidebarCapabilities(
          baselineCapabilities,
          sidebarHostState,
          NO_ROW_TARGET,
        ),
        capabilitiesFor: capabilitiesForTarget,
        queries: sidebarQueries,
        affordances: {
          onCreateWorktree: pendingCreatedWorktree
            ? undefined
            : handleCreateWorktree,
        },
        commands: {
          itemGroupCommandsFor: (workspaceLocalId) =>
            sidebarGroups.commandsFor({ workspaceLocalId }),
          onCreateStandaloneGroupItem: handleCreateStandaloneGroupItem,
          onGroupError: (_workspaceLocalId, error) => reportGroupError(error),
          onCreateBranchWorktree: pendingCreatedWorktree
            ? undefined
            : handleCreateBranchWorktree,
          onShowWorktreeDebugInfo: sidebarShowDebugInfo
            ? (workspaceLocalId, worktreeLocalId): void => {
                sidebarShowDebugInfo(
                  workspaceLocalId,
                  worktreeLocalId,
                  effectiveTarget.kind === 'worktree' &&
                    effectiveTarget.worktreeLocalId === worktreeLocalId
                    ? (effectiveWorktreeChatId ?? undefined)
                    : undefined,
                );
              }
            : undefined,
          onArchiveWorktree: handleArchiveWorktree,
          onArchiveStandaloneChat: archiveStandaloneChat,
          onRemoveWorktreeInBatch: removeWorktreeInBatch,
          archiveScheduleImpact: canopyClient.archiveScheduleImpact,
          onDeleteWorkspace: remoteControlClient
            ? handleDeleteWorkspace
            : undefined,
          onReviewProjectDeletion: handleReviewProjectDeletion,
          onCancelProjectDeletionReview: projectRepositoryReview.cancel,
          onUpdateWorktree: handleUpdateWorktree,
          onReorderWorkspaces: (activeId, overId): void =>
            handleReorderWorkspaces(activeId, overId, true),
          onReorderWorktrees: (workspaceId, activeId, overId): void =>
            handleReorderWorktrees(workspaceId, activeId, overId, true),
          onLaunchWorktree: handleLaunchWorktree,
          onStopRunningScripts: handleStopRunningScripts,
          onDispatchPipeline: handleDispatchPipeline,
          onLoadClaudeMd: remoteControlClient ? handleLoadClaudeMd : undefined,
          onSaveClaudeMd: remoteControlClient ? handleSaveClaudeMd : undefined,
          onLoadScripts: remoteControlClient ? handleLoadScripts : undefined,
          onSaveScripts: remoteControlClient ? handleSaveScripts : undefined,
          onAddRepositoryRequested: (workspaceLocalId, worktreeLocalId) =>
            sidebarCloudAddRepository?.isAvailable(
              workspaceLocalId,
              worktreeLocalId,
            ) === true
              ? sidebarCloudAddRepository.open(
                  workspaceLocalId,
                  worktreeLocalId,
                )
              : setAddRepositoryWorkspaceId(workspaceLocalId),
          renderWorkspaceScriptsAccessory: (workspaceLocalId) => (
            <RemoteControlDetectedScriptsEntry
              client={scriptActions?.client ?? null}
              workspaceLocalId={workspaceLocalId}
              worktreeLocalId={scriptReviewWorktreeFor(workspaceLocalId)}
            />
          ),
          onUpdateWorkspace: remoteControlClient
            ? handleUpdateWorkspace
            : undefined,
          onSaveWorkspaceArchiveRetention: remoteControlClient
            ? handleSaveWorkspaceArchiveRetention
            : undefined,
        },
      };
  const railOverride =
    appAdvisorOverlayVisible && appAdvisorAvailable ? (
      <RemoteControlAppAdvisorNav
        entries={appAdvisorWorkEntries}
        groups={sidebarGroups.state.appAdvisorItemGroups}
        itemGroupCommands={sidebarGroups.commandsFor({ appAdvisor: true })}
        onGroupError={reportGroupError}
        selectedWorkEntryId={effectiveAppAdvisorWorkEntryId}
        onSelect={setSelectedAppAdvisorWorkEntryId}
        onBack={handleCloseAppAdvisor}
        onToggleCollapsed={(): void => setAppAdvisorNavCollapsed(true)}
        onOpenSettings={(): void => setAppAdvisorSettingsOpen(true)}
        onCreateWorkEntry={handleCreateAppAdvisorWorkEntry}
      />
    ) : null;

  const viewedWorktreeChatId =
    archivedOpen ||
    centerCovered ||
    showNewTaskView ||
    effectiveTarget.kind !== 'worktree'
      ? undefined
      : effectiveSelectedWorktreeChat?.worktreeLocalId ===
          effectiveTarget.worktreeLocalId
        ? effectiveSelectedWorktreeChat.chatId
        : state.chatSummaries.find(
            (summary) =>
              summary.scope === 'worktree' &&
              summary.active === true &&
              summary.workspaceLocalId === effectiveTarget.workspaceLocalId &&
              summary.worktreeLocalId === effectiveTarget.worktreeLocalId,
          )?.chatId;
  const viewedWorktreeChatKey =
    effectiveTarget.kind === 'worktree' && viewedWorktreeChatId !== undefined
      ? sidebarActivityWorktreeChatKey(
          effectiveTarget.workspaceLocalId,
          effectiveTarget.worktreeLocalId,
          viewedWorktreeChatId,
        )
      : null;
  const viewedStandaloneParents = new Set(
    state.standaloneChats
      .filter((chat) => chat.localId === viewedStandaloneChatId)
      .map((chat) => chat.projectLocalId),
  );
  const viewedStandaloneProjectId =
    viewedStandaloneParents.size === 1
      ? viewedStandaloneParents.values().next().value
      : undefined;
  const activityActiveChatKey =
    viewedWorktreeChatKey ??
    (viewedStandaloneChatId !== null && viewedStandaloneProjectId
      ? sidebarActivityStandaloneChatKey(
          viewedStandaloneProjectId,
          viewedStandaloneChatId,
        )
      : null);
  const worktreeReadStateChats = useMemo(
    () => webWorktreeReadStateChats(state.chatSummaries),
    [state.chatSummaries],
  );
  const followedManuallyUnreadChats = followViewedChat(
    manuallyUnreadChats,
    sessionId,
    activityActiveChatKey,
  );
  if (followedManuallyUnreadChats !== manuallyUnreadChats) {
    setManuallyUnreadChats(followedManuallyUnreadChats);
  }
  const activityReadChatKey = viewedChatReadKey(
    followedManuallyUnreadChats,
    sessionId,
    activityActiveChatKey,
  );
  const chatSetUnreadEnabled =
    !commandsDisabled &&
    sessionCapabilities?.[REMOTE_CONTROL_CAPABILITY_CHAT_SET_UNREAD] === true;
  const handleChatUnreadMarked = (
    payload: RemoteControlChatSetUnreadPayload,
  ): void => {
    const chatKey = remoteControlChatSetUnreadKey(payload);
    if (chatKey !== activityActiveChatKey) return;
    setManuallyUnreadChats((current) =>
      recordChatUnreadMark(current, chatKey, payload.unread),
    );
    if (!payload.unread) return;
    setChatReadReceipts((current) => {
      const receipts = withoutReadReceipt(current.receipts, chatKey);
      return receipts === current.receipts ? current : { ...current, receipts };
    });
    setWorktreeChatReadReceipts((current) => {
      const receipts = withoutReadReceipt(current.receipts, chatKey);
      return receipts === current.receipts ? current : { ...current, receipts };
    });
  };
  useRemoteControlChatReadAcknowledgement({
    sessionKey: sessionId,
    available:
      !commandsDisabled &&
      visibleStatus === 'active' &&
      sessionCapabilities?.[REMOTE_CONTROL_CAPABILITY_CHAT_MARK_READ] === true,
    payload: observedRemoteControlChatRead(state, activityReadChatKey),
    completedCommandIds: state.completedCommandIds,
    failedCommandErrors: state.failedCommandErrors,
    send: onSendCommand,
  });
  const currentWorktreeReceipts =
    worktreeChatReadReceipts.sessionId === sessionId
      ? worktreeChatReadReceipts.receipts
      : NO_READ_RECEIPTS;
  const nextWorktreeReceipts = updateRemoteControlChatReadReceipts(
    currentWorktreeReceipts,
    worktreeReadStateChats,
    viewedChatReadKey(
      followedManuallyUnreadChats,
      sessionId,
      viewedWorktreeChatKey,
    ),
  );
  if (
    worktreeChatReadReceipts.sessionId !== sessionId ||
    nextWorktreeReceipts !== worktreeChatReadReceipts.receipts
  ) {
    setWorktreeChatReadReceipts({ sessionId, receipts: nextWorktreeReceipts });
  }
  const activityUnreadSignature = webActivityUnreadSignature(
    applyRemoteControlChatReadReceipts(
      worktreeReadStateChats,
      nextWorktreeReceipts,
    ),
    railReadSnapshot.standaloneChats,
  );
  const continueWorkspaces = state.workspaces.filter((workspace) =>
    snapshotWorkspaceMatchesContext(
      workspace,
      workspaceContextOrganizations.workspaceContext,
    ),
  );
  const continueAttention = continueAttentionFromShellState(
    {
      workspaces: continueWorkspaces,
      worktrees: state.worktrees,
      chatSummaries: state.chatSummaries,
    },
    nextWorktreeReceipts,
  );
  const continueLastViewed = continueLastViewedFromShellState(
    targetSelection.lastViewed,
    {
      workspaces: continueWorkspaces,
      worktrees: state.worktrees,
      chatSummaries: state.chatSummaries,
      standaloneChats: state.standaloneChats,
    },
    {
      worktreeChats: nextWorktreeReceipts,
      standaloneChats: nextChatReadReceipts,
    },
  );
  const openContinueLastViewed = (): void => {
    if (continueLastViewed === null) return;
    const { lastViewed, open } = continueLastViewed;
    if (open.kind === 'worktree-chat') {
      handleChatSearchSelect({
        kind: 'worktree-chat',
        workspaceLocalId: open.workspaceLocalId,
        workspaceName: lastViewed.workspaceName,
        worktreeLocalId: open.worktreeLocalId,
        worktreeName: lastViewed.destinationName,
        chatId: open.chatId,
        title: lastViewed.chatTitle ?? lastViewed.destinationName,
      });
      return;
    }
    handleSelect(open);
    sidebarDrawer.close();
  };
  const openContinueAttention = (item: ContinueAttentionItem): void => {
    const { target } = item;
    if (target.kind === 'chat') {
      handleChatSearchSelect({
        kind: 'worktree-chat',
        workspaceLocalId: target.workspaceId,
        workspaceName: item.workspaceName,
        worktreeLocalId: target.worktreeId,
        worktreeName: item.worktreeName,
        chatId: target.chatId,
        title: item.chatTitle ?? item.worktreeName,
      });
      return;
    }
    handleSelect({
      kind: 'worktree',
      workspaceLocalId: target.workspaceId,
      worktreeLocalId: target.worktreeId,
    });
    sidebarDrawer.close();
  };
  const openActivityChat = (entry: SidebarActivityEntry): void => {
    handleChatSearchSelect(
      entry.kind === 'worktree-chat'
        ? {
            kind: 'worktree-chat',
            workspaceLocalId: entry.workspaceLocalId,
            workspaceName: entry.workspaceName,
            worktreeLocalId: entry.worktreeLocalId,
            worktreeName: entry.branchLabel,
            chatId: entry.chatId,
            title: entry.title,
          }
        : {
            kind: 'standalone-chat',
            workspaceLocalId: entry.projectLocalId,
            workspaceName: entry.workspaceName,
            chatId: entry.chatId,
            title: entry.title,
          },
    );
  };
  const sidebarActivity = useWebSidebarActivityHost({
    authorityId: remoteAuthorityId,
    context: workspaceContextOrganizations.workspaceContext,
    available:
      !commandsDisabled &&
      canopyClient.capabilities.sidebarActivityMode === true,
    client: canopyClient,
    state,
    standaloneChats: railReadSnapshot.standaloneChats,
    unreadSignature: activityUnreadSignature,
    activeChatKey: activityActiveChatKey,
    onOpenChat: openActivityChat,
    onUnavailableChat: () =>
      toastStore.add({ type: 'warning', message: CHAT_UNAVAILABLE_MESSAGE }),
  });

  const reportPendingProjectError = useCallback(
    (message: string): void => {
      toastStore.add({ type: 'error', message });
    },
    [toastStore],
  );
  const listedWorkspaceIds = useMemo(
    () => new Set(state.workspaces.map((workspace) => workspace.localId)),
    [state.workspaces],
  );
  const pendingProjects = useWebPendingProjects({
    client: canopyClient,
    authorityId: remoteAuthorityId,
    context: workspaceContextOrganizations.workspaceContext,
    listedWorkspaceIds,
    onError: reportPendingProjectError,
  });

  const openBotsList = (focusBotId: string | null): void => {
    sidebarDrawer.close();
    onCloseArchived?.();
    setBotsListFocusId(focusBotId);
    setCenterOverlay('bots-list');
  };
  const handleOpenBot = (botId: string, origin?: BotOpenOrigin): void => {
    if (botId !== APP_ADVISOR_BOT_ID) {
      sidebarDrawer.close();
      onCloseArchived?.();
      setShownBotId(botId);
      const pinnedProject =
        origin === undefined
          ? undefined
          : state.workspaces.find(
              (workspace) => workspace.localId === origin.pinnedProjectId,
            );
      setShownBotOpening((current) => ({
        nonce: current.nonce + 1,
        ...(pinnedProject === undefined
          ? {}
          : {
              contextProject: {
                id: pinnedProject.localId,
                name: pinnedProject.name,
              },
            }),
      }));
      setCenterOverlay(
        origin === undefined && centerOverlay === 'bot' && shownBotId === botId
          ? null
          : 'bot',
      );
      return;
    }
    sidebarDrawer.close();
    onCloseArchived?.();
    setAppAdvisorOpen((open) => !open);
  };
  const openBotSettings = (botId: string): void => {
    sidebarDrawer.close();
    onCloseArchived?.();
    if (!(centerOverlay === 'bot' && shownBotId === botId)) {
      setShownBotId(botId);
      setShownBotOpening((current) => ({ nonce: current.nonce + 1 }));
      setCenterOverlay('bot');
    }
    setBotSettingsBotId(botId);
  };
  const hoverClient = botChatsServed ? remoteControlClient : undefined;
  const renderBotHoverPreview = useMemo(():
    | ((bot: BotRecord) => ReactNode)
    | undefined => {
    if (hoverClient === undefined || remoteAuthorityId === null)
      return undefined;
    return (bot) => (
      <WebBotHoverPreview
        bot={bot}
        client={hoverClient}
        authorityId={remoteAuthorityId}
        readSchedules={botSchedulesRead}
      />
    );
  }, [botSchedulesRead, hoverClient, remoteAuthorityId]);
  const botsSidebarSection = botsSectionVisible ? (
    <BotsSidebarSection
      snapshot={botsSnapshot}
      statusFor={(botId) =>
        botId === APP_ADVISOR_BOT_ID
          ? advisorStatus
          : botId === workingBotId &&
              shownBotVisible &&
              shownBot.botId === botId
            ? { working: true }
            : undefined
      }
      collapsed={botsSectionCollapsed}
      onCollapsedChange={setBotsSectionCollapsed}
      selectedBotId={
        appAdvisorOverlayVisible
          ? APP_ADVISOR_BOT_ID
          : shownBotVisible
            ? shownBot.botId
            : null
      }
      onOpenBot={handleOpenBot}
      onOpenBotsList={(): void => openBotsList(null)}
      actions={botsSidebarActions}
      onOpenBotSettings={openBotSettings}
      canOpenBotSettings={canOpenWebBotSettings}
      touch={isMobile}
      {...(suggestedBots === undefined ? {} : { suggestions: suggestedBots })}
      {...(renderBotHoverPreview === undefined
        ? {}
        : { renderHoverPreview: renderBotHoverPreview })}
      botOrder={botsSectionOrder}
      {...(sidebarSections === undefined
        ? {}
        : { onReorderBots: reorderBotsSection })}
      {...(botsScope.filter === undefined ? {} : { scope: botsScope.filter })}
    />
  ) : null;

  useSidebarLiveSource({
    snapshot: railSnapshot,
    releaseSeed: sidebarReleaseSeed,
    activitySources: sidebarActivitySources,
    contentState: sidebarContentState,
    selection: shownChatsDraft
      ? { kind: 'standalone-chat', standaloneChatId: shownChatsDraft.chatId }
      : archivedOpen || centerCovered || effectiveTarget.kind === 'empty'
        ? null
        : effectiveTarget,
    policy: sidebarPolicy,
    chatSearchHydrating,
    worktreeChats: searchWorktreeChats,
    onChatSearchSelect: handleChatSearchSelect,
    surfaceProps: {
      ...(workspaceContextOrganizations.enabled
        ? { context: workspaceContextOrganizations.workspaceContext }
        : {}),
      workspaceSnapshotVersion: state.workspaces,
      pendingProjects,
      activity: sidebarActivity,
      activityToggleInHeader: true,
      activityToggleInContextRow: true,
      projectListRetainedWorkspaceIds: [
        ...(archivedContent != null && archivedScope
          ? [cloudWorkspaceLocalId(archivedScope)]
          : []),
        ...(pairedArchiveAvailable
          ? state.workspaces
              .filter(
                (workspace) =>
                  workspace.type === 'cowork' && workspace.backend !== 'cloud',
              )
              .map((workspace) => workspace.localId)
          : []),
        ...(pairedArchiveWorkspace ? [pairedArchiveWorkspace.localId] : []),
      ],
      ...(botsSectionVisible
        ? {
            botsSection: botsSidebarSection,
          }
        : {
            appAdvisorActive: appAdvisorOverlayVisible,
            onOpenAppAdvisor: (): void => {
              sidebarDrawer.close();
              onCloseArchived?.();
              setAppAdvisorOpen((open) => !open);
            },
          }),
      onOpenCreateWorkspaceOverride: sidebarCreateWorkspaceOverride,
      onOpenWorkspaceSettingsOverride: sidebarWorkspaceSettingsOverride,
      transformWorktreeMenuItems: sidebarTransformWorktreeMenuItems,
      renderWorktreeStatus: sidebarRenderWorktreeStatus,
      sharedWorkspaceIds: sidebarSharedWorkspaceIds,
      hiddenWorktreeIds: sidebarHiddenWorktreeIds,
      navItemActions: sidebarNavItemActions({
        ledgerFeed: ledgerFeedEnabled,
        workflowsPage: workflowsPageEnabled,
        artifacts: artifactsNavEnabled,
        onConnectDevice: sidebarConnectDevice,
        closeDrawer: sidebarDrawer.close,
      }),
      workspacesSectionCollapsible: sidebarOwnsChrome,
      onWorkspaceCollapsedChange: handleWorkspaceCollapsedChange,
      headerSlot:
        sidebarOwnsChrome && brand ? (
          <SidebarBrandRow brand={brand} />
        ) : undefined,
      createTaskActive: showNewTaskView && !archivedOpen && !shownChatsDraft,
      footerCallout:
        sidebarFooterCallout ||
        showCloudArchived ||
        (remoteControlClient &&
          (state.autoDeleteAttention?.length ?? 0) > 0) ? (
          <>
            {sidebarFooterCallout}
            {showCloudArchived && <CloudArchivedGlobalLink />}
            {remoteControlClient &&
              (state.autoDeleteAttention?.length ?? 0) > 0 && (
                <AutoDeleteAttentionPanel
                  client={remoteControlClient}
                  attention={state.autoDeleteAttention ?? []}
                  notify={({ id, message, review }) => {
                    toastStore.add({
                      key: id,
                      type: 'warning',
                      message,
                      blockMessageFromReplay: true,
                      action: {
                        label: 'Review worktree recovery',
                        run: review,
                      },
                    });
                  }}
                  notifyReason={(message) => {
                    toastStore.add({ type: 'warning', message });
                  }}
                />
              )}
          </>
        ) : undefined,
      footer: sidebarFooter,
      additionalRows: sidebarAdditionalRows,
      projectsUnavailable: sidebarProjectsUnavailable,
      contextRowSlot: sidebarContextRow,
      renderArchivedSection: sidebarArchivedSection,
      renderCoworkArchivedSection: pairedArchiveAvailable
        ? (workspaceId) => {
            const workspace = state.workspaces.find(
              (item) => item.localId === workspaceId,
            );
            if (workspace?.type !== 'cowork' || workspace.backend === 'cloud') {
              return null;
            }
            return (
              <MoreRow
                selected={pairedArchiveWorkspace?.localId === workspaceId}
                onOpen={() => {
                  if (pairedArchiveOwner === null) return;
                  onCloseCloudArchived?.();
                  setPairedArchive({
                    sessionId: pairedArchiveOwner,
                    workspaceId,
                  });
                }}
                testId={`remote-control-archived-nav-${workspaceId}`}
              />
            );
          }
        : undefined,
      hiddenWorktreesPlacement: isMobile
        ? undefined
        : sidebarHiddenWorktreesPlacement,
      pendingRevealTarget:
        !centerCovered && effectiveTarget.kind === 'worktree'
          ? {
              workspaceLocalId: effectiveTarget.workspaceLocalId,
              worktreeLocalId: effectiveTarget.worktreeLocalId,
            }
          : null,
      onSelect: (next): void => {
        if (!next) return;
        if (
          shownChatsDraft &&
          !shownChatsDraftProjected &&
          next.kind === 'standalone-chat' &&
          next.standaloneChatId === shownChatsDraft.chatId
        ) {
          sidebarDrawer.close();
          return;
        }
        selectFromNavigation(next);
      },
      onCreateTask: handleCreateTask
        ? (): void => {
            sidebarDrawer.close();
            handleCreateTask();
          }
        : undefined,
      onCreateChatsSectionChat:
        chatsWorkspacePresent && !commandsDisabled
          ? (): void => {
              sidebarDrawer.close();
              handleCreateChatsSectionChat();
            }
          : undefined,
      createTaskTooltip,
    },
  });
  useSidebarChrome(
    {
      railHidden: appAdvisorNavHidden && !archivedOpen,
      railOverride,
      ownsMobileTopBar: true,
      contentContainment: 'none',
    },
    CHAT_CHROME_SCOPE,
  );

  const renderRightPanel = (
    variant: 'rail' | 'drawer',
    onOpenCode: (selection: RemoteControlCodeViewerSelection) => void,
  ): ReactNode => {
    if (showCloudWorkspaceFiles && effectiveTarget.kind === 'workspace') {
      const workspaceLocalId = effectiveTarget.workspaceLocalId;
      return (
        <RemoteControlWorkspaceFilesPanel
          workspaceLocalId={workspaceLocalId}
          chatSummaries={state.chatSummaries}
          onOpenPreview={(row): void =>
            onOpenCode({
              kind: 'file',
              title: row.name,
              mediaType: row.version.mediaType,
              request: {
                projectId: workspaceLocalId,
                worktreeId: workspaceLocalId,
                fileRootLocalId: cloudWorkspaceFilesRootId(
                  workspaceLocalId,
                  workspaceLocalId,
                ),
                relativePath: cloudWorkspaceFileRelativePath(
                  row.id,
                  row.version.id,
                  row.name,
                ),
              },
            })
          }
        />
      );
    }
    if (effectiveTarget.kind === 'worktree' && targetFilesOnly) {
      return (
        <RemoteControlFileExplorerPanel
          state={state}
          target={effectiveTarget}
          commandsDisabled={workspaceScopedCommandsDisabled(
            effectiveTarget.workspaceLocalId,
          )}
          onSendCommand={onSendCommand}
          onOpenCode={onOpenCode}
          onFilesRenamed={followRenamedFiles}
          isVisible
          hydrating={panelHydrating}
          touchTarget
        />
      );
    }
    if (effectiveTarget.kind === 'worktree') {
      return (
        <RemoteControlSharedActivityPanel
          variant={variant}
          state={state}
          target={effectiveTarget}
          sessionId={sessionId}
          commandsDisabled={workspaceScopedCommandsDisabled(
            effectiveTarget.workspaceLocalId,
          )}
          selectedChatId={effectiveWorktreeChatId}
          onSendCommand={onSendCommand}
          onOpenCode={onOpenCode}
          hydrating={panelHydrating}
          scriptsReviewAction={
            scriptActions?.client && (
              <RemoteControlDetectedScriptsEntry
                compact
                client={scriptActions.client}
                workspaceLocalId={effectiveTarget.workspaceLocalId}
                worktreeLocalId={effectiveTarget.worktreeLocalId}
              />
            )
          }
          chatAttachmentsEnabled={
            capabilitiesForTarget(effectiveTarget.worktreeLocalId)
              .chatAttachments === true
          }
          pipelineControlEnabled={isActivitySectionInteractive(
            'pipeline-runs',
            capabilitiesForTarget(effectiveTarget.worktreeLocalId),
          )}
          syncedPipelines={syncedPipelines}
          syncPause={syncPause}
        />
      );
    }
    const coworkChat = state.standaloneChats.find(
      (chat) => chat.localId === standaloneChatId,
    );
    return (
      <RemoteControlStandaloneWorkspacePanel
        variant={variant}
        state={state}
        standaloneChatId={standaloneChatId}
        workspaceItems={workspaceItems}
        files={
          coworkChat?.projectLocalId ? (
            <RemoteControlFileExplorerPanel
              state={state}
              target={{
                kind: 'worktree',
                workspaceLocalId: coworkChat.projectLocalId,
                worktreeLocalId: coworkChat.workEntryId ?? 'home',
              }}
              commandsDisabled={workspaceScopedCommandsDisabled(
                coworkChat.projectLocalId,
              )}
              onSendCommand={onSendCommand}
              onOpenCode={onOpenCode}
              onFilesRenamed={followRenamedFiles}
              isVisible={!showNewTaskView}
              selectedChatId={coworkChat.localId}
              hydrating={panelHydrating}
            />
          ) : undefined
        }
      />
    );
  };

  const renderWorktreeTopBar = (
    workspaceLocalId: string,
    worktreeLocalId: string,
    content?: ReactNode,
  ): ReactNode => {
    const worktree = state.worktrees.find(
      (w) =>
        w.localId === worktreeLocalId &&
        w.workspaceLocalId === workspaceLocalId,
    );
    const badgeWorkspace = state.workspaces.find(
      (workspace) => workspace.localId === workspaceLocalId,
    );
    const workspaceBadge = badgeWorkspace ? (
      <ProjectAvatarBadge
        workspaceId={badgeWorkspace.localId}
        kind={badgeWorkspace.type ?? 'single-repo'}
        temporary={badgeWorkspace.temporary}
        color={badgeWorkspace.temporary ? undefined : badgeWorkspace.color}
        fallbackColor={workspaceColor(badgeWorkspace)}
        avatarUrl={badgeWorkspace.avatarUrl}
      />
    ) : undefined;
    const launchEntries = listLaunchEntries(state, worktreeLocalId);
    const firstLaunchEntry = launchEntries[0];
    const launchScript = firstLaunchEntry
      ? toProtocolScriptDescriptor(firstLaunchEntry.descriptor)
      : undefined;
    const activeLaunchRun = launchEntries.find(({ latestRun }) =>
      isRunInFlight(latestRun),
    )?.latestRun;
    const runForBar = activeLaunchRun ?? firstLaunchEntry?.latestRun;
    const launchRun = runForBar ? toProtocolScriptRun(runForBar) : undefined;
    const baseBranchLabel =
      state.prStatuses[worktreeLocalId]?.baseBranch ??
      worktree?.trackedBaseBranch;
    const hostActions: WorktreeTopBarScriptHostActions = {
      onRunScript: (): void =>
        // eslint-disable-next-line react-hooks/refs
        handleLaunchWorktree(workspaceLocalId, worktreeLocalId),
      onCancelScript: (run): void =>
        // eslint-disable-next-line react-hooks/refs
        handleCancelLaunch(workspaceLocalId, worktreeLocalId, run),
    };
    const prActionRow = isCloudLocalId(workspaceLocalId)
      ? state.prActionRows?.[worktreeLocalId]
      : undefined;
    const prHeader =
      prActionRow !== undefined &&
      prActionRow.repo !== null &&
      !workspaceScopedCommandsDisabled(workspaceLocalId)
        ? {
            row: prActionRow,
            prStatus: state.prStatuses[worktreeLocalId],
            workspaceLocalId,
            worktreeLocalId,
          }
        : null;
    const topBar = (
      <WorktreeTopBar
        {...(prHeader === null
          ? {}
          : {
              statusActions: <CloudPullRequestStatusActions {...prHeader} />,
              primaryAction: <CloudPullRequestCreateAction {...prHeader} />,
              baseBranchAccessory: (
                <CloudPullRequestBaseBranchDrift {...prHeader} />
              ),
            })}
        workspaceBadge={workspaceBadge}
        branchLabel={worktree?.branch ?? ''}
        baseBranchLabel={baseBranchLabel}
        launchScript={launchScript}
        launchRun={launchRun}
        launchPending={pendingLaunchWorktreeIds.has(worktreeLocalId)}
        launchStopping={pendingCancelWorktreeIds.has(worktreeLocalId)}
        commandsDisabled={workspaceScopedCommandsDisabled(workspaceLocalId)}
        hostActions={hostActions}
      />
    );
    const failure = prActionRow ? (
      <CloudPullRequestActionError
        row={prActionRow}
        worktreeLocalId={worktreeLocalId}
      />
    ) : null;
    if (content === undefined)
      return (
        <>
          {topBar}
          {failure}
        </>
      );
    const panelKey = remoteControlPanelWorktreeKey({
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    });
    const stopping = pendingCancelWorktreeIds.has(worktreeLocalId);
    const stop = activeLaunchRun !== undefined || stopping;
    return (
      <WorktreeActivityProvider
        worktreeId={worktreeLocalId}
        location={isCloudLocalId(workspaceLocalId) ? 'Cloud' : 'Remote'}
        branch={worktree?.branch ?? ''}
        baseBranch={
          baseBranchLabel
            ? {
                label: baseBranchLabel,
                accessory: prHeader && (
                  <CloudPullRequestBaseBranchDrift {...prHeader} />
                ),
              }
            : undefined
        }
        pullRequestActions={
          prHeader && (
            <CloudPullRequestStatusActions
              {...prHeader}
              section="pull-request"
            />
          )
        }
        onViewChanges={() => openWorkspacePanel(panelKey, 'activity-card')}
        actions={
          <>
            {prHeader && (
              <CloudPullRequestStatusActions {...prHeader} section="actions" />
            )}
            <ActivityActionRow
              icon={<FilesIcon />}
              label="Open files"
              onClick={() => openWorkspacePanel(panelKey, 'file-explorer')}
            />
            {capabilitiesForTarget(worktreeLocalId).terminalPty && (
              <ActivityActionRow
                icon={<TerminalIcon />}
                label="Open terminal"
                onClick={() => openWorkspacePanel(panelKey, 'terminal')}
              />
            )}
            {(stop || launchScript) && (
              <ActivityActionRow
                icon={stop ? <StopIcon /> : <LaunchIcon />}
                label={stopping ? 'Stopping' : stop ? 'Stop' : 'Launch'}
                disabled={
                  workspaceScopedCommandsDisabled(workspaceLocalId) ||
                  stopping ||
                  (!stop && pendingLaunchWorktreeIds.has(worktreeLocalId))
                }
                onClick={() => {
                  if (stop) {
                    if (launchRun) void hostActions.onCancelScript?.(launchRun);
                  } else if (launchScript)
                    void hostActions.onRunScript?.(launchScript);
                }}
              />
            )}
          </>
        }
      >
        {failure}
        {content}
      </WorktreeActivityProvider>
    );
  };

  const worktreeTopBarSuppressed = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): boolean => {
    if (!isRepolessWorkspace(state, workspaceLocalId)) return false;
    const branch = state.worktrees.find(
      (w) =>
        w.localId === worktreeLocalId &&
        w.workspaceLocalId === workspaceLocalId,
    )?.branch;
    return !branch || branch === CLOUD_SYNTHETIC_BRANCH;
  };

  const worktreeTopBarNode =
    isMobile &&
    !newTaskOpen &&
    effectiveTarget.kind === 'worktree' &&
    !worktreeTopBarSuppressed(
      effectiveTarget.workspaceLocalId,
      effectiveTarget.worktreeLocalId,
    )
      ? renderWorktreeTopBar(
          effectiveTarget.workspaceLocalId,
          effectiveTarget.worktreeLocalId,
        )
      : undefined;

  const appAdvisorCommandsDisabled =
    workspaceScopedCommandsDisabled('app-advisor');
  const botsListProjects = state.workspaces
    .filter((workspace) => !isCloudLocalId(workspace.localId))
    .map((workspace) => ({ id: workspace.localId, name: workspace.name }));
  const wrapCenterWithAppAdvisor = (inner: ReactNode): ReactNode => (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <div
        className={
          archivedOpen || centerCovered
            ? 'hidden'
            : 'flex min-h-0 min-w-0 flex-1'
        }
      >
        {inner}
      </div>
      {archivedOpen && (
        <div
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
          data-testid="cloud-archived-shell"
        >
          {pairedArchiveWorkspace ? (
            <RemoteControlArchivedWorkEntriesPage
              key={`${pairedArchiveOwner}:${pairedArchiveWorkspace.localId}`}
              workspaceId={pairedArchiveWorkspace.localId}
              workspaceName={pairedArchiveWorkspace.name}
              count={pairedArchiveWorkspace.archivedContainerCount ?? 0}
              connected={
                !remoteControlCommandsDisabled &&
                remoteControlStatus === 'active'
              }
              readPage={readPairedArchivePage}
              onClose={onCloseArchived}
            />
          ) : (
            archivedContent
          )}
        </div>
      )}
      {botsListVisible && (
        <div
          className="min-h-0 min-w-0 flex-1 overflow-y-auto pt-8 pb-8"
          data-testid="remote-control-bots-list"
        >
          <PageColumn width="wide">
            <BotsListPage
              snapshot={botsSnapshot}
              projects={botsListProjects}
              {...(botsScope.filter === undefined
                ? {}
                : { scope: botsScope.filter })}
              onOpenBot={handleOpenBot}
              canOpenBot={(botId): boolean =>
                botId === APP_ADVISOR_BOT_ID || botChatsServed
              }
              focusBotId={botsListFocusId}
              archive={botsArchive}
              headingInset="none"
            />
          </PageColumn>
        </div>
      )}
      {shownBotVisible && botChatsServed && remoteControlClient && (
        <RemoteControlBotChat
          key={`${shownBot.botId}:${shownBotOpening.nonce}`}
          onWorkingBotChange={setWorkingBotId}
          bot={shownBot}
          client={remoteControlClient}
          state={state}
          sessionId=""
          visibleStatus={visibleStatus}
          commandsDisabled={appAdvisorCommandsDisabled}
          onSendCommand={onSendCommand}
          onOpenSettings={(): void => setBotSettingsBotId(shownBot.botId)}
          initialContextProject={shownBotOpening.contextProject}
          mobile={isMobile}
          onClose={handleCloseAppAdvisor}
          onOpenBotsList={(): void => openBotsList(shownBot.botId)}
          emptyState={<WebBotEmptyState bot={shownBot} />}
        />
      )}
      {shownBotVisible && !botChatsServed && (
        <BotWorkspaceUnavailable
          bot={shownBot}
          mobile={isMobile}
          onClose={handleCloseAppAdvisor}
          onOpenBotsList={(): void => openBotsList(shownBot.botId)}
          onOpenSettings={(): void => setBotSettingsBotId(shownBot.botId)}
          testIdPrefix="remote-control-bot"
        />
      )}
      {shownBotVisible && botSettingsBotId === shownBot.botId ? (
        <WebSlackConnectionSlotProvider
          key={draftOwnerKey ?? sessionId}
          accountKey={draftOwnerKey ?? sessionId}
          deviceId={syncedInventoryRelayDeviceId ?? null}
        >
          <Suspense fallback={null}>
            <RemoteControlBotSettingsDialog
              snapshot={botsSnapshot}
              botId={shownBot.botId}
              projects={botsListProjects}
              {...(botModeRead === undefined
                ? {}
                : {
                    mode: (
                      <WebBotModeSetting
                        key={shownBot.botId}
                        read={botModeRead}
                        botId={shownBot.botId}
                        layout="field"
                      />
                    ),
                  })}
              {...(botTriggersRead === undefined
                ? {}
                : {
                    triggers: (slack: ReactNode | null): ReactNode => (
                      <WebBotTriggersTab
                        key={shownBot.botId}
                        read={botTriggersRead}
                        botId={shownBot.botId}
                        botName={shownBot.name}
                        hasPinnedProjects={shownBot.pins.length > 0}
                        repositories={botPinNames(shownBot, botsListProjects)}
                        slack={slack}
                        deviceId={syncedInventoryRelayDeviceId ?? null}
                        onOpenPath={openPath}
                      />
                    ),
                  })}
              {...(botSchedulesRead === undefined
                ? {}
                : {
                    schedules: (): ReactNode => (
                      <WebBotSchedulesTab
                        key={shownBot.botId}
                        read={botSchedulesRead}
                        botId={shownBot.botId}
                      />
                    ),
                  })}
              onClose={(): void => setBotSettingsBotId(null)}
            />
          </Suspense>
        </WebSlackConnectionSlotProvider>
      ) : null}
      {appAdvisorOverlayVisible && !appAdvisorAvailable && (
        <RemoteControlAppAdvisorConnectPrompt
          paired={false}
          onClose={handleCloseAppAdvisor}
        />
      )}
      {appAdvisorOverlayVisible && appAdvisorAvailable && (
        <RemoteControlAppAdvisorOverlay
          sessionId=""
          state={state}
          visibleStatus={visibleStatus}
          commandsDisabled={appAdvisorCommandsDisabled}
          onSendCommand={onSendCommand}
          selectedWorkEntryId={effectiveAppAdvisorWorkEntryId}
          onViewedChatChange={setAppAdvisorViewedChatId}
          requestedChat={appAdvisorChatRequest}
          onRequestedChatHandled={handleAppAdvisorChatRequestHandled}
          navCollapsed={appAdvisorNavCollapsed}
          onBack={handleCloseAppAdvisor}
          onToggleNavCollapsed={(): void =>
            setAppAdvisorNavCollapsed((collapsed) => !collapsed)
          }
          onOpenSettings={(): void => setAppAdvisorSettingsOpen(true)}
          onCreateWorkEntry={handleCreateAppAdvisorWorkEntry}
          onClose={handleCloseAppAdvisor}
          mobile={isMobile}
        />
      )}
      {addRepositoryWorkspace && remoteControlClient && (
        <DialogModal
          title="New shared multi-repo project"
          titleId="shared-multi-repo-title"
          maxWidth="xl"
          maxHeight="calc(100dvh - 2rem)"
          scrollableBody={false}
          onClose={() => setAddRepositoryWorkspaceId(null)}
        >
          <OrgSharedMultiRepoSetup
            key={addRepositoryWorkspace.localId}
            mode="combine"
            hostClient={remoteControlClient}
            sources={[
              {
                kind: 'workspace',
                id: addRepositoryWorkspace.localId,
                name: addRepositoryWorkspace.name,
              },
            ]}
            onClose={() => setAddRepositoryWorkspaceId(null)}
            onReady={handleAddRepositorySharedReady}
          />
        </DialogModal>
      )}
      {appAdvisorOverlayVisible && appAdvisorSettingsOpen ? (
        <WebSlackConnectionSlotProvider
          key={draftOwnerKey ?? sessionId}
          accountKey={draftOwnerKey ?? sessionId}
          deviceId={syncedInventoryRelayDeviceId ?? null}
        >
          <RemoteControlAppAdvisorSettingsModal
            onClose={(): void => setAppAdvisorSettingsOpen(false)}
            onLoad={handleLoadAppAdvisorSettings}
            {...(botModeRead === undefined
              ? {}
              : {
                  mode: (
                    <WebBotModeSetting
                      key={remoteAuthorityId ?? ''}
                      read={botModeRead}
                      botId={APP_ADVISOR_BOT_ID}
                      layout="field"
                    />
                  ),
                })}
            {...(defaultBot === null || botTriggersRead === undefined
              ? {}
              : {
                  triggers: (slack: ReactNode | null): ReactNode => (
                    <WebBotTriggersTab
                      key={`${remoteAuthorityId ?? ''}:${defaultBot.botId}`}
                      read={botTriggersRead}
                      botId={defaultBot.botId}
                      botName={defaultBot.name}
                      hasPinnedProjects={defaultBot.pins.length > 0}
                      repositories={botPinNames(defaultBot, botsListProjects)}
                      slack={slack}
                      deviceId={syncedInventoryRelayDeviceId ?? null}
                      onOpenPath={openPath}
                    />
                  ),
                })}
            {...(defaultBot === null || botSchedulesRead === undefined
              ? {}
              : {
                  schedules: (): ReactNode => (
                    <WebBotSchedulesTab
                      key={`${remoteAuthorityId ?? ''}:${defaultBot.botId}`}
                      read={botSchedulesRead}
                      botId={defaultBot.botId}
                    />
                  ),
                })}
          />
        </WebSlackConnectionSlotProvider>
      ) : null}
    </div>
  );

  const retryableNewTaskCreate =
    !newTaskOpen &&
    pendingCreatedWorktree?.submission &&
    (targetWorkspaceLocalId === undefined ||
      pendingCreatedWorktree.workspaceLocalId === targetWorkspaceLocalId) &&
    pendingCreatedWorktree.createError
      ? pendingCreatedWorktree
      : null;
  const retryableNewTaskDelivery =
    pendingNewTaskDelivery?.error &&
    effectiveTarget.kind === 'worktree' &&
    effectiveTarget.workspaceLocalId ===
      pendingNewTaskDelivery.workspaceLocalId &&
    effectiveTarget.worktreeLocalId === pendingNewTaskDelivery.worktreeLocalId
      ? pendingNewTaskDelivery
      : null;

  const selectChatTarget = useCallback(
    (selection: {
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }): void => {
      handleSelectRef.current({
        kind: 'worktree',
        workspaceLocalId: selection.workspaceLocalId,
        worktreeLocalId: selection.worktreeLocalId,
      });
      setSelectedWorktreeChat({
        worktreeLocalId: selection.worktreeLocalId,
        chatId: selection.chatId,
      });
    },
    [],
  );
  const renderComposerNotice = chatComposerNotice
    ? (chatId: string): ReactNode =>
        chatComposerNotice({ chatId, selectTarget: selectChatTarget })
    : undefined;
  const renderLatestTurnAction = chatTurnAction
    ? (
        chatId: string,
        { disabled }: { readonly disabled: boolean },
      ): ReactNode =>
        chatTurnAction({
          chatId,
          disabled,
          selectTarget: selectChatTarget,
        })
    : undefined;

  const overviewPending =
    pendingCreatedWorktree?.refreshError === WORKTREE_CREATE_PENDING_MESSAGE;
  const overviewAuthored =
    overviewPending || pendingCreatedWorktree?.refreshRetryable === false;
  const renderPendingTaskNotices = (): ReactNode =>
    retryableNewTaskCreate ||
    pendingCreatedWorktree?.refreshError ||
    retryableNewTaskDelivery ? (
      <div className="flex shrink-0 flex-col gap-2 px-3 pt-3">
        {retryableNewTaskCreate && (
          <Notice
            errorSource="remote-control-new-task-create-error"
            intent="destructive"
            data-testid="remote-control-new-task-create-error"
            title="Couldn't create the task"
            actions={
              <>
                {retryableNewTaskCreate.createError ? (
                  <CopyDetailsButton
                    details={retryableNewTaskCreate.createError}
                  />
                ) : null}
                <NoticeButton
                  data-testid="remote-control-new-task-create-retry"
                  disabled={workspaceScopedCommandsDisabled(
                    retryableNewTaskCreate.workspaceLocalId,
                  )}
                  onClick={retrySavedNewTaskCreate}
                >
                  Try again
                </NoticeButton>
              </>
            }
          >
            Your draft is saved.
          </Notice>
        )}
        {pendingCreatedWorktree?.refreshError && (
          <Notice
            data-testid="remote-control-new-task-overview-error"
            {...(overviewPending
              ? { intent: 'neutral' as const }
              : {
                  errorSource: 'remote-control-new-task-overview-error',
                  intent: 'destructive' as const,
                  title: "Couldn't refresh the project overview",
                })}
            actions={
              <>
                {overviewAuthored ? null : (
                  <CopyDetailsButton
                    details={pendingCreatedWorktree.refreshError}
                  />
                )}
                {pendingCreatedWorktree.refreshRetryable !== false ? (
                  <NoticeButton
                    data-testid="remote-control-new-task-overview-retry"
                    disabled={
                      workspaceScopedCommandsDisabled(
                        pendingCreatedWorktree.workspaceLocalId,
                      ) || pendingCreatedWorktree.refreshingOverview
                    }
                    onClick={() =>
                      void refreshCreatedWorktreeOverview(
                        pendingCreatedWorktree.requestId,
                        pendingCreatedWorktree.restored
                          ? NEW_TASK_CREATE_TIMEOUT_MS
                          : undefined,
                      )
                    }
                  >
                    Try again
                  </NoticeButton>
                ) : null}
              </>
            }
          >
            {overviewAuthored ? pendingCreatedWorktree.refreshError : null}
          </Notice>
        )}
        {retryableNewTaskDelivery && (
          <Notice
            errorSource="remote-control-new-task-delivery-error"
            intent="destructive"
            data-testid="remote-control-new-task-delivery-error"
            title="Couldn't send the saved draft"
            actions={
              <>
                {retryableNewTaskDelivery.error ? (
                  <CopyDetailsButton details={retryableNewTaskDelivery.error} />
                ) : null}
                {retryableNewTaskDelivery.retryable ? (
                  <NoticeButton
                    data-testid="remote-control-new-task-delivery-retry"
                    disabled={workspaceScopedCommandsDisabled(
                      retryableNewTaskDelivery.workspaceLocalId,
                    )}
                    onClick={() =>
                      hydrateNewTaskDelivery(retryableNewTaskDelivery)
                    }
                  >
                    Try again
                  </NoticeButton>
                ) : null}
              </>
            }
          >
            Your draft is saved.
          </Notice>
        )}
      </div>
    ) : null;

  const openCodeInGrid = (
    selection: RemoteControlCodeViewerSelection,
  ): void => {
    openCodeViewer(selection);
    if (effectiveTarget.kind !== 'worktree') return;
    const worktreeKey = remoteControlPanelWorktreeKey({
      sessionId,
      workspaceLocalId: effectiveTarget.workspaceLocalId,
      worktreeLocalId: effectiveTarget.worktreeLocalId,
    });
    setWorktreeCodeSelection(worktreeKey, selection);
    openRemoteControlFilePanel(
      worktreeKey,
      selection.title,
      remoteControlFilePanelInstance(selection),
    );
  };

  const renderChatCenter = (viewerMobile: boolean): ReactNode => (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {renderPendingTaskNotices()}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div
          className={codeSelection ? 'hidden' : 'flex min-h-0 min-w-0 flex-1'}
        >
          {composerFirstHydrating && !newTaskOpen ? (
            <div
              className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6"
              data-testid="remote-control-composer-first-hydrating"
            >
              <RemoteControlSectionHydrating />
            </div>
          ) : showNewTaskView ? (
            <div
              className="flex min-h-0 min-w-0 flex-1 flex-col"
              data-testid="remote-control-new-task-center"
            >
              <RemoteControlNewTaskView
                key={draftOwnerKey ?? sessionId}
                sessionId={sessionId}
                computerScopeKey={recoveryScopeKey}
                heading={newTaskHeading}
                suggestedPrompts={suggestedPrompts}
                resolveSuggestedPromptsForWorkspace={
                  resolveSuggestedPromptsForWorkspace
                }
                suggestedPromptsRevision={suggestedPromptsRevision}
                onSelectedWorkspaceLabelChange={setNewTaskWorkspaceLabel}
                onSelectedWorkspaceChange={onNewTaskWorkspaceChange}
                handoffSendPending={handoffSendPending}
                state={state}
                syncedPipelines={syncedPipelines}
                syncPause={syncPause}
                initialWorkspaceLocalId={
                  shownChatsDraft?.workspaceLocalId ??
                  sharedTaskWorkspaceId ??
                  createTaskWorkspaceId
                }
                workspaceLanding={landedWorkspace}
                workspaceRequest={workspaceRequest}
                visibleStatus={visibleStatus}
                isCommandsDisabled={workspaceScopedCommandsDisabled}
                submitError={
                  newTaskOpen && pendingCreatedWorktree?.submission
                    ? pendingCreatedWorktree.createError
                    : undefined
                }
                retryableSubmission={
                  newTaskOpen &&
                  pendingCreatedWorktree?.createError &&
                  isCloudLocalId(pendingCreatedWorktree.workspaceLocalId) &&
                  pendingCreatedWorktree.submission &&
                  sendsAsCloudFirstMessage(pendingCreatedWorktree.submission)
                    ? pendingCreatedWorktree.submission
                    : undefined
                }
                onSubmit={(submission) =>
                  handleSubmitNewTask(submission, Date.now())
                }
                onRequestWorktreeState={requestNewTaskWorktreeState}
                footnote={
                  composerFirstEligible && !composerFirstHydrating ? (
                    <ComposerLegalFootnote testId="remote-control-new-task-legal" />
                  ) : undefined
                }
                workspaceProvisioning={
                  composerFirstEligible && !composerFirstHydrating
                    ? workspaceProvisioning
                    : undefined
                }
                snapshotPending={composerFirstHydrating}
                projectsLoading={hydrating}
                continueSection={
                  !composerFirstEligible ? (
                    <div className="empty:hidden">
                      <ContinueSection
                        attention={continueAttention}
                        onOpenAttention={openContinueAttention}
                        lastViewed={continueLastViewed?.lastViewed ?? null}
                        onOpenLastViewed={openContinueLastViewed}
                      />
                    </div>
                  ) : undefined
                }
                composerNotice={newTaskComposerNotice}
                composerNoticeHandledSubmitError={
                  newTaskComposerNoticeHandledSubmitError
                }
                suggestionsReplacement={newTaskSuggestionsReplacement}
                composerReplacement={newTaskComposerReplacement}
                onRequestAddWorkspace={sidebarCreateWorkspaceOverride}
                onDraftPresenceChange={setComposerFirstDraftHeld}
                draftHolder={newTaskDraftHolder}
              />
            </div>
          ) : (
            <>
              <RemoteControlChatView
                failureRetrySupported={
                  remoteControlStatus === 'active' &&
                  targetWorkspaceLocalId !== undefined &&
                  capabilitiesForWorkspace(targetWorkspaceLocalId)
                    .chatFailureRetry === true
                }
                sessionId={sessionId}
                state={state}
                target={effectiveTarget}
                visibleStatus={visibleStatus}
                commandsDisabled={
                  targetFilesOnly ||
                  chatScopedCommandsDisabled(
                    targetWorkspaceLocalId,
                    activeChatId,
                  )
                }
                transcriptPending={
                  isChatTranscriptPending?.(activeChatId) === true
                }
                hydrating={panelHydrating}
                onSendCommand={onSendCommand}
                pendingStandaloneSend={openedCoworkSend ?? undefined}
                effectiveWorktreeChatId={effectiveWorktreeChatId}
                selectedWorktreeChat={effectiveSelectedWorktreeChat}
                onSelectedChatIdChange={handleSelectedWorktreeChatIdChange}
                onRegisterCreateChat={registerCreateChat}
                onOpenCode={openCodeInGrid}
                emptyState={chatEmptyState}
                composerNotice={
                  targetFilesOnly
                    ? () => (
                        <Notice composerRank="files-only-computer">
                          {FILES_ONLY_CHAT_MESSAGE}
                        </Notice>
                      )
                    : renderComposerNotice
                }
                onRetargetCreditRecovery={onRetargetCreditRecovery}
                renderLatestTurnAction={renderLatestTurnAction}
                transcriptEpochByChat={chatTranscriptEpochById}
                snapshotMessagesAuthoritativeByChat={
                  chatSnapshotMessagesAuthoritativeById
                }
                sharedChatIds={sharedChatIds}
                viewOnlySharedChatIds={viewOnlySharedChatIds}
                olderFormatChatIds={olderFormatChatIds}
                accessLostSharedChatContainers={accessLostSharedChatContainers}
              />
            </>
          )}
        </div>
        {codeSelection && (
          <PanelVisibilityContext.Provider value={centerOpen}>
            <RemoteControlCodeViewerPanel
              key={codeSelectionNonce}
              selection={codeSelection}
              onClose={(): void => setCodeSelection(null)}
              mobile={viewerMobile}
              rawViewLabel={remoteControlRawViewLabel(
                state.workspaces,
                effectiveTarget.kind === 'workspace' ||
                  effectiveTarget.kind === 'worktree'
                  ? effectiveTarget.workspaceLocalId
                  : undefined,
              )}
              savedCopyChats={
                effectiveTarget.kind === 'worktree'
                  ? deliverableTreeChatsOf(
                      state.chatSummaries,
                      effectiveTarget.worktreeLocalId,
                    )
                  : undefined
              }
            />
          </PanelVisibilityContext.Provider>
        )}
      </div>
    </div>
  );

  const renderDesktopCenter = (): ReactNode => {
    if (newTaskOpen || effectiveTarget.kind !== 'worktree') {
      return renderChatCenter(false);
    }
    const worktreeKey = remoteControlPanelWorktreeKey({
      sessionId,
      workspaceLocalId: effectiveTarget.workspaceLocalId,
      worktreeLocalId: effectiveTarget.worktreeLocalId,
    });
    const worktreeCodeSelection =
      worktreeCodeSelections.get(worktreeKey) ?? null;
    const grid = (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {renderPendingTaskNotices()}
        <RemoteControlPanelGrid
          context={{
            failureRetrySupported:
              remoteControlStatus === 'active' &&
              targetWorkspaceLocalId !== undefined &&
              capabilitiesForWorkspace(targetWorkspaceLocalId)
                .chatFailureRetry === true,
            sessionId,
            state,
            target: effectiveTarget,
            opening,
            visibleStatus,
            commandsDisabled: workspaceScopedCommandsDisabled(
              targetWorkspaceLocalId,
            ),
            isChatCommandDisabled,
            isChatTranscriptPending,
            hydrating: panelHydrating,
            onSendCommand,
            effectiveWorktreeChatId,
            selectedWorktreeChat: effectiveSelectedWorktreeChat,
            ...(requestedWorktreeChat !== null &&
            requestedWorktreeChat.worktreeLocalId ===
              effectiveTarget.worktreeLocalId
              ? { requestedWorktreeChatId: requestedWorktreeChat.chatId }
              : {}),
            onSelectedChatIdChange: handleSelectedWorktreeChatIdChange,
            // eslint-disable-next-line react-hooks/refs
            composerNotice: renderComposerNotice,
            scriptsReviewAction: scriptActions?.client && (
              <RemoteControlDetectedScriptsEntry
                compact
                client={scriptActions.client}
                workspaceLocalId={effectiveTarget.workspaceLocalId}
                worktreeLocalId={effectiveTarget.worktreeLocalId}
              />
            ),
            onRetargetCreditRecovery,
            // eslint-disable-next-line react-hooks/refs
            renderLatestTurnAction,
            codeSelection: worktreeCodeSelection,
            codeSelectionNonce,
            onOpenCode: openCodeInGrid,
            onFilesRenamed: followRenamedFiles,
            emptyState: chatEmptyState,
            transcriptEpochByChat: chatTranscriptEpochById,
            snapshotMessagesAuthoritativeByChat:
              chatSnapshotMessagesAuthoritativeById,
            sharedChatIds,
            viewOnlySharedChatIds,
            olderFormatChatIds,
            accessLostSharedChatContainers,
            providerQuotasEnabled:
              capabilitiesForTarget(effectiveTarget.worktreeLocalId)
                .providerQuotas === true,
            providerUsageHost,
            terminalEnabled: capabilitiesForTarget(
              effectiveTarget.worktreeLocalId,
            ).terminalPty,
            cloudTerminal: remoteControlClient?.cloudTerminal ?? undefined,
            chatAttachmentsEnabled:
              capabilitiesForTarget(effectiveTarget.worktreeLocalId)
                .chatAttachments === true,
            chatSetUnreadEnabled,
            worktreeChatReadReceipts: currentWorktreeReceipts,
            onChatUnreadMarked: handleChatUnreadMarked,
            activitySectionIds: capabilitiesForTarget(
              effectiveTarget.worktreeLocalId,
            ).activitySectionIds,
            taskSummary: capabilitiesForTarget(effectiveTarget.worktreeLocalId)
              .taskSummary,
            pipelineControlEnabled: isActivitySectionInteractive(
              'pipeline-runs',
              capabilitiesForTarget(effectiveTarget.worktreeLocalId),
            ),
            syncedPipelines,
            syncPause,
            subagentCapabilities: remoteControlSubagentViewerCapabilities(
              capabilitiesForTarget(effectiveTarget.worktreeLocalId),
            ),
            onCloseCode: (): void => {
              if (worktreeCodeSelection !== null) {
                closeRemoteControlFilePanel(
                  worktreeKey,
                  remoteControlFilePanelInstance(worktreeCodeSelection),
                  effectiveWorktreeChatId,
                );
              }
              setWorktreeCodeSelection(worktreeKey, null);
              setCodeSelection(null);
            },
          }}
          hostVisible={centerShown}
        />
      </div>
    );
    return worktreeTopBarSuppressed(
      effectiveTarget.workspaceLocalId,
      effectiveTarget.worktreeLocalId,
    )
      ? grid
      : renderWorktreeTopBar(
          effectiveTarget.workspaceLocalId,
          effectiveTarget.worktreeLocalId,
          grid,
        );
  };

  const responsiveShell = (regions: CodeShellRegions): ReactNode => {
    if (isMobile) {
      return (
        <div className={COMPOSER_HERO_APP_FRAME_CLASSNAME}>
          {mobileHeader}
          <RemoteControlShellCompactBanner
            brandDisplayName={brandDisplayName}
            visibleStatus={visibleStatus}
          />
          {regions.worktreeTopBar}
          {regions.center}

          <Sheet
            side="right"
            open={
              openDrawer === 'right' &&
              (showActivityRail ||
                showStandaloneWorkspacePanel ||
                showCloudWorkspaceFiles)
            }
            onClose={() => setOpenDrawer(null)}
            ariaLabel={`${rightPanelName} panel`}
            dataTestId="remote-control-mobile-right-drawer"
            widthClassName="w-[85vw] max-w-sm"
          >
            <div className="flex h-full min-h-0 flex-col">
              {renderRightPanel('drawer', handleDrawerOpenCode)}
            </div>
          </Sheet>
        </div>
      );
    }
    const desktopBody = (
      <div
        ref={layoutRef}
        className="relative flex min-h-0 flex-1 flex-col lg:flex-row"
        style={
          {
            '--activity-panel-width': '28%',
            '--standalone-workspace-panel-width': '25%',
          } as CSSProperties
        }
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {regions.worktreeTopBar}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
            {regions.center}

            {(showStandaloneWorkspacePanel || showCloudWorkspaceFiles) && (
              <div className={archivedOpen ? 'hidden' : 'contents'}>
                <ResizablePanelDivider
                  ariaLabel="Resize project panel"
                  containerRef={layoutRef}
                  side="right"
                  cssVariable={rightRailVariable}
                />
                {renderRightPanel('rail', openCodeViewer)}
              </div>
            )}
          </div>
        </div>
      </div>
    );
    return framelessGuestHeader ? (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {framelessGuestHeader}
        {desktopBody}
      </div>
    ) : (
      desktopBody
    );
  };

  const mobileHeader = isMobile ? (
    <RemoteControlMobileTopBar>
      {!sidebarFrameAvailable ? (
        <div className="flex h-11 w-11 shrink-0 items-center justify-center">
          <BrandLogo
            size={24}
            className="fg-accent"
            data-testid="remote-control-mobile-brand"
          />
        </div>
      ) : (
        <MobileTopBarButton
          onClick={sidebarDrawer.open}
          aria-label="Open navigation"
          data-testid="remote-control-mobile-menu-button"
        >
          <Menu size={20} aria-hidden="true" />
        </MobileTopBarButton>
      )}
      {!archivedOpen &&
      isPhone &&
      showNewTaskView &&
      !composerFirstEligible &&
      newTaskWorkspaceLabel ? (
        <span
          className="min-w-0 truncate text-s font-medium fg-primary"
          data-testid="remote-control-mobile-workspace-label"
        >
          {newTaskWorkspaceLabel}
        </span>
      ) : null}
      <div
        className="ml-auto flex items-center gap-2"
        data-testid="remote-control-mobile-topbar-actions"
      >
        {!archivedOpen && isPhone && createChatFromTopBar !== null && (
          <MobileTopBarButton
            onClick={createChatFromTopBar}
            aria-label="New chat"
            data-testid="remote-control-mobile-new-chat"
          >
            <PlusIcon size="xl" aria-hidden="true" />
          </MobileTopBarButton>
        )}
        {!archivedOpen && hasRightPanel && (
          <MobileTopBarButton
            onClick={(): void => {
              sidebarDrawer.close();
              setOpenDrawer('right');
            }}
            aria-label={`Open ${rightPanelName.toLowerCase()} panel`}
            data-testid="remote-control-mobile-panel-button"
          >
            <AppCatalogSidebarHiddenRightWideIcon
              size="xl"
              aria-hidden="true"
            />
          </MobileTopBarButton>
        )}
        {newTaskTrailingSlot}
      </div>
    </RemoteControlMobileTopBar>
  ) : null;

  const framelessGuestHeader =
    !isMobile && !sidebarFrameAvailable && newTaskTrailingSlot ? (
      <div
        className={`${COMPOSER_HERO_CHROME_ROW_CLASSNAME} justify-between gap-2`}
        data-testid="remote-control-frameless-guest-header"
      >
        <BrandLogo size={28} className="fg-accent" />
        {newTaskTrailingSlot}
      </div>
    ) : null;

  return (
    <AgentSentSenderOpenerProvider opener={agentSentSenderOpener}>
      <RemoteControlToastProvider store={toastStore}>
        <CodeShell
          selectedWorkspaceLocalId={
            effectiveTarget.kind === 'worktree'
              ? effectiveTarget.workspaceLocalId
              : undefined
          }
          selectedWorktreeLocalId={
            effectiveTarget.kind === 'worktree'
              ? effectiveTarget.worktreeLocalId
              : undefined
          }
          onSelectWorktree={(workspaceLocalId, worktreeLocalId): void =>
            handleSelect({
              kind: 'worktree',
              workspaceLocalId,
              worktreeLocalId,
            })
          }
          centerContent={wrapCenterWithAppAdvisor(
            isMobile ? renderChatCenter(true) : renderDesktopCenter(),
          )}
          worktreeTopBar={
            archivedOpen || centerCovered ? undefined : worktreeTopBarNode
          }
          leftPanelContent={null}
          topStatus={null}
          bottomStatus={
            isMobile ? null : (
              <RemoteControlShellBanner
                remoteControlLabel={remoteControlLabel}
                brandDisplayName={brandDisplayName}
                visibleStatus={visibleStatus}
              />
            )
          }
          renderResponsiveShell={responsiveShell}
          testIds={{ shell: { id: 'remote-control-shell' } }}
        />
        <SurfaceFindHost />
        {remoteControlClient ? (
          <LifecycleJournalQuarantineHost client={remoteControlClient} />
        ) : null}
        {remoteControlClient ? (
          <WorktreeDiscardHost
            client={remoteControlClient}
            computerScopeKey={recoveryScopeKey}
            notify={(offer) => notifyWorktreeRemovalFailure(offer.message)}
            onDiscarded={({ warnings }) => {
              for (const message of warnings)
                toastStore.add({ type: 'warning', message });
              void refreshOverview().catch(() => undefined);
            }}
          />
        ) : null}
        {projectRepositoryReview.dialog}
        {remoteControlClient ? (
          <ProjectDeletionDiscardHost
            client={remoteControlClient}
            onItemDiscarded={({ warnings }) => {
              for (const message of warnings)
                toastStore.add({ type: 'warning', message });
              void refreshOverview().catch(() => undefined);
            }}
          />
        ) : null}
        <ToastHost
          store={toastStore}
          {...(pinnedToasts === undefined ? {} : { pinned: pinnedToasts })}
          recovery={state.w5Recovery}
          recoveryScopeKey={recoveryScopeKey}
          backgroundService={state.backgroundService}
          recoverySnapshot={state}
          recoveryClient={
            recoveryScopeKey !== null ? remoteControlClient : undefined
          }
          recoveryCapability={
            remoteControlClient?.capabilities.workspaceRecovery === true
          }
        />
        <WebTerminalNotifications
          toasts={toastStore}
          onOpenTerminal={handleOpenTerminalNotice}
        />
      </RemoteControlToastProvider>
    </AgentSentSenderOpenerProvider>
  );
}

interface ResizablePanelDividerProps {
  ariaLabel: string;
  containerRef: RefObject<HTMLDivElement | null>;
  side: 'left' | 'right';
  cssVariable: string;
}

function ResizablePanelDivider({
  ariaLabel,
  containerRef,
  side,
  cssVariable,
}: ResizablePanelDividerProps): ReactNode {
  const { onPointerDown, isResizing } = usePanelResize({
    containerRef,
    side,
    cssVariable,
  });
  return (
    <div
      className="group hidden w-2 shrink-0 cursor-col-resize touch-none select-none items-stretch justify-center lg:flex"
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      tabIndex={-1}
      onPointerDown={onPointerDown}
      data-resizing={isResizing ? 'true' : undefined}
    >
      <ResizeRailIndicator active={isResizing} />
    </div>
  );
}

function RemoteControlShellBanner({
  remoteControlLabel,
  brandDisplayName,
  visibleStatus,
}: {
  remoteControlLabel: string;
  brandDisplayName: string;
  visibleStatus: RemoteControlConnectionStatus;
}): ReactNode {
  if (visibleStatus === 'active') {
    return null;
  }
  const message =
    visibleStatus === 'reconnecting'
      ? `${remoteControlLabel} is reconnecting. Recent data remains visible.`
      : `${remoteControlLabel} is disconnected. Reconnect from ${brandDisplayName} to continue.`;
  return (
    <ConnectionStatusStrip
      status={
        visibleStatus === 'reconnecting' ? 'reconnecting' : 'disconnected'
      }
      data-testid={`remote-control-shell-banner-${visibleStatus}`}
    >
      {message}
    </ConnectionStatusStrip>
  );
}

function RemoteControlShellCompactBanner({
  brandDisplayName,
  visibleStatus,
}: {
  brandDisplayName: string;
  visibleStatus: RemoteControlConnectionStatus;
}): ReactNode {
  if (visibleStatus === 'active') {
    return null;
  }
  const message =
    visibleStatus === 'reconnecting'
      ? 'Reconnecting, showing last fetched data'
      : `Disconnected — reconnect from ${brandDisplayName}`;
  return (
    <ConnectionStatusStrip
      status={
        visibleStatus === 'reconnecting' ? 'reconnecting' : 'disconnected'
      }
      leading="🕹️"
      data-testid={`remote-control-shell-compact-banner-${visibleStatus}`}
    >
      {message}
    </ConnectionStatusStrip>
  );
}
