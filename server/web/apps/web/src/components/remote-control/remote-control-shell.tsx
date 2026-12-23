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
import { AutoDeleteAttentionPanel } from '@canopy/ui-app/auto-delete-attention';

import {
  CanopyProxyAccountRecoveryProvider,
  DialogModal,
  CopyDetailsButton,
  Notice,
  NoticeButton,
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
  ReadOnlyBotSettingsDialog,
  type BotOpenOrigin,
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
import { WebBotSchedulesTab } from '@/components/bots/web-bot-schedules-tab';
import { WebBotEmptyState } from '@/components/bots/web-bot-empty-state';
import { LifecycleJournalQuarantineHost } from '@canopy/ui-app/lifecycle-journal';
import {
  ProjectDeletionDiscardHost,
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

// The header's PR actions load only once a cloud repository worktree shows
// them (REG-3025), so the chat route's first chunk does not carry them.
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

// App Advisor settings load only when opened, so the chat route's first chunk
// does not carry the settings form or its owner access control.
const RemoteControlAppAdvisorSettingsModal = dynamic(
  () =>
    import('./remote-control-app-advisor-settings-modal').then(
      (module) => module.RemoteControlAppAdvisorSettingsModal,
    ),
  { ssr: false },
);

const CHAT_CHROME_SCOPE = { path: CHAT_PAGE, descendants: true };

// Cloud creates bound their request and confirmation read to fit inside this
// (`WORKTREE_CREATE_REQUEST_TIMEOUT_MS` in use-cloud-workspaces.ts).
const NEW_TASK_CREATE_TIMEOUT_MS = 30_000;
/**
 * The archive overview's owner key when the client serves the overview itself
 * rather than through a Portal session (CAN-5986).
 */
const CLIENT_ARCHIVE_OWNER = 'client';

/** A Code New Task on a desktop without `chat_create_tab_settings`. */
const NEW_TASK_FILES_NEED_DESKTOP_UPDATE =
  'Update the desktop app and reconnect to send files in a new task. Text messages still work.';

/**
 * A draft a cloud repository worktree takes as its first message, held by the
 * server until its first chat exists (REG-3094): plain chat text. Files,
 * Try-it launches and pipelines keep the shell's delivery, which waits for
 * the row and a real chat.
 */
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
  /**
   * Conditions the page around the shell reports, as cards in the shell's
   * toast stack (see `ToastHost`).
   */
  pinnedToasts?: readonly PinnedToast[];
  /**
   * The page's notification stack, when the page shares it with surfaces it
   * renders outside the shell (the workspace settings dialog). Without one
   * the shell keeps its own.
   */
  toastStore?: ToastStore;
  remoteControlClient?: CanopyClient & {
    readonly cloudTerminal?: CloudTerminalControl | null;
    readonly loadRemoteOrchestratorSettings: WorkspacesCanopyClient['loadRemoteOrchestratorSettings'];
  };
  /** Storage namespace for per-shell browser state (collapse, pending create). */
  sessionId: string;
  /** Account/auth generation of the owning shell when sessionId is a fixed route namespace. */
  draftOwnerKey?: string;
  /** Session-only recovery acknowledgements for the account and computer. */
  recoveryScopeKey?: string | null;
  /**
   * The direct computer's authority id, or `null` with none. Rows, quotas and
   * Activity read from one computer are never shown for another (CAN-7433).
   */
  remoteAuthorityId?: string | null;
  /** The viewer's external id; the computer's account is named by it too. */
  viewerUserId?: string;
  /**
   * Bot triggers for this account (CAN-10466), resolved on the server: a
   * custom Bot's settings show its triggers read-only. Default off.
   */
  botTriggersEnabled?: boolean;
  /** The direct computer's Usage panel quota controls (CAN-7433). */
  providerUsageHost?: DirectProviderUsageControls;
  visibleStatus: RemoteControlConnectionStatus;
  /**
   * The Remote Control connection's own status and command gate, which the
   * merged `visibleStatus` hides while cloud agents keep the shell active.
   * Desktop-only actions follow these. Default to the merged values.
   */
  remoteControlStatus?: RemoteControlConnectionStatus;
  remoteControlCommandsDisabled?: boolean;
  commandsDisabled: boolean;
  state: RemoteControlSessionShellState;
  /** Reports the effective target after restore, fallback, and user selection. */
  onTargetChange?: (target: RemoteControlSidebarTarget) => void;
  /**
   * Questions and approvals in the user's cloud chats starting or ending
   * (CAN-5656); the shell alerts about the ones not on screen.
   */
  subscribeChatAttention?: SubscribeChatAttention;
  /**
   * Legs (`cloud`, `remote-control`) whose rows `state` fully represents,
   * published with the rail so the footer's other-context updates reconcile
   * only those (CAN-3522). Absent means none.
   */
  sidebarActivitySources?: readonly ContextActivitySource[];
  /**
   * The cloud rows alone (no Remote Control leg), handed to the app-shell rail
   * when this shell unmounts so the next route paints them instead of a
   * skeleton. See `useSidebarLiveSource`.
   */
  sidebarReleaseSeed?: RemoteControlSessionShellState | null;
  hydrating?: boolean;
  sessionCapabilities?: Record<string, boolean>;
  /** Script review for a script-actions capable desktop (CAN-2050). */
  scriptActions?: RemoteControlScriptActionsController | null;
  onSendCommand: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<{
    commandId: string;
    queuedWhileReconnecting: boolean;
    /** Present for small-RPC commands the server resolves synchronously. */
    result?: Record<string, unknown>;
    /** Present when a waited command reached a terminal FAILED/EXPIRED state. */
    error?: string;
    /**
     * Present when a waited chat/standalone-chat send completed inside the
     * server's wait window; absence means the command may still be running.
     */
    ok?: boolean;
    chatId?: string;
  }>;
  /**
   * Takes over the sidebar's "+" (add workspace). Supplied by a host whose
   * workspaces can live in more than one place, so the destination choice — and
   * the reachability of each destination — belongs to the host's own modal
   * rather than to the shell's single-destination create dialog (REG-2818).
   * Omitted ⇒ no "+" renders, since the shell no longer owns a create flow.
   */
  sidebarCreateWorkspaceOverride?: (
    sidebarAnchor?: HTMLButtonElement,
  ) => boolean;
  /**
   * Serves the rail's Remote Control row, which opens the host's pairing
   * flow. Supplied only while the host can offer pairing (not a browser
   * guest, an account with Remote Control access, no live paired desktop);
   * omitted ⇒ the shared surface drops the row, so neither a connected user
   * nor one who cannot pair sees a signpost to a code form.
   */
  sidebarConnectDevice?: () => void;
  cloudTrashEnabled?: boolean;
  /**
   * Retained evidence — the card is a destination, and an empty destination is
   * not one. Kept separate from {@link cloudTrashEnabled}, which stays the
   * capability gate: trash can be available while nothing is retained, and in
   * that case the global card must not render at all (REG-2963).
   *
   * NOT ground truth: hosts are expected to pass `true` when the retained
   * lookup FAILED as well as when it found items, because the card is the only
   * route to archived workspaces and hiding it on an outage strands them. Read
   * this as "there may be a destination", and do not add a consumer that needs
   * certainty — a count, an empty state, a telemetry field — without taking a
   * separate, honest signal for it.
   */
  cloudArchivedHasItems?: boolean;
  /** Retained cloud items share the live shell so chat state stays mounted. */
  archivedContent?: ReactNode;
  /**
   * Which retained list `archivedContent` shows (an external cloud workspace
   * id, or nothing for the global list). Re-scoping is a navigation like opening or
   * closing the view, so the shell resets its mobile drawer on it too.
   */
  archivedScope?: string | null;
  onCloseArchived?: () => void;
  sidebarArchivedSection?: SidebarSurfaceProps['renderArchivedSection'];
  /** Per project, whether hidden rows list inline or on its More page. */
  sidebarHiddenWorktreesPlacement?: SidebarSurfaceProps['hiddenWorktreesPlacement'];
  sidebarWorktreeRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  sidebarShowDebugInfo?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    chatId?: string,
  ) => void;
  /**
   * Lets a multi-backend host own settings for selected workspace ids while
   * leaving all other rows on the shared dialog path. `initialTab` is the
   * sidebar's routing seam: `Share template` asks for the `'share'` tab
   * rather than Details, and this prop is forwarded verbatim to
   * `SidebarSurface.onOpenWorkspaceSettingsOverride`, so its arity must match
   * that contract or the requested tab is silently dropped here.
   */
  sidebarWorkspaceSettingsOverride?: (
    workspaceLocalId: string,
    initialTab?: string,
  ) => boolean;
  /**
   * Add repository for a cloud repository worktree (Task 6): the host owns
   * the dialog, the combine and the landing afterwards. Rows it does not
   * offer it on keep the Portal's shared-project flow.
   */
  sidebarCloudAddRepository?: {
    readonly isAvailable: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ) => boolean;
    readonly open: (workspaceLocalId: string, worktreeLocalId: string) => void;
    /** The row holds a saved combine to resume or cancel. */
    readonly isResumable?: (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ) => boolean;
  };
  sidebarTransformWorktreeMenuItems?: SidebarSurfaceProps['transformWorktreeMenuItems'];
  sidebarRenderWorktreeStatus?: SidebarSurfaceProps['renderWorktreeStatus'];
  sidebarSharedWorkspaceIds?: SidebarSurfaceProps['sharedWorkspaceIds'];
  sidebarHiddenWorktreeIds?: SidebarSurfaceProps['hiddenWorktreeIds'];
  /**
   * Pinned to the bottom of the sidebar, outside the scroll region. The `/chat`
   * tab hangs its direct computer notice here so the explanation for a
   * withheld desktop's missing rows cannot scroll out of view (REG-2814).
   */
  sidebarFooterCallout?: ReactNode;
  /**
   * Rows after the projects list: `/chat` shows the cloud projects' offline
   * row here while the web core is offline (CAN-6093).
   */
  /** The cloud list could not be read: an empty list is unknown. */
  sidebarProjectsUnavailable?: boolean;
  sidebarAdditionalRows?: ReactNode;
  /**
   * What the sidebar lists when it differs from `state`: `/chat` drops the
   * cloud projects from it while the web core cannot vouch for them
   * (CAN-6093). Everything else still reads `state`.
   */
  sidebarState?: RemoteControlSessionShellState;
  /**
   * Pinned below {@link sidebarFooterCallout}, at the very bottom of the
   * sidebar. Chromeless `/chat` hangs its account menu here, because the site
   * bar that used to own the account control does not render on that route.
   */
  sidebarFooter?: ReactNode;
  /**
   * The Personal/organization switcher below the brand row and above New task
   * (CAN-4057). Passed only when available, so its absence leaves no wrapper.
   */
  sidebarContextRow?: ReactNode;
  /**
   * Chat-shaped chrome for a host with no site header of its own: a brand row
   * at the top of the sidebar with search disclosed behind an icon beside it,
   * a collapsible workspace section, and quiet workspace rows. Off ⇒ today's
   * rendering exactly.
   */
  sidebarOwnsChrome?: boolean;
  /**
   * Whether the app shell rendered the sidebar frame around this route. Browser
   * guests receive only an inert store context, so they need local brand/account
   * chrome instead of controls that target the absent rail and drawer.
   */
  sidebarFrameAvailable?: boolean;
  /**
   * One-shot handoff from another portal route (the plugins rail's New Task
   * / Advisor rows): applied once after mount so server and client render the
   * same first frame, then forgotten.
   */
  openIntent?: RemoteControlOpenIntent | null;
  /**
   * Rendered at the right end of the mobile top bar. Chromeless `/chat` puts
   * the guest `Sign in` CTA here because the sidebar account row that normally
   * owns it lives in a drawer on mobile — and with the composer-first surface
   * up, that drawer has no menu button to open it.
   *
   * Desktop ignores this while the sidebar frame is present, avoiding a
   * duplicate account action. A frameless browser guest instead keeps the CTA
   * in the same reserved chrome row as the pre-navigation guest document.
   */
  newTaskTrailingSlot?: ReactNode;
  /** Replaces the generic center-panel prompt when no chat target is selected. */
  chatEmptyState?: ReactNode;
  /**
   * Opt-in composer-first empty surface. When set and the session holds no
   * chat content at all, the shell puts the New Task composer in the center,
   * so a brand-new user lands on the one thing they came to do instead of an
   * empty workspace view and a set of install-the-desktop-app CTAs. The
   * signed-in rail stays visible beside it (brand row, New task, the
   * provisioned project, and the account footer), so Settings and the account
   * are reachable; selecting a rail row leaves this surface.
   *
   * Keyed on CHATS, not workspaces: a user must never be moved off the
   * composer just because their own auto-provisioned, still-empty workspace
   * landed. Off by default, so hosts keep today's center-view behavior.
   */
  composerFirstEmptyState?: boolean;
  /**
   * A send is crossing an auth navigation. Seeds the New Task outstanding-send
   * latch; a returning account keeps its hydration guard.
   */
  handoffSendPending?: boolean;
  /**
   * Rotating New Task composer heading, chosen once per page load on the
   * server by the host and passed straight through. See `newTaskHeadings.ts`.
   */
  newTaskHeading?: string;
  /**
   * Suggested-prompt rows for the phone New Task screen, chosen once per page
   * load on the SERVER by the host and passed straight through — same rule,
   * and the same reason, as {@link newTaskHeading}. See `suggestedPrompts.ts`.
   */
  suggestedPrompts?: readonly SuggestedPrompt[];
  resolveSuggestedPromptsForWorkspace?: (
    workspaceLocalId: string,
  ) => Promise<readonly SuggestedPrompt[] | null>;
  suggestedPromptsRevision?: number;
  /**
   * Open the New Task composer on mount instead of whatever target the last
   * visit persisted.
   *
   * Landing straight into an in-progress chat opens the page mid-thread, on
   * whatever the user happened to be doing last, with nothing saying what this
   * screen is for. Desktop lands on Home for the same reason. The rail is
   * untouched, so every existing chat is still one click away, and selecting
   * one closes this immediately (`handleSelect`).
   *
   * Opt-in rather than the default because it overrides the exact-target
   * restore, which is the Remote-Control-only surface's entire reload story:
   * a paired-desktop user with no cloud section expects the worktree they left
   * off in.
   */
  defaultToNewTask?: boolean;
  /**
   * Lets the URL follow the selection (REG-3030): each cloud chat is
   * `/chat/<chatId>` and New Task is `/chat`. The host supplies its pathname
   * and the chat a `/chat/<chatId>` load was resolved for, which opens instead
   * of New Task and wins over the persisted last selection. Omitted, the
   * selection lives in the page alone (Remote Control only, isolated shells).
   */
  chatRoute?: ChatRouteHost;
  /**
   * The target to restore on mount in place of the browser's persisted one:
   * hydration must restore the target the server painted with. `null`
   * restores the default target.
   */
  restoredTarget?: RemoteControlSidebarTarget | null;
  /**
   * A project the host asks the shell to land the user ON: one it has just
   * created (CAN-2964), or one "From my org" opens (REG-3091). The Add
   * project dialog lives in the host while target selection lives here, so
   * without this the new project appears in the sidebar while the composer
   * stays pointed at the previous one.
   *
   * Applied once per request, and only once the project is actually in
   * `state`: the create projects optimistically, but its unprojectable branch
   * refetches instead, so the id can arrive a beat before the row. Selecting
   * a target that does not exist yet would be bounced straight back to the
   * default by the availability guard.
   */
  workspaceLanding?: RemoteControlWorkspaceLanding | null;
  /**
   * Open a worktree the host just moved (Add repository), once per request
   * and only once `state` lists it under that project.
   */
  worktreeLanding?: RemoteControlWorktreeLanding | null;
  /**
   * Status of a host-run background workspace provision, surfaced by the
   * composer-first empty state as a send-gate while pending and an inline
   * retry on failure. With the rail hidden this is the user's only route back
   * to a working workspace, so a host that sets `composerFirstEmptyState`
   * should pass this too.
   */
  workspaceProvisioning?: RemoteControlWorkspaceProvisioning;
  /** Host-owned notice rendered immediately above the New Task composer. */
  newTaskComposerNotice?: ReactNode;
  /** New Task submit error already represented by the host-owned notice. */
  newTaskComposerNoticeHandledSubmitError?: string;
  /** Under the New task composer in place of the suggested prompts. */
  newTaskSuggestionsReplacement?: ReactNode;
  /** In place of the New task composer: the billing setup gate. */
  newTaskComposerReplacement?: ReactNode;
  /** Host-owned notice rendered immediately above a chat's composer. */
  chatComposerNotice?: (context: {
    readonly chatId: string;
    readonly selectTarget: (target: {
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }) => void;
  }) => ReactNode;
  onRetargetCreditRecovery?: (commandId: string, chatId: string) => void;
  /** Host-owned action rendered beside the active chat's latest turn. */
  chatTurnAction?: (context: {
    readonly chatId: string;
    readonly disabled: boolean;
    readonly selectTarget: (target: {
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }) => void;
  }) => ReactNode;
  /** Host-owned transcript identity epochs, keyed by chat id. */
  chatTranscriptEpochById?: Readonly<Record<string, number>>;
  /** Chats whose latest host transcript snapshot loaded successfully. */
  chatSnapshotMessagesAuthoritativeById?: Readonly<Record<string, boolean>>;
  /**
   * Per-workspace command gate, for a host fronting more than one backend.
   * The Chat tab's cloud workspaces are always command-eligible while the
   * paired desktop may be disconnected, which the single `commandsDisabled`
   * boolean cannot express — that one stays the tab-wide switch (composer,
   * chat commands), this one withholds one workspace's sidebar mutations.
   * Omitted (`/portal`, desktop) ⇒ nothing extra is gated.
   */
  isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  /**
   * Per-chat bootstrap gate. A web cloud chat can have its summary/chrome
   * before its transcript and stream-liveness metadata; keep that chat's
   * controls read-only until the transcript settles.
   */
  isChatCommandDisabled?: (chatId: string | undefined) => boolean | undefined;
  /** Per-chat transcript freshness, independent from broader command gates. */
  isChatTranscriptPending?: (chatId: string | undefined) => boolean;
  /** Chats received through a teammate grant; owner-only controls stay hidden. */
  sharedChatIds?: readonly string[];
  /** Shared recipient chats whose current actor lacks PROMPT. */
  viewOnlySharedChatIds?: readonly string[];
  /** Cloud chats in the v1 format, read-only on the web (CAN-7747). */
  olderFormatChatIds?: readonly string[];
  /** Shared recipient chats whose grant was revoked during this session. */
  accessLostSharedChatContainers?: Readonly<Record<string, string | null>>;
  /**
   * The selected computer's relay device (CAN-7441): the synced inventory
   * behind the worktree pipeline menu and the paused banner is read for this
   * computer. Absent or `null` reads the account's most recently synced one.
   */
  syncedInventoryRelayDeviceId?: string | null;
}

interface PendingNewTaskDelivery {
  workspaceLocalId: string;
  worktreeLocalId: string;
  submission: RemoteControlNewTaskDraft;
  /**
   * The chat id the submission's create claimed for the created row's first
   * chat. A capable desktop creates that chat before the send; staged cloud
   * attachments upload to it once it is on the created repository row (see
   * `newTaskAttachmentChatId`).
   */
  canonicalChatId?: string;
  hydrationCommandId?: string;
  deliveryCommandId?: string;
  dispatching?: boolean;
  error?: string;
  retryable?: boolean;
}

/**
 * The chat a New Task's staged cloud attachments upload to, or `null` while
 * there is none on the created row to take them (REG-3022).
 *
 * A Cowork row is its task chat, the one the submission claimed, so its own
 * id is the answer, as it always was; so it is for a delivery that carries no
 * claim. A repository row is a worktree, never a chat: its first chat is the
 * claimed one, and until that chat has been adopted onto the row nothing may
 * be uploaded for it. The delivery waits for the next state, as the cloud
 * client holds the send itself until the chat exists.
 */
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

/** How long a row menu's activity read serves reopening that menu. */
const MENU_ACTIVITY_READ_INTERVAL_MS = 10_000;

/**
 * Per-session cap on batched `worktree_chat_summaries` hydration requests
 * (CAN-1990). Failures re-arm the request so transient desktop/network
 * errors recover, but a persistently failing desktop is not hammered — after
 * this many attempts, search runs on whatever summaries have synced.
 */
const MAX_CHAT_SUMMARY_HYDRATION_ATTEMPTS = 3;

/**
 * A Chats "+" draft row's label: the title desktop gives a Work Entry that has
 * no chat content yet (`listWorkEntryChatSummaries`), so the placeholder reads
 * the same on both platforms (CAN-3108).
 */
const CHATS_DRAFT_TITLE = `New ${CHAT_UNIT_LABEL}`;

/**
 * Browser-generated chat id for a New Task submission — the cowork Work Entry
 * id on the desktop, the Core `externalId` claim on the cloud. It must satisfy
 * the desktop's `validateId` shape (`/^[a-z0-9][a-z0-9-]*$/`), so it stays
 * BARE: `crypto.randomUUID` output is lowercase hex + hyphens, and the
 * fallback covers runtimes without it.
 */
function generateClientChatId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `cc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Map a browser-side `RemoteControlScriptDescriptorEntity` (optional `scriptKey`) to
 * the protocol `RemoteControlScriptDescriptor` the shared bar/`ActivityPanelHostActions`
 * consume (required `scriptKey`). Returns `undefined` when the descriptor has no
 * `scriptKey`, so the shared bar only offers Launch when the run can be
 * identified — mirroring the existing `cancelScript`'s `if (!run.scriptKey)`
 * guard.
 */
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

/**
 * Map a browser-side `RemoteControlScriptRunEntity` (optional `scriptKey`) to the
 * protocol `RemoteControlScriptRunProjection` (required `scriptKey`). Returns
 * `undefined` for a run without a `scriptKey` so the shared bar only offers Stop
 * when the run can be cancelled.
 */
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

/**
 * All `launch` script entries for a worktree. Multi-repo worktrees project one
 * launch entry per repo, so launch/stop state must consider every entry
 * (desktop parity: `WorktreeLaunchButton` derives running/stopping with
 * `.some(...)` across all runs and stops every running launch run).
 */
function listLaunchEntries(
  state: Parameters<typeof listScriptsForTarget>[0],
  worktreeLocalId: string,
): ScriptListEntry[] {
  return listScriptsForTarget(state, worktreeLocalId).filter(
    ({ descriptor }) => descriptor.scriptName === 'launch',
  );
}

/**
 * Whether a workspace is repoless, i.e. the protocol's `'cowork'`
 * classification. Cloud Cowork workspaces classify as `cowork` while still
 * laying out as a tree, so they resolve to `{ kind: 'worktree' }` targets and
 * reach the code shell with no repository, branch, diff, or PR behind it
 * (CAN-2337). A cloud repository project classifies as `single-repo`: its
 * rows are worktrees with a real branch and base (REG-3022).
 *
 * CLASSIFICATION ONLY — never a placement predicate. Row placement keeps
 * reading `workspaceLayout`.
 */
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
  } catch {
    // Storage is best-effort in hardened or sandboxed browsers. The in-memory
    // guard remains active for the current page lifetime.
  }
}

/**
 * The web shows settings for a custom Bot that is not archiving, from its
 * page (CAN-10099). The default Bot's open from its own overlay instead.
 */
function canOpenWebBotSettings(bot: BotRecord): boolean {
  return bot.kind === 'custom' && bot.archive === undefined;
}

/**
 * Re-exported from the shared module so existing imports (and the focused
 * unit tests) keep their path; the implementation now also serves the
 * `/portal/plugins/*` shell's rail.
 */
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
      <RemoteControlShellContent {...props} />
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
    // An acknowledged reorder the pushed projection never showed.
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
  // Synced desktop inventory (CAN-2830): pipeline descriptors come from the
  // cloud store so the worktree pipeline menu is populated immediately and
  // without a paired desktop; live cached rows (and every run) still win.
  // It is read for the selected computer (CAN-7441), so the menu never
  // offers another computer's pipelines; with none selected it reads the
  // most recently synced one.
  const syncedInventory = useSyncedDesktopInventory({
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
  // The selected computer's paused state (CAN-7262), keyed on the name alone
  // so the value stays referentially stable across the 30-second polls while
  // the pause is unchanged. `undefined` means not paused.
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
  // One notification stack per page; the shell owns the navigation its
  // toasts' actions need. A page that shares its stack passes it in.
  const [ownToastStore] = useState(createToastStore);
  const toastStore = pageToastStore ?? ownToastStore;
  // Cmd/Ctrl+F opens the shared floating find bar on the focused chat or
  // file preview (CAN-3048); the bar itself mounts beside the toasts below.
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

  // The sidebar terminal popover's rows. An open cloud-task popover subscribes
  // to the terminal stores itself, so a command, outcome, or rename that leaves
  // the task's badge as it was never re-renders the shell.
  const [terminalPopoverRows] = useState(createTerminalPopoverRowsQuery);
  const pendingLaunchBaselinesRef = useRef(
    new Map<string, { baselineRunId: string | null; commandId?: string }>(),
  );
  // Per-worktree cancel (Stop) latch, modeled on the launch latch. Records the
  // cancelled runs' identities (`targetRunIds` — one per in-flight launch run,
  // since multi-repo worktrees project one launch entry per repo) so
  // replacement runs can release a stale latch, and the dispatched command ids
  // so the projection effect can clear it once local Canopy acknowledges every
  // cancel.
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
    // These optimistic latches belong to one portal session. Reset them with
    // the refs so a same-id worktree in the next session is immediately
    // launchable/stoppable.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingLaunchWorktreeIds(new Set());
    setPendingCancelWorktreeIds(new Set());
  }, [sessionId]);

  // On unmount, drop the cancel latch so a fresh mount never inherits a stale
  // "Stopping" state (the launch latch resets per session above; the cancel
  // latch mirrors that plus this explicit teardown).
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
      // The launch dispatch fires the first launch entry's script, so the ack
      // baseline tracks that entry's latest run.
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
    // The projected run is now authoritative, so its queued/running state
    // replaces the local submission latch without creating an enabled gap.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingLaunchWorktreeIds((current) => {
      const next = new Set(current);
      for (const worktreeLocalId of acknowledgedWorktreeIds) {
        next.delete(worktreeLocalId);
      }
      return next;
    });
  }, [state]);

  // Cancel (Stop) latch cleanup — mirrors the launch cleanup above. Clear the
  // "Stopping" latch when: no latched run remains in flight (every cancel
  // landed, the runs finished on their own, or replacement runs superseded the
  // cancelled ones); or every dispatched cancel command lands in
  // completedCommandIds. While ANY latched run is still in flight the latch
  // holds, so multi-repo worktrees stay in "Stopping" until every launch run is
  // terminal. The dispatch-rejection path in `handleCancelLaunch` handles the
  // immediate failure case; this effect handles the acknowledged/terminal paths.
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
  // The server persists `viewMode` per portal session (`set_view_mode`). It no
  // longer drives a browser mode switch, but the desktop still echoes it back,
  // so when the server pushes a *changed* value (e.g. an external session
  // restart) we re-sync the visible selection into that scope — preserving the
  // pre-CAN-1223 restore behavior.
  //
  // `lastSeenServerViewMode` mirrors ONLY the server prop — it must never be
  // advanced by a local selection. If `handleSelect` bumped it optimistically,
  // the stale (lagging) echo of our own `set_view_mode` would then look like an
  // external push and revert the user's just-made cross-scope pick.
  // File/diff opened from the activity rail into the Code-tab center viewer
  // (CAN-746). Null keeps the chat view visible. Cleared on target change so a
  // file from another worktree cannot linger.
  const [codeSelection, setCodeSelection] =
    useState<RemoteControlCodeViewerSelection | null>(null);
  // Grid layouts retain a file pane per worktree. Its request must survive
  // navigation too, independently of the mobile/overlay selection above (a
  // combine discards a moved worktree's). Kept only in this session's memory; persisted layouts still cannot restore
  // document requests after a page reload.
  const worktreeCodeSelections = useWorktreeCodeSelections();
  useEffect(() => {
    keepSessionCodeSelections(sessionId);
  }, [sessionId]);
  // Open-intent counter: keys the grid file pane's viewer so every explicit
  // open remounts it and re-reads (recovers a pane stuck on a failed read).
  const [codeSelectionNonce, setCodeSelectionNonce] = useState(0);
  const openCodeViewer = (
    selection: RemoteControlCodeViewerSelection,
  ): void => {
    setCodeSelection(selection);
    setCodeSelectionNonce((nonce) => nonce + 1);
  };
  // A rename moved these open files' sessions to their new paths (CAN-6507).
  // Point the overlay, each worktree's file pane and its tab there, without
  // revealing anything. A file the store left in place keeps its old path.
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
  // Full-screen App Advisor overlay (CAN-2567): a remote view of the paired
  // desktop's App Advisor. Target-independent, so it survives sidebar
  // selection changes; only its explicit close button dismisses it. The Bots
  // list (CAN-8318) covers the center the same way; opening or closing the
  // overlay closes the list too, so every route away from the overlay
  // (selection, New Task, archive) also leaves the list. A custom Bot's page
  // (BOTS-09) covers it the same way and closes on the same routes.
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
  // The Bot the Bots list scrolls to and highlights, and the section's
  // collapsed state for this tab (desktop keeps its own).
  const [botsListFocusId, setBotsListFocusId] = useState<string | null>(null);
  // A sidebar row's Archive (BOTS-56): the Bot whose confirmation the Bots
  // list opens, as desktop's does (CAN-10099).
  const [botsListArchiveId, setBotsListArchiveId] = useState<string | null>(
    null,
  );
  // The custom Bot whose page covers the center while `centerOverlay` is
  // 'bot'.
  const [shownBotId, setShownBotId] = useState<string | null>(null);
  // The custom Bot whose read-only settings are open (BOTS-26).
  const [botSettingsBotId, setBotSettingsBotId] = useState<string | null>(null);
  // Each opening of a Bot's page, and the project chip it opens with when
  // it came from a row pinned under that project (BOTS-09).
  const [shownBotOpening, setShownBotOpening] = useState<{
    readonly nonce: number;
    readonly contextProject?: BotContextProject;
  }>({ nonce: 0 });
  // The Bots section's collapse is the account's, in the sidebar sections
  // store, so it holds across routes and reloads as desktop's does.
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

  // The sidebar sections store keeps each project's collapse for the
  // account (restored across reloads, right for cloud-only workspaces and
  // before the first snapshot). Each choice also mirrors to the paired
  // desktop (`workspace.update`) so its sidebar index remembers it.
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
        .catch(() => {
          // A view preference: the local copy already holds the choice.
        });
    }
  };
  const [selectedAppAdvisorWorkEntryId, setSelectedAppAdvisorWorkEntryId] =
    useState<string | null>(null);
  // The App Advisor chat an agent-sent sender title asked to open.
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
  // The Advisor tab on screen, and the Advisor chats read here this session:
  // as with Chats rows, the desktop keeps reporting them unread (41c).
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
  // A chat opened from outside its worktree (Home Continue, chat search, the
  // Activity rail), so the worktree's restored panel layout does not replace
  // it on arrival (CAN-4958).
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
    // A restored tab is a fallback, so question landing may still move it.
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

  // Workspace-header "+" creates immediately; the primary New Task composer
  // records the submitted message alongside the create so it can send it as
  // soon as the new worktree appears in the refreshed overview snapshot.
  const [pendingCreatedWorktree, setPendingCreatedWorktree] =
    useState<PendingCreatedWorktree | null>(() => readPendingCreate(sessionId));
  const nextCreateRequestId = useRef(pendingCreatedWorktree?.requestId ?? 0);
  const createInFlight = useRef(pendingCreatedWorktree !== null);
  const pendingCreateCompletions = useRef<Map<number, PendingCreateCompletion>>(
    new Map(),
  );
  // New Task creates whose cloud row was opened while the create request was
  // still in flight, by request id (REG-3094).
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
  // A cowork New Task submission dispatched `portal.standalone_chat.send` and
  // is waiting for the created `standalone_chat` entity to stream in; once it
  // does, the shell selects the new chat (CAN-1989).
  const [pendingCreatedCoworkChat, setPendingCreatedCoworkChat] = useState<{
    chatId: string;
    workspaceLocalId: string;
    commandId: string;
  } | null>(null);
  // The Chats header "+" (CAN-3108) opens a LOCAL draft: the New Task composer
  // pointed at the Chats workspace plus a selected "New Chat" row, the way
  // desktop's "+" opens an empty task and shows its row at once. Nothing
  // reaches the desktop until the first send, which creates the Work Entry
  // and chat under `chatId` in one `portal.standalone_chat.send` (CAN-1989),
  // so the id also makes a retry after a failed send land on the same chat.
  const [chatsDraft, setChatsDraft] = useState<{
    chatId: string;
    workspaceLocalId: string;
    sidebarItemGroupId?: string;
    /** When "+" opened it: the draft entry's creation time. */
    createdAt: string;
  } | null>(null);
  // Chats read here this session, so a chat the desktop still reports unread
  // does not regain its dot once the reader moves on (CAN-3053).
  const [chatReadReceipts, setChatReadReceipts] = useState<{
    sessionId: string;
    receipts: RemoteControlChatReadReceipts;
  }>(() => ({ sessionId, receipts: NO_READ_RECEIPTS }));
  // The same receipts for worktree chats, keyed by Activity key and dropped
  // with the session they were read in (CAN-390).
  const [worktreeChatReadReceipts, setWorktreeChatReadReceipts] = useState<{
    readonly sessionId: string;
    readonly receipts: RemoteControlChatReadReceipts;
  }>(() => ({ sessionId, receipts: NO_READ_RECEIPTS }));
  // The chat on screen while the reader holds it unread from its tab menu,
  // so neither receipt above nor the acknowledgement re-reads it (CAN-4378).
  const [manuallyUnreadChats, setManuallyUnreadChats] = useState(() =>
    noManuallyUnreadChats(sessionId),
  );
  // The send behind the last cowork chat New Task opened. Opening waits only
  // for the chat to sync, so the chat view still reports a later rejection.
  const [openedCoworkSend, setOpenedCoworkSend] = useState<{
    chatId: string;
    commandId: string;
  } | null>(null);
  // Settles the awaited cowork submission: resolved when the created chat
  // entity streams in, rejected on a streamed terminal failure or (for an
  // unconfirmed send) the pending timeout.
  const pendingCoworkCompletion = useRef<{
    chatId: string;
    resolve: () => void;
    reject: (error: Error) => void;
    timeoutId?: ReturnType<typeof setTimeout>;
  } | null>(null);
  // A failed cowork send may have already persisted its chat on the desktop
  // (the turn dispatch rejects AFTER the tab is written). Retrying the draft
  // must reuse the allocated chat id so the desktop appends the retry to that
  // chat instead of creating a duplicate (CAN-1989 "exactly one chat").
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
  // Same hazard on the worktree path, one layer further out: a cloud New Task
  // create allocates a chat AND a billable Core session, and both the Retry
  // button and a composer resubmit re-enter `requestCreateWorktree`. Holding
  // the failed attempt's chat id here is what makes the next attempt an
  // idempotent claim on the same chat rather than a second paid session; a
  // create that settles clears it, so a genuinely new submission mints afresh.
  const retryCreateChatId = useRef<{
    workspaceLocalId: string;
    chatId: string;
    submission?: RemoteControlNewTaskDraft;
  } | null>(null);
  // Desktop parity: the primary sidebar action opens the Home/New Task
  // composer first. It must not create a headless worktree on click.
  //
  // Seeded from `defaultToNewTask` so an opted-in host LANDS here. Read once,
  // at mount, which is exactly the intent: this decides what a page load opens
  // on, and must never re-assert itself over a selection the user makes
  // afterwards.
  //
  // A `/chat/<chatId>` load names a chat instead, so it never lands here.
  const [sharedTaskWorkspaceId, setSharedTaskWorkspaceId] = useState<
    string | undefined
  >();
  const [newTaskOpen, setNewTaskOpen] = useState(
    defaultToNewTask && (chatRoute?.initialChatId ?? null) === null,
  );
  // Counts the selections the user makes, so the URL sync can tell them (a new
  // history entry) from automatic ones (a replaced entry). See
  // `useChatRouteSync`. State rather than a ref so the count lands in the same
  // commit as the selection it describes.
  const [chatRouteNavigationSeq, setChatRouteNavigationSeq] = useState(0);
  const markChatRouteNavigation = useCallback((): void => {
    setChatRouteNavigationSeq((seq) => seq + 1);
  }, []);
  // A one-shot handoff from another portal route (the plugins rail's New
  // Task / Advisor rows). The host reads it in a post-mount effect, so it
  // arrives as a prop change after this shell's first render; adjust state
  // during render on that change (React's sanctioned pattern) and remember
  // which intent was applied so repeats and re-renders do nothing.
  const [appliedOpenIntent, setAppliedOpenIntent] =
    useState<RemoteControlOpenIntent | null>(null);
  // A Bots row handed off from another route: the Bots list or a Bot's
  // page, opened once the computer's Bots are listed (below).
  const [pendingBotsIntent, setPendingBotsIntent] =
    useState<RemoteControlOpenIntent | null>(null);
  // The `workspaceLanding` request already landed on, so a repeat render
  // never re-asserts the landing over a newer user selection.
  const [landedWorkspace, setLandedWorkspace] =
    useState<RemoteControlWorkspaceLanding | null>(null);
  if (openIntent && appliedOpenIntent !== openIntent) {
    setAppliedOpenIntent(openIntent);
    if (openIntent === 'new-task') {
      setCodeSelection(null);
      setNewTaskOpen(true);
    } else if (openIntent === 'open-selection') {
      // Arrives as a prop change when the host consumes it post-mount, which
      // is after the seed above has already decided the first paint. Re-assert
      // rather than assume: `defaultToNewTask` is read at mount, and a host
      // that resolves the intent late must still land on the chosen row.
      setNewTaskOpen(false);
    } else if (openIntent === 'app-advisor') {
      setAppAdvisorOpen(true);
    } else {
      // The Bots list or a Bot's page: like a chosen row, never New Task.
      setNewTaskOpen(false);
      setPendingBotsIntent(openIntent);
    }
  }

  // Below `lg` (1024px) the shell collapses to a single full-width chat column
  // with the rails/nav moved into a left drawer (CAN-1204).
  //
  // WHAT THE SERVER RENDERS IS NOW TIER-DEPENDENT. `useIsMobile()` used to
  // return `false` during SSR and the first client paint unconditionally, so
  // the server always emitted the desktop layout. It now reads the tier, which
  // `LayoutTierProvider` seeds from the request User Agent — so on `/chat` a
  // phone request server-renders the MOBILE shell, which is the whole point of
  // the seed (it removes the hydration snap). Unseeded trees are unchanged: no
  // provider means the tier falls back to `desktop` and the server emits the
  // same desktop layout it always did.
  //
  // Do not "restore" the old always-desktop assumption here or in a consumer:
  // that reintroduces the snap this removed.
  const isMobile = useIsMobile();
  // The narrow-only band. `isMobile` above still covers a 1000px tablet, which
  // has room for the in-panel tab strip and for a bare top bar; the top-bar
  // context label and the relocated new-chat action are phone-only answers to
  // a phone-only defect and must not reach it.
  const isPhone = useIsPhone();
  /**
   * The active conversation's new-chat action, published upward by
   * `RemoteControlChatView` (see its `onRegisterCreateChat`).
   *
   * State rather than a ref because the top bar has to re-render when it
   * arrives or goes away. `null` means "no active conversation is mounted", so
   * the button is simply absent — which is correct on the New Task surfaces,
   * where a further new-chat control would be redundant chrome on the one
   * screen with the least room for it (D3).
   */
  const [createChatFromTopBar, setCreateChatFromTopBar] = useState<
    (() => void) | null
  >(null);
  /**
   * The New Task surface's selected workspace name, reported upward so the
   * phone top bar can carry it as the surface's context label (D3/D5).
   *
   * Lifted rather than derived here because the selection lives inside
   * `RemoteControlNewTaskView`: the shell only knows the workspace a task was
   * *opened* against, while the visitor can switch destinations inside the
   * composer, and a bar label that disagreed with the composer's own
   * destination would be worse than no label.
   */
  const [newTaskWorkspaceLabel, setNewTaskWorkspaceLabel] = useState<
    string | null
  >(null);
  const registerCreateChat = useCallback(
    (create: (() => void) | null): void => {
      // Wrapped in an updater-returning closure: `setState` treats a bare
      // function argument as a reducer, so storing a callback in state
      // requires this indirection or React would call it immediately.
      setCreateChatFromTopBar((): (() => void) | null => create);
    },
    [],
  );
  const sidebarDrawer = useSidebarDrawer();
  const ledgerFeedEnabled = useLedgerFeedNavEnabled();
  const workflowsPageEnabled = useWorkflowsPageNavEnabled();
  const artifactsNavEnabled = useArtifactsNavEnabled();
  const sidebarDrawerOpen = useSidebarDrawerOpen();
  // The left navigation drawer belongs to `SidebarFrame`; this route owns only
  // its contextual right-side panel drawer.
  const [openDrawer, setOpenDrawer] = useState<'right' | null>(null);
  useEffect(() => {
    if (!sidebarDrawerOpen) return;
    // The app frame owns the left drawer while this route owns the contextual
    // right drawer. Their stores are separate, so synchronize the one mutual-
    // exclusion rule at the route seam.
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
  // Who serves the paired computer's archive overview: the Portal session
  // that announced it, or a client that reads it over its own transport, such
  // as a directly controlled computer (CAN-5986). An open overview belongs to
  // the owner it was opened under and closes when the owner changes between a
  // Portal session and a client. A client is one owner for every computer: a
  // project's local ID belongs to one computer, and the overview re-reads
  // through the current client when it changes.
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
  // A selection the user makes becomes its own history entry, unless it also
  // closes the archived view: that close already pushed one, which the
  // selection then replaces rather than stacking a second Back step.
  const markUserChatRouteNavigation = (): void => {
    if (!archivedOpen) markChatRouteNavigation();
  };
  // Capability plus evidence: an account with trash available but nothing
  // retained would otherwise get a pinned card leading to "0 items" (REG-2963).
  // No exception while the archived view is open — emptying the trash from
  // inside it removes the card too.
  const showCloudArchived = cloudTrashEnabled && cloudArchivedHasItems;
  // Keyed on the scope, not just open/closed: a workspace's "Archived" row or
  // the global entry in the drawer re-scopes the view without leaving it, and
  // the sheet would otherwise stay open over the destination.
  const archivedScopeKey = archivedOpen
    ? `archived:${pairedArchiveWorkspace?.localId ?? archivedScope ?? ''}`
    : null;
  const [lastArchivedScopeKey, setLastArchivedScopeKey] =
    useState(archivedScopeKey);
  if (archivedScopeKey !== lastArchivedScopeKey) {
    setLastArchivedScopeKey(archivedScopeKey);
    setOpenDrawer(null);
    sidebarDrawer.close();
    // The retained-items shell takes the center from Advisor, so the Advisor
    // row reads as inactive; its latch must agree or the next click toggles
    // it off and Back to chat lands on Advisor instead of the chat.
    if (archivedOpen) setAppAdvisorOpen(false);
  }

  // The selected target is now the single source of truth for the active chat
  // scope — there is no separate mode toggle (CAN-1223). Downstream code reads
  // `effectiveTarget`; keeping the alias avoids churn in the render body.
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
  // Per-workspace gate for every surface that addresses ONE workspace. The
  // tab-wide `commandsDisabled` is forced false when the cloud section is
  // present (cloud is always command-eligible), which otherwise let the
  // composer, activity rail, worktree top bar and New Task submit against a
  // disconnected remote workspace and fail in the transport instead of
  // disabling the control. Callers that pass no predicate (Remote Control on
  // its own) keep the old behaviour exactly.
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
  // Script review targets a worktree: the open one in that project, else the
  // project's only worktree. Never one picked by collection order.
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
    scriptReviewWorktreeFor,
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
      // A tab the user picked is a history entry; a restored panel, a
      // rollback, or a closed tab's neighbor only replaces the URL.
      if (change?.automatic !== true) markChatRouteNavigation();
      const next = {
        worktreeLocalId: effectiveTarget.worktreeLocalId,
        chatId,
      };
      // An automatic change is the shell's, not the user's choice, so it
      // leaves question landing free to apply.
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
  // Opening a worktree implicitly lands on a chat waiting on a question
  // (CAN-4957); explicit chat choices and later questions never move it.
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

  // The overview snapshot intentionally stays lightweight. Newer desktops can
  // hydrate scripts and pipelines for every worktree in one untargeted request;
  // otherwise only rows showing a pipeline badge are read ahead, so the badge's
  // popover lists their runs. The batched request is deliberately
  // once-per-session: a worktree created mid-session is not re-batched. Any
  // row's scripts and pipelines arrive on selection via the `worktree` scope
  // snapshot, which carries the same entities, and its scripts when its menu
  // opens (`onWorktreeMenuOpened`), for the menu's Launch item. Reading every listed
  // worktree up front cost a directly controlled computer minutes of main
  // thread on connect (2026-12-07).
  // When each row's menu last asked for its activity (see
  // `onWorktreeMenuOpened`), so reopening a menu soon after reads nothing.
  const menuActivityReadAtRef = useRef(new Map<string, number>());
  // Rows are no longer all read ahead on connect, so a row's activity is
  // read when its menu opens, as desktop refreshes it there too. A direct
  // session answers any activity scope with the row's whole activity
  // (scripts, pipelines, hooks, plans), so this one request backs both the
  // Launch and Dispatch workflow items. Reopening within
  // MENU_ACTIVITY_READ_INTERVAL_MS reads nothing more.
  const readMenuRowActivity = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): void => {
      if (commandsDisabled) return;
      // Keyed by session, so a new session reads at once.
      const key = `${sessionId}\0${workspaceLocalId}\0${worktreeLocalId}`;
      const reads = menuActivityReadAtRef.current;
      const now = Date.now();
      const readAt = reads.get(key);
      if (readAt !== undefined && now - readAt < MENU_ACTIVITY_READ_INTERVAL_MS)
        return;
      reads.set(key, now);
      // A failed read (an `error` result or a rejection) does not hold the
      // row back: reopening the menu reads again.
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
  // Batched chat-title hydration for the sidebar chat search (CAN-1990).
  // `commandId` lets the search UI show a syncing hint until the desktop
  // completes the request; `requested` mirrors the dedupe key reactively.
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
    // Completion callbacks below must only mutate the session that issued the
    // request: a late resolution surviving a session change would otherwise
    // clobber the new session's dedupe keys or record a stale commandId.
    const hydrationSession = actionHydrationRef.current;

    // `portal.state.request` is a waited command: a desktop-side failure
    // usually RESOLVES with an `error` field rather than rejecting, so both
    // shapes must clear the dedupe key or a transient failure would block
    // hydration for the rest of the session.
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

    // Chat-title hydration (CAN-1990) is independent of the actions batch: a
    // desktop can support either capability alone. Unlike `sendHydration`,
    // failures re-arm this request reactively (`requested` is an effect
    // dependency) with a hard per-session attempt bound so a down desktop is
    // retried a few times, never hammered. The stale-session guard matters
    // doubly here: a late completion from a previous session would otherwise
    // record a commandId the new session's command stream can never
    // complete, pinning the syncing hint forever.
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

  // A `worktree_chat_summaries` command can be accepted (resolving with a
  // commandId) and still fail desktop-side later, surfacing only through
  // `failedCommandErrors`. Without this reconcile the dedupe key would stay
  // set and the once-per-session request could never be retried. Clearing the
  // key and resetting `requested` re-arms the hydration effect above, which
  // enforces the per-session attempt bound.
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

  // Keep the persisted `viewMode` consistent with the selected target. The
  // command is otherwise a no-op for the browser (scope derives from the
  // target), but the desktop persists and echoes it, so sending it on scope
  // changes preserves reload-restore and avoids desktop-side surprises.
  //
  // `applySelection` is the selection itself; `handleSelect` is the user's
  // gesture, which also closes the archived view and makes the URL change a
  // history entry. A URL-driven selection (Back, Forward, a `/chat/<chatId>`
  // load) calls `applySelection` alone: the URL already says where it is.
  const applySelection = (next: RemoteControlSidebarTarget): void => {
    setCodeSelection(null);
    setNewTaskOpen(false);
    setRequestedWorktreeChat(null);
    // Any selection ends a Chats "+" draft — including the created chat's own
    // landing below, which is where the draft row hands over to the real one.
    setChatsDraft(null);
    setAppAdvisorOpen(false);
    // A user selection is authoritative: stop the CAN-1225 restore effect from
    // ever overriding it, and persist the exact target so the next reload
    // restores this selection rather than the default worktree.
    // A manual selection cancels a plain header-"+" auto-select. A submitted
    // New Task message must still be delivered when its worktree arrives, but
    // it must not steal the user's newer selection.
    setPendingCreatedWorktree((pending) =>
      pending ? { ...pending, autoSelect: false } : null,
    );
    // Persist the scope but do NOT touch `lastSeenServerViewMode` — that mirror
    // tracks the server prop only, so the render-phase reconciliation above
    // never mistakes our own optimistic selection for an external push.
    targetSelection.select(next);
  };
  const handleSelect = (next: RemoteControlSidebarTarget): void => {
    markUserChatRouteNavigation();
    onCloseArchived?.();
    applySelection(next);
  };
  const handleSelectRef = useRef(handleSelect);
  useEffect(() => {
    handleSelectRef.current = handleSelect;
  });

  // Opens the chat that sent an agent-sent message with the selection the
  // rail's chat search makes. Stable across streaming renders: it changes
  // only with the projects it can open.
  const workspaceIdsKey = state.workspaces
    .map((workspace) => workspace.localId)
    .join('\n');
  const agentSentSenderOpener = useMemo<AgentSentSenderOpener>(() => {
    const workspaceIds = new Set(workspaceIdsKey.split('\n'));
    return {
      // A pipeline sender has no chat to open.
      canOpen: (sender) =>
        sender.kind === 'project'
          ? workspaceIds.has(sender.projectId)
          : // Default Bot only: the Portal opener serves the Orchestrator window.
            sender.kind === 'bot' && sender.botId === APP_ADVISOR_BOT_ID,
      open: (sender) => {
        // A pipeline sender has no chat; a cloud chat is not a Portal chat.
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

  // Land on a project the host just created (CAN-2964). Deliberately NOT
  // `handleSelect`, which closes New Task: a project created seconds ago has
  // no chat to open into, so the composer pointed at it IS the destination
  // (the same call the sidebar's own create makes, and what desktop's
  // `activateCreatedCoworkWorkspace` + `navigate('chat')` already does).
  //
  // An effect rather than the render-phase adjustment `openIntent` uses,
  // because selecting persists the target and can dispatch `set_view_mode` —
  // side effects that do not belong in render. One extra paint is the right
  // trade for a post-create transition.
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
    // One-shot transition, not a synchronization loop: the applied-id guard
    // above closes immediately, so the cascading render the rule warns about
    // happens exactly once per landing request.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLandedWorkspace(workspaceLanding);
    // Creation can start from the Archived and deleted view; the landing must
    // not stay hidden behind it.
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
    // `targetSelection` is a fresh object every render; the applied-id guard
    // above is what keeps this from re-running, not the dependency list.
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

  // Opening a file/diff from the mobile right drawer (activity rail Files tab or
  // Changed Files) reveals the full-screen code viewer, so close the drawer.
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

  // Resolves with the id the desktop reported for the created worktree, when
  // its command result carried one.
  const requestCreateWorktree = async (
    workspaceLocalId: string,
    options: {
      baseWorktreeId?: string;
      forkOpenTabs?: boolean;
      submission?: RemoteControlNewTaskDraft;
      autoSelect?: boolean;
      sidebarItemGroupId?: string;
      /** The sidebar's claimed worktree id; the desktop's id is authoritative. */
      worktreeId?: string;
      /** Original persisted claim when retrying a saved draft. */
      retryChatId?: string;
      /**
       * Called once the desktop's command response names the created id,
       * before Git is ready, so the sidebar can follow it at once.
       */
      onCreatedId?: (worktreeId: string) => void;
    } = {},
  ): Promise<string | undefined> => {
    if (commandsDisabled) {
      throw new Error(`${REMOTE_CONTROL_LABEL} is disconnected.`);
    }
    if (createInFlight.current) {
      // Typed, because the New Task composer has to tell this apart from a real
      // failure: the create already running owns the outcome, so this is "still
      // working", not a dead end. See `new-task-create-errors.ts`.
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
    // Retained across the whole attempt, including its failure exits: every
    // path out of here that leaves the submission retryable must leave this
    // claim behind for the retry to reuse.
    const retryClaim = retryCreateChatId.current;
    // A failed/empty overview may already have removed the pending UI marker
    // before a late success arrives. Recheck the authoritative chat and row
    // here too, so a spent claim cannot become the next unrelated create.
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
    // This remains a single pending slot, matching the pre-existing header-add
    // behavior. The primary composer disables itself after submit, preventing a
    // second New Task submission from overwriting its message.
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
    // Attach the timeout rejection immediately and race it against the command
    // POST as well as the later overview reconciliation. A hung POST therefore
    // returns control to the composer through the ambiguous-create path.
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
      // The desktop pushes the pending row and subsequent setup status. Do not
      // serialize an overview command behind Phase B Git work.
      await completionPromise;
      return createdWorktreeId;
    } catch (error) {
      if (!receivedCreateResponse) {
        // The create may already be queued. Serialize an overview behind it
        // before deciding whether a retry is safe.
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
        // The desktop accepted the create command, so a retry could create a
        // duplicate. Keep the in-flight guard until a terminal event or the
        // created worktree arrives, while returning control to the composer.
        throw error;
      }
      const completion = pendingCreateCompletions.current.get(requestId);
      if (completion) clearTimeout(completion.timeoutId);
      pendingCreateCompletions.current.delete(requestId);
      createInFlight.current = false;
      const message =
        error instanceof Error ? error.message : "Couldn't create the task.";
      // A row opened while its create was in flight (REG-3094) is gone: its
      // draft goes back to New Task, which opens with the refusal.
      const openedWhileCreating = openedHeldCreates.current.delete(requestId);
      if (openedWhileCreating) setNewTaskOpen(true);
      // A navigated-away composer cannot receive the rejected promise. Keep
      // its shell-owned draft retryable; an open composer retains its own draft.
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
    // The desktop's reported id outranks the sidebar's snapshot diff (and its
    // claim, which the desktop may have replaced with its own name). It is
    // reported as soon as the command response names it, not after Git is
    // ready, so a replaced claim never leaves the pending row beside the real
    // one. A failure after that still reaches the user, as a notice.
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

  // A cowork destination needs no worktree: the desktop's
  // `portal.standalone_chat.send` creates the Work Entry + chat for a fresh
  // chat id in one waited command (CAN-1989). The created `standalone_chat`
  // entity then streams in and the selection effect below opens it.
  // A cloud task's files go over the web core when it is connected (CAN-6108).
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

  // The same client the New Task composer reads its attachment gate from.
  const canopyClient = useCanopyClient();
  useRemoteControlModPanePanelSync(sessionId);
  const capabilitiesForWorkspace = useCallback(
    (workspaceLocalId: string) =>
      canopyClient.capabilitiesFor?.(workspaceLocalId) ??
      canopyClient.capabilities,
    [canopyClient],
  );
  const requestCreateCoworkChat = async (
    submission: RemoteControlNewTaskDraft,
  ): Promise<void> => {
    if (commandsDisabled) {
      throw new Error(`${REMOTE_CONTROL_LABEL} is disconnected.`);
    }
    // A Chats "+" draft already owns its chat id: the row the user sees is
    // that chat, and a retry after a failed send must land on it too.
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
      // Older desktops have no create handshake: their first send creates the
      // chat, and they cannot bind files to it. Text-only sends still work.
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
          // The handshake creates the Work Entry, so it must carry the group
          // the send would otherwise have applied on first send.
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
    // Untouched thinking/fast chips omit their fields entirely so the desktop
    // chat default applies — the same touched-only contract the standalone
    // composer's `buildStandaloneChatSendRequest` follows.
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
        ...(delivery
          ? {
              userMessageId: delivery.userMessageId,
              cloudAttachments: delivery.attachments,
            }
          : {}),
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
    // The waited send echoes `ok` when the desktop completed it inside the
    // server's wait window. Without that confirmation the command may still
    // reach a terminal failure later, so the submission is settled by the
    // effects below: entity arrival resolves and a streamed terminal failure
    // rejects. Completion is timeout-bounded in BOTH cases — even a confirmed
    // send still depends on the created entity syncing into portal state, so
    // a missed delta plus a failed fallback refresh must surface an
    // actionable error instead of leaving the composer disabled forever.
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
      workspaceLocalId: submission.workspaceLocalId,
      commandId: response.commandId,
    });
    // Belt-and-braces: the desktop emits a `standalone_chat` delta on send,
    // but a targeted refresh guarantees the entity lands even if that event
    // is missed, so the selection effect can always complete.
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
  ): Promise<void> => {
    const workspace = state.workspaces.find(
      (candidate) => candidate.localId === submission.workspaceLocalId,
    );
    if (!workspace) {
      throw new Error(
        'The selected project is no longer available. Choose another project and try again.',
      );
    }
    // The composer's destination was switched away from the Chats draft: the
    // send creates something else, so the "New Chat" row must not stand in
    // for it.
    if (
      chatsDraft &&
      chatsDraft.workspaceLocalId !== submission.workspaceLocalId
    ) {
      setChatsDraft(null);
    }
    // Dispatch follows LAYOUT: a flat workspace has no worktrees, so New Task
    // creates a standalone chat. A cloud workspace classifies as `cowork` but
    // is tree-shaped, and its client maps worktree creation onto "create cloud
    // chat" — so it must keep taking the branch below (REG-2819).
    if (workspaceLayout(workspace) === 'flat') {
      await requestCreateCoworkChat(submission);
      return;
    }
    // Refuse before the task exists: the chatless first send an older desktop
    // needs cannot carry files (see `dispatchNewTaskSubmission`).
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
    }).catch(() => {
      // The shell-level saved-draft banner is updated by requestCreateWorktree.
    });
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
      // A desktop that applies New Task settings on create_tab gets the
      // claimed chat created first and a send to it. An older desktop seeds its
      // default model on create_tab and drops Auto on that send, so it gets
      // the chatless first send instead, which creates the chat from the
      // model, Auto mode and plugins the send carries. A non-default harness
      // instead requires create then set_model, which older hosts may refuse.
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
      // Files bind to an existing chat, which the chatless send does not have.
      if (remote && !createRemoteChat && hasNewTaskFiles(submission))
        throw new Error(NEW_TASK_FILES_NEED_DESKTOP_UPDATE);
      // A cloud row's attachments go to the created row's first chat
      // (REG-3022), resolved by the delivery effect; a Cowork row is that chat.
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
            // The chat is born with the composer's choices, as on the desktop
            // New Task, because the canonical send runs on the tab's settings.
            // A non-default harness is applied by set_model after creation;
            // create must not admit the Agent on the row's default harness.
            // Auto mode rides on the send below.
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
      // After dispatch starts, an error cannot prove Core rejected the turn.
      // Preserve its attachment refs so an accepted turn never points at
      // blobs that this browser deleted after losing the response.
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
      // Only a draft with `@` file references needs the worktree-scope
      // hydration (it supplies the created worktree's file roots for mention
      // rewriting). A plain-text draft dispatches immediately: the worktree
      // snapshot is the heaviest state request and portal commands execute
      // serially on the desktop, so gating every delivery on it kept the
      // just-created task chat visibly empty for many seconds.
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
        // Retain the in-flight guard: retry is unsafe until reload resynchronizes.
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

  // Once the refreshed overview contains the created worktree, open it and, for
  // a New Task submission, send the draft into its first chat. The click that
  // opened the composer itself never reaches this path.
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
      // The create wait may have timed out before deferred Git reached its
      // terminal failure. The event itself is authoritative, so make this
      // branch self-sufficient even when rejecting the completion is a no-op.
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
        // A timed-out command can still report a terminal failure later. Only
        // that terminal signal makes a fresh create safe again. The composer
        // already received pending, so the shell must retain the final error
        // for both an open composer and a navigated-away submission.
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
    // A cloud repository row holding this create's first message opens at
    // once, while its create is still in flight (REG-3094): the server
    // delivers the message, so nothing waits for Git here.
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
      // The open row shows the setup; the create's own answer settles it.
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
      // The server holds the create and its first message: it is answered,
      // whatever its setup shows (a failure keeps the message for Retry).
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
    // The authoritative row spends the claim even after the UI's wait timed
    // out and removed its completion callback. Otherwise the next create can
    // replay this worktree while the sidebar waits for a new row forever.
    retryCreateChatId.current = null;
    completion?.resolve();
    createInFlight.current = false;
    // One-shot: clearing the pending marker before selecting stops this effect
    // from re-running once the selection lands (guarded by the early return
    // above). Mirrors the CAN-1225 restore effect's single-fire pattern.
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
    // `handleSelect` is a render-scoped closure; the pending-state guard already
    // prevents stale re-runs, so it is intentionally excluded from the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrateNewTaskDelivery, pendingCreatedWorktree, state]);

  // A streamed terminal failure on the cowork send must reject the awaited
  // submission — the waited response alone cannot be trusted as success
  // (failed/expired sends can return without `error`). Rejection re-enables
  // the composer with the desktop's message and keeps the draft (CAN-1989).
  useEffect(() => {
    if (!pendingCreatedCoworkChat) return;
    const streamedError =
      state.failedCommandErrors[pendingCreatedCoworkChat.commandId];
    if (!streamedError) return;
    const completion = pendingCoworkCompletion.current;
    pendingCoworkCompletion.current = null;
    if (completion?.timeoutId !== undefined) clearTimeout(completion.timeoutId);
    // The desktop may have persisted the chat before the turn dispatch
    // rejected; a resubmission of this draft must reuse the same chat id.
    retryCoworkChatId.current = {
      workspaceLocalId: pendingCreatedCoworkChat.workspaceLocalId,
      chatId: pendingCreatedCoworkChat.chatId,
    };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingCreatedCoworkChat(null);
    completion?.reject(new Error(streamedError));
  }, [pendingCreatedCoworkChat, state.failedCommandErrors]);

  // Once the created cowork chat streams into state, open it. Selecting only
  // after the entity exists matters: the target-selection hook replaces any
  // selection that does not resolve in `state` (CAN-1989).
  useEffect(() => {
    if (!pendingCreatedCoworkChat) return;
    // The failure effect above owns a send that failed in this same update:
    // it keeps the draft on New Task and the chat id for the retry.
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
    });
    // One-shot: clear the marker before selecting, mirroring the created-
    // worktree effect's single-fire pattern.
    setPendingCreatedCoworkChat(null);
    handleSelect({
      kind: 'standalone-chat',
      standaloneChatId: created.localId,
    });
    // `handleSelect` is a render-scoped closure; the pending-state guard already
    // prevents stale re-runs, so it is intentionally excluded from the deps.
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
    // Mirrors `hydrateNewTaskDelivery`: only a file-reference draft waits for
    // the worktree-scope hydration (its file roots drive mention rewriting).
    // Plain-text drafts fall straight through to dispatch.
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
    // Staged cloud attachments need the chat that takes them. A repository
    // row's first chat may still be on its way after the row is ready
    // (REG-3022): wait for the state that carries it, uploading nothing.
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
    // Latch the in-flight dispatch before sending so streamed command/state
    // events cannot submit the draft twice. Keep the draft until the transport
    // confirms it was queued; a rejected/error response becomes retryable.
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
  // Read at activation, so a toast raised several renders ago navigates against
  // current shell state.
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
    // CAN-5336: the paired desktop's refusal comes back typed when it can be
    // discarded. Cloud rows report their own failures.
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
        // Serial processing means this overview snapshot is built after the
        // archive completes, so the removed worktree drops from the list.
        onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'overview', refresh: true },
        }),
      )
      .catch(() => {
        // Optimistic: a submit/relay failure leaves the list unchanged.
      });
  };
  // A discard offer's Retry sends the latest render's removal.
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

  // Bulk removal (CAN-3975): one awaited archive per confirmed worktree, on
  // the same command the single row sends.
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

  // Standalone chat Archive (CAN-5461): the containing Work Entry, confirmed
  // by the command result and then by an overview without its chats.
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
    // A desktop command: a Remote Control disconnect ends its wait even while
    // cloud agents keep the shell active. The link's reconnect debounce is
    // deliberate: a blip shorter than it keeps the wait, and the status read
    // still settles the archive from the server's command row.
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
  // The rail can replace its row while the connection changes. Keep the
  // outcome with the session that owns the archive, so the new row can read it.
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
          // A refused write may still have landed: read the order back.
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
      // The desktop pushes its projection; the move stays until it shows.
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
          // A refused write may still have landed: read the order back.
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
      // The desktop pushes its projection; the move stays until it shows.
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
    // Desktop parity (isLaunchActive / hasActiveLaunchRun): never dispatch a
    // second launch while ANY launch run is queued/running — multi-repo
    // worktrees project one launch entry per repo. The menu also disables the
    // item, but short-circuit here so a stale click can't fire a duplicate run.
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

  // Stop the worktree's launch lifecycle. Desktop parity
  // (`WorktreeLaunchButton.handleStop` loops every running launch run): cancel
  // EVERY in-flight launch run — multi-repo worktrees project one launch entry
  // per repo — reusing the established `cancelScript` shape per run (matching
  // `RemoteControlSharedActivityPanel`): the `target` carries no `scriptLocalId`;
  // `payload.scriptKey` identifies each running script. The per-worktree cancel
  // latch renders the disabled "Stopping" state until every latched run is
  // terminal and blocks duplicate cancels for the same run set.
  const handleCancelLaunch = (
    workspaceLocalId: string,
    worktreeLocalId: string,
    run: RemoteControlScriptRunProjection,
  ): void => {
    if (commandsDisabled) return;
    if (!run.scriptKey) return;
    // Re-derive the full in-flight set from projected state rather than
    // trusting the single run the bar displayed.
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
    // Reject a duplicate cancel while one is already pending for the same runs;
    // a replacement run (id outside the latched set) supersedes the old latch.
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
        // Every dispatch rejected: clear the latch — guarded by pending-object
        // identity like the launch `.catch` — so a failed cancel with unchanged
        // active runs can be retried and Stop never sticks in "Stopping."
        clearPendingCancel(worktreeLocalId);
        return;
      }
      if (
        pendingCancel.commandIds.every((id) =>
          completedCommandIdsRef.current.includes(id),
        )
      ) {
        // Every dispatched cancel was already acknowledged before this settled
        // (the completed-ids effect may have run before commandIds recorded).
        clearPendingCancel(worktreeLocalId);
      }
    });
  };

  // The row menu's Stop running scripts, alone or across a bulk selection:
  // one `portal.script.cancel` per in-flight run, any script, the same
  // command the Scripts panel's Stop sends.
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

  // Rejects on failure so the shared picker stays open with its error.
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
    // Small-RPC: the desktop returns the CLAUDE.md content in the command
    // completion result, which the server echoes synchronously on `result`
    // ONLY when the command actually completed within the 5s window. If the
    // result is absent (completion timeout / not-active), return `null` — NOT
    // an empty string — so the caller can distinguish "loaded, and it's empty"
    // from "load unconfirmed" and refuse to open an editor that could otherwise
    // overwrite a real (possibly source-backed) CLAUDE.md with empty content.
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

  // A code project's deletion retention on the computer (CAN-7438). The
  // field shows only for rows whose client reports the capability.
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
    // Small-RPC: the desktop returns { commands } synchronously on `result`.
    // Absent result (reconnecting/timeout) → null (unconfirmed), so the settings
    // dialog stays closed rather than opening with blank scripts a Save could
    // clear. A confirmed-but-empty config resolves to {}.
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

  // Desktop parity: the primary action opens the New Task composer. Creating a
  // worktree is deferred until the user sends that draft. The selected
  // workspace seeds the composer picker, falling back to the first visible
  // code workspace, then to any (cowork) workspace — cowork destinations are
  // first-class New Task targets (CAN-1989).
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
      setChatsDraft(null);
    };
  })();
  // The Chats header "+" (CAN-3108). Local and instant: it opens the New Task
  // composer on the Chats workspace with a selected "New Chat" row, and asks
  // nothing of the desktop — the first send creates the chat (see
  // `requestCreateCoworkChat`). A second "+" while a draft is open keeps it,
  // as desktop's "+" reuses its empty task.
  // The Chats workspace of the selected context: Personal's, or the
  // organization's own, as desktop's Chats section shows (CAN-3537).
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
    setNewTaskOpen(true);
  };
  const createTaskTooltip = createTaskWorkspaceId
    ? undefined
    : 'Add a project first';
  // Cowork workspaces count as sidebar content (CAN-1986): a synced cowork
  // workspace must render its section (even before its first chat) instead of
  // the "No projects yet" empty row.
  const hasWorkspace = state.workspaces.length > 0;
  const chatsWorkspacePresent = state.workspaces.some(
    (workspace) => workspace.localId === chatsWorkspaceId,
  );
  const hasActiveStandaloneChat = state.standaloneChats.some(
    (chat) => chat.archived !== true,
  );
  const sidebarEmpty = !hasWorkspace && !hasActiveStandaloneChat;
  // A first-workspace provision that has not landed yet (or failed and is
  // awaiting the composer's retry) reads as syncing, so the first-run rail
  // shows the waiting/loading treatment until the real "My project" row
  // arrives instead of claiming "No projects yet". `'declined'` is excluded:
  // no workspace is coming, and the way forward is adding one by hand.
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

  // -------------------------------------------------------------------------
  // Composer-first empty surface.
  //
  // Keyed on CHATS, not workspaces. A host that auto-provisions a workspace in
  // the background would otherwise flip out of this state the instant that
  // empty workspace lands, swapping the composer in the center for a
  // workspace view the user never asked for. The rail stays visible either
  // way; these latches decide only the center view.
  // -------------------------------------------------------------------------
  const hasChatContent =
    state.worktrees.length > 0 ||
    state.chatSummaries.length > 0 ||
    hasActiveStandaloneChat;
  // One-way latch on the first SETTLED snapshot, holding two decisions.
  //
  // `'first-run'` vs `'returning'`: chat-keyed eligibility alone also catches a
  // user who legitimately HAS workspaces and simply has not made a chat in them
  // yet (a freshly paired desktop with no worktrees, a cloud workspace whose
  // first chat was never created). That user is not first-run, and hiding the
  // rail would strand them here with no route back to workspaces they can then
  // see nothing of. Reading the count LIVE instead of latching it would break
  // the case this surface exists for: the background provision lands a
  // workspace mid-session, and a live read would flip a genuinely first-run
  // user out of the composer the moment it arrived.
  //
  // The latch is also the hydration gate the placeholder below keys on, so a
  // later `refreshing` blip cannot unmount the composer mid-typing and take the
  // user's draft with it.
  //
  // Deferred through `queueMicrotask` and armed only for hosts that opted in:
  // the default path pays no state update for a decision it never reads.
  const [settleDecision, setSettleDecision] = useState<
    'first-run' | 'returning' | null
  >(null);
  const settleDecidedRef = useRef(false);
  const settleReopenedRef = useRef(false);
  // Reported up by `RemoteControlNewTaskView`: typed text, mention pills, or a send
  // already accepted and waiting on a workspace. The composer-first surface is
  // a CONDITIONAL render below, so flipping it off unmounts that component and
  // takes all three with it.
  const [composerFirstDraftHeld, setComposerFirstDraftHeld] = useState(false);
  // The unsent New Task draft (CAN-3794). Owned here, above that conditional
  // render, so opening a chat from the sidebar and coming back restores it.
  // In memory only and scoped to this session: a different session starts
  // empty, and reload or sign-out discards it.
  const newTaskDraftHolder = useComposerDraftHolder(
    JSON.stringify([sessionId, draftOwnerKey ?? sessionId]),
  );
  const chatContentQuiet = !hydrating && state.refreshing !== true;
  const ownedWorkspaces = state.workspaces.filter(
    (workspace) => workspace.sharedFrom !== true,
  );
  const workspaceCount = ownedWorkspaces.length;
  // Cloud ids are `cloud:`-namespaced by the projection, so anything else in
  // the merged snapshot arrived from the paired desktop. That distinction is
  // what lets the latch below re-open safely.
  const remoteWorkspaceCount = ownedWorkspaces.filter(
    (workspace) => !isCloudLocalId(workspace.localId),
  ).length;
  const cloudWorkspaceCount = workspaceCount - remoteWorkspaceCount;
  /**
   * Whether the workspaces in this snapshot are evidence of a RETURNING user,
   * as opposed to workspaces that simply appeared around a first-run one.
   *
   * A bare `workspaceCount > 0` cannot tell those apart, and gets the reload
   * wrong. The background provision is idempotent per ACCOUNT and outlives the
   * session that created it, so a first-run user who lands, gets a workspace
   * provisioned, and reloads before starting a chat comes back with that
   * workspace already in the first settled snapshot — and a count-only test
   * drops them onto a rail whose only row is the workspace they never asked
   * for. That is the same outcome this whole surface exists to prevent, moved
   * one navigation later, and it is why the re-open latch below already
   * refuses to count a cloud workspace mid-session.
   *
   * Two things still count:
   *
   * - ANY remote workspace. It came from a paired desktop, which the user set
   *   up deliberately, and it may carry worktrees and settings reachable only
   *   from the rail.
   * - MORE THAN ONE cloud workspace. The provision creates exactly one and
   *   declines to create another, so a second can only exist because the user
   *   opened the add-workspace modal and made it. They have workspaces to
   *   manage, and the rail is the only place to manage them.
   */
  const returningWorkspaceEvidence =
    remoteWorkspaceCount > 0 || cloudWorkspaceCount > 1;
  useEffect(() => {
    if (!composerFirstEmptyState) return;
    if (settleDecidedRef.current) {
      // Re-open, but ONLY for a remote-leg workspace.
      //
      // `hydrating` goes false for a paired-but-OFFLINE desktop — `remote.loading`
      // is false while `remote.shellState` is still null — so a user who opens
      // /chat with a sleeping desktop settles `'first-run'` at zero workspaces.
      // When that desktop wakes and delivers workspaces carrying no worktrees
      // and no chats, nothing else moves it: `hasChatContent` stays false and
      // `hadChatContent` never latches, so the rail — and with it workspace
      // settings, archive, and reorder — would stay gone for the rest of the
      // session over workspaces the user can plainly see they own.
      //
      // Restricted to the remote leg on purpose. Re-opening on ANY workspace
      // would defeat the case this surface exists for: the background CLOUD
      // provision lands a `cloud:`-namespaced workspace mid-session, and
      // flipping to `'returning'` there would eject a genuinely first-run user
      // from the composer the instant a workspace they never asked for arrived.
      //
      // Deferred while the composer is holding something. Re-opening unmounts
      // `RemoteControlNewTaskView`, and the timeline that triggers this IS the one
      // where the user has been typing: open /chat against a sleeping desktop,
      // settle `'first-run'` at zero workspaces, type (or send, which moves the
      // text into the held draft), then the desktop wakes and delivers its
      // workspaces. Restoring the rail at that instant would discard the
      // message — the exact outcome this surface promises to prevent.
      //
      // The wait is bounded by the user, not by a timer, and deliberately so.
      // With workspaces now present the composer resolves a destination and
      // becomes FULLY USABLE, so the surface is not broken while it is held —
      // it is the composer the user was already typing in. Sending flushes a
      // held draft and lands chat content, which drops
      // `composerFirstEligible` on its own; clearing the box releases this
      // latch directly. Either way the rail returns on the next run.
      //
      // A held draft covers typed-but-unsent text as well as an accepted send,
      // which is the stricter of the two available readings. Narrowing it to
      // `queuedDraft` would bound the wait, but only by trading a silent hold
      // for a silent DELETION of whatever the user had typed — and unlike the
      // hold, that one is not recoverable.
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
    // Deferred rather than set synchronously in the effect body: a cascading
    // render from inside the effect is pure waste when the placeholder below
    // already owns the frame this decision is made in.
    queueMicrotask(() => setSettleDecision(decision));
  }, [
    composerFirstEmptyState,
    chatContentQuiet,
    returningWorkspaceEvidence,
    remoteWorkspaceCount,
    composerFirstDraftHeld,
  ]);
  // `hasChatContent` is read LIVE, so without a second latch the surface is not
  // one-way: a first-run user who creates their only chat and then deletes it
  // would be dropped back onto it, losing the rail — and with it workspace
  // settings, archive, and reorder — even though they now own a workspace.
  // Once chat content has existed in this session, it has existed.
  const hadChatContentRef = useRef(false);
  const [hadChatContent, setHadChatContent] = useState(false);
  useEffect(() => {
    if (!composerFirstEmptyState || !hasChatContent) return;
    if (hadChatContentRef.current) return;
    hadChatContentRef.current = true;
    // Deferred rather than set synchronously in the effect body: this render
    // already reads `hasChatContent` live, so the latch only decides LATER ones.
    queueMicrotask(() => setHadChatContent(true));
  }, [composerFirstEmptyState, hasChatContent]);
  // A selection made in the rail ends the first-run surface. The rail stays
  // visible beside the composer, so a new user can click the provisioned
  // project row; without this latch that click would close New Task yet leave
  // the composer in the center, because eligibility is keyed on chats alone.
  const [leftComposerFirst, setLeftComposerFirst] = useState(false);
  // A chat URL names a chat the server already resolved as one this account
  // can open, so the account is past its first run; while its chats load the
  // center belongs to that chat, not to a placeholder held for New Task.
  const openedOnChat = (chatRoute?.initialChatId ?? null) !== null;
  const composerFirstEligible =
    composerFirstEmptyState &&
    !openedOnChat &&
    !hasChatContent &&
    !hadChatContent &&
    !leftComposerFirst &&
    settleDecision !== 'returning';
  // Anti-flash, same 200ms rule the sidebar already uses. `RemoteControlSectionHydrating`
  // owns the delay, so nothing paints inside the window at all. Two things wait
  // it out: chats that have not arrived yet (a returning user must never flash
  // the first-run screen), and a snapshot that already carries RETURNING-user
  // workspace evidence while the latch above has not closed — that user is
  // about to be decided `'returning'`, and painting the composer for the frame
  // in between would be the same flash from the other direction. A lone
  // auto-provisioned cloud workspace is deliberately not such evidence, so a
  // reloading first-run user goes straight to the composer instead of paying
  // the delay to be shown it anyway.
  const composerFirstHydrating =
    composerFirstEligible &&
    settleDecision === null &&
    (!chatContentQuiet || returningWorkspaceEvidence);
  // A FLAT workspace target has no worktrees to select, so the "select a
  // worktree" hint is a dead end there. The empty-state center for it IS the
  // New Task composer seeded with that workspace (CAN-1986) — mirroring
  // desktop, where the Code page's embedded empty state is the Home (new task)
  // surface. Tree-layout targets — repo-backed AND cloud — keep the existing
  // hint, because they do have rows to select (REG-2819).
  const targetWorkspace =
    effectiveTarget.kind === 'workspace'
      ? state.workspaces.find(
          (workspace) => workspace.localId === effectiveTarget.workspaceLocalId,
        )
      : undefined;
  const flatWorkspaceTargetSelected =
    targetWorkspace !== undefined &&
    workspaceLayout(targetWorkspace) === 'flat';
  const showNewTaskView =
    newTaskOpen || flatWorkspaceTargetSelected || composerFirstEligible;
  const showActivityRail = !newTaskOpen && effectiveTarget.kind === 'worktree';
  // The New Task surface is the hero and nothing else -- same refusal to paint
  // over it that `showActivityRail` above and `showStandaloneWorkspacePanel`
  // below already make. Gated on `showNewTaskView` rather than on
  // `composerFirstEligible` alone so the hero is never flanked, on a first run
  // or on an explicit "+ New task". (`flatWorkspaceTargetSelected` is inert
  // here today -- cloud workspaces project an explicit `layout: 'tree'`, per
  // REG-2819 -- but is carried so a future flat cloud workspace cannot
  // reintroduce the flanked hero.)
  const showCloudWorkspaceFiles =
    !showNewTaskView &&
    effectiveTarget.kind === 'workspace' &&
    effectiveTarget.workspaceLocalId.startsWith('cloud:ws:') &&
    !workspaceScopedCommandsDisabled(effectiveTarget.workspaceLocalId) &&
    workspaceFilesSurfaceEnabled();
  const showStandaloneWorkspacePanel =
    !newTaskOpen && effectiveTarget.kind === 'standalone-chat';
  const rightPanelName = showActivityRail ? 'Activity' : 'Project';
  const standaloneChatId =
    effectiveTarget.kind === 'standalone-chat'
      ? effectiveTarget.standaloneChatId
      : undefined;
  // The notes, prompts and attachments lists were a paired desktop's Portal
  // reads, retired with Portal (CAN-5986): they stay idle.
  const workspaceItems = IDLE_WORKSPACE_ITEMS;
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const rightRailVariable =
    showStandaloneWorkspacePanel || showCloudWorkspaceFiles
      ? '--standalone-workspace-panel-width'
      : '--activity-panel-width';

  // Sidebar chat search (CAN-1990). The candidate inventory is assembled by
  // `AppSidebar`, so `/chat` and every other protected route search the same
  // rows the same way; this host owns the worktree chat summaries, the
  // hydration signal, and the in-place selection below.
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
  // Results may be incomplete until the batched hydration command completes
  // (or terminally fails); the search UI shows a syncing hint meanwhile.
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

  // The unified left sidebar, parameterised by layout so the desktop side rail
  // and the mobile drawer share one wiring. Only the `variant`, the select
  // handler (the drawer closes on selection), and the connection footer differ.
  // Apply this host's runtime state as a FURTHER restriction on whatever the
  // row's own client reported (`narrow-capabilities.ts`). It never widens.
  const sidebarHostState: SidebarHostState = {
    commandsDisabled,
    visibleStatus,
  };
  // `remoteControlClient.capabilities` is the union across the composite's children —
  // the right answer for chrome that addresses no particular row. Rows go
  // through `capabilitiesFor`, which routes each id to the client that owns it.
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
  // Projects whose rows archive softly: retained and restorable, so their
  // archive is offered on any connection. A Cowork tree's sessions,
  // and a cloud repository project's worktrees (REG-3022 C7), whose archive
  // saves their changes and keeps them in Archived and deleted.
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
        // `itemGrouping` depends on this exact test; `direct` is its own
        // predicate, never `!cloud`.
        cloud: workspaceLocalId.startsWith('cloud:ws:'),
        direct: isDirectRowId(workspaceLocalId),
      },
    );
  };

  // The header's PR actions read the selected cloud repository worktree's
  // pull request, so it refreshes while that worktree is open, whether or
  // not the Activity rail is (REG-3025).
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

  // Mobile has no grid to collapse, so the rail's empty-state treatment is the
  // toolbar button disappearing instead. Same content question as the grid,
  // answered while the drawer — and so the panel — is unmounted, which is why
  // the predicate is a standalone hook rather than a panel callback.
  const activityRailPresence = useRemoteControlActivityRailPresence({
    state,
    // Only the mobile toolbar button and its drawer consume this, so off-mobile
    // the answer is discarded — pass `null` and skip the session projection
    // entirely rather than recomputing it on every streamed chat message.
    target:
      isMobile && effectiveTarget.kind === 'worktree' ? effectiveTarget : null,
    selectedChatId: effectiveWorktreeChatId,
    sessionId,
    hydrating: panelHydrating,
    chatAttachmentsEnabled:
      effectiveTarget.kind === 'worktree' &&
      capabilitiesForTarget(effectiveTarget.worktreeLocalId).chatAttachments ===
        true,
    // The same per-target allowlist the rail filters by, so the toolbar
    // button never counts a section the rail will not show (REG-3022).
    ...(effectiveTarget.kind === 'worktree'
      ? {
          activitySectionIds: capabilitiesForTarget(
            effectiveTarget.worktreeLocalId,
          ).activitySectionIds,
          taskSummary: capabilitiesForTarget(effectiveTarget.worktreeLocalId)
            .taskSummary,
        }
      : {}),
    // Only mobile needs this leg to resolve, and only mobile has nothing else
    // to resolve it: the drawer hosting the panel — and so the Attachments body
    // that publishes the count — mounts only once this very button opens it.
    // At desktop widths the mounted panel publishes and a fetch here would
    // duplicate it.
    resolveAttachments: isMobile,
    // The mobile drawer renders the panel as `drawer`, not `grid`, so it also
    // hosts the Files tab — and this answer is the only gate on reaching it.
    includeFilesTab: true,
  });
  // Whether the current target has a right-side panel worth surfacing. Gates
  // the mobile panel toggle button, and through it the right drawer.
  //
  // Deliberately NOT re-applied to the open drawer itself. The button is the
  // only way to reach `openDrawer === 'right'`, so opening one already proves
  // the panel was worth surfacing; re-checking a live answer on every render
  // would slam the drawer shut mid-interaction. For a cloud chat, Attachments
  // is the only section that can hold content, so deleting the last attachment
  // from inside the open drawer republished a count of `0` and the drawer
  // vanished out from under the user — along with the button that reopens it.
  // A target change is the one event that genuinely invalidates the decision,
  // and that closes the drawer explicitly below.
  const hasRightPanel =
    (showActivityRail &&
      // Held while unresolved: hiding the only route to the panel on the
      // strength of a loading state would strand a chat whose attachments have
      // simply not been read yet.
      (activityRailPresence.hasContent || !activityRailPresence.resolved)) ||
    showStandaloneWorkspacePanel ||
    showCloudWorkspaceFiles;
  // The target can also change from underneath — a URL change, a cloud
  // snapshot reconciliation — and the right drawer would then keep showing the
  // previous target's panel. Closing here also clears the `openDrawer` state
  // itself, so it can never go stale and reopen unprompted.
  //
  // `newTaskOpen` is part of the key, not just the target: `showActivityRail`,
  // `showStandaloneWorkspacePanel`, and `showCloudWorkspaceFiles` (through
  // `showNewTaskView`) are all gated on it, so it can take the right panel away
  // underneath an open drawer. A tap cannot cause that (the sheet covers the
  // UI), but a history navigation can, and the drawer would then sit open over a
  // panel that no longer has a button to reopen it.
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
    // Deferred rather than set synchronously in the effect body, matching the
    // composer-first clear above: a synchronous setState here cascades a second
    // render pass (and `react-hooks/set-state-in-effect` rejects it).
    queueMicrotask(() =>
      setOpenDrawer((current) => (current === 'right' ? null : current)),
    );
  }, [rightDrawerTargetKey]);

  // A Portal session announces the Orchestrator; a directly controlled
  // computer's client reports it through its capabilities (CAN-5985).
  const appAdvisorAvailable =
    sessionCapabilities?.[REMOTE_CONTROL_CAPABILITY_APP_ADVISOR] === true ||
    remoteControlClient?.capabilities.appAdvisorChats === true;
  const appAdvisorOverlayVisible = !archivedOpen && appAdvisorOpen;
  // The shared Bots section replaces the Orchestrator row while the account's
  // Bots Labs choice is on and the paired desktop's registry has loaded
  // (CAN-8318), as on desktop. A desktop that does not announce Bots answers
  // `unavailable`, so the rail keeps its Orchestrator row.
  const botsLabsEnabled = useBotsLabsEnabled();
  const rawBotsSnapshot = useSharedBotsSnapshot();
  // CAN-10683: each Bot listed only in its own Personal/organization scope,
  // its pins read there, as on desktop (`scopeBots`). A project's scope is
  // its owner on the paired computer; until the organizations load, every
  // Bot is listed as before.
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
          // Absent means Personal; a pin never names a cloud workspace.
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
  // The organization's suggested Bots this person hasn't added on the paired
  // computer, in the same rows as on desktop (CAN-9877).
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
  // A handed-off Bots row opens once the Bots it names are listed; until
  // then the page would close again for want of its Bot.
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
  // A row's Archive request lives only while the Bots list is the overlay;
  // leaving it drops the request, so a later visit opens no stale confirm.
  if (botsListArchiveId !== null && centerOverlay !== 'bots-list')
    setBotsListArchiveId(null);
  // The computer's Archive and Unarchive (CAN-8299) over Remote Control. The
  // controls live here, not in the list, so an archive keeps its progress
  // when the list closes and reopens.
  const botsClient =
    canopyClient.capabilities.bots === true ? canopyClient.bots : undefined;
  const botsArchive = useBotArchive(botsClient, botsSnapshot);
  // A custom Bot's triggers, read only, in its settings (CAN-10466): behind
  // the release switch, from a computer whose client reads them.
  const botTriggersRead = useMemo(():
    | ((botId: string) => Promise<BotTriggersRead | null>)
    | undefined => {
    if (!botTriggersEnabled || botsClient?.botTriggers === undefined)
      return undefined;
    const client = botsClient;
    return (botId) => client.botTriggers?.(botId) ?? Promise.resolve(null);
  }, [botTriggersEnabled, botsClient]);
  // A custom Bot's schedules, read only, in its settings (CAN-10513): from a
  // computer whose client reads them; they ride the Bots Labs switch there.
  const botSchedulesRead = useMemo(():
    | ((botId: string) => Promise<BotSchedulesRead | null>)
    | undefined => {
    if (botsClient?.botSchedules === undefined) return undefined;
    const client = botsClient;
    return (botId) => client.botSchedules?.(botId) ?? Promise.resolve(null);
  }, [botsClient]);
  // Another computer: drop a confirmation asked of the last one.
  const { close: closeBotArchive } = botsArchive;
  useEffect(() => {
    closeBotArchive();
  }, [remoteAuthorityId, closeBotArchive]);
  // A confirmation left open when the list hides doesn't come back with it;
  // a running archive keeps its progress (`close` ignores it).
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
  // The row's Archive opens the Bots list on the Bot and asks there, as on
  // desktop. Pin to top, Pin to project and Hide have no Remote Control
  // route yet, so the client leaves `servesPlacement` unset and the rows
  // offer none of them.
  const closeSidebarDrawer = sidebarDrawer.close;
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
  // A custom Bot's page closes when Bots turn off or the Bot is archived or
  // deleted, as the Bots list does.
  const shownBot =
    centerOverlay === 'bot' && botsSectionVisible
      ? findActiveCustomBot(botsSnapshot, shownBotId)
      : null;
  if (centerOverlay === 'bot' && shownBot === null) setCenterOverlay(null);
  const shownBotVisible = !archivedOpen && shownBot !== null;
  // CAN-10646: with the Bots section shown, the default Bot's settings show
  // its triggers and schedules read only, as a custom Bot's do.
  const defaultBot =
    botsSectionVisible && botsSnapshot.status === 'ready'
      ? (botsSnapshot.bots.find((bot) => bot.botId === APP_ADVISOR_BOT_ID) ??
        null)
      : null;
  // Its settings close with the Bot's page. Keyed on the page's Bot, not its
  // visibility: a row's Settings opened from the Archived view lands before
  // the Archived view's URL closes it.
  if (
    botSettingsBotId !== null &&
    (shownBot === null || shownBot.botId !== botSettingsBotId)
  )
    setBotSettingsBotId(null);
  // A directly controlled computer serves a custom Bot's chats through its
  // client (CAN-8412); otherwise its page shows the "not available" note.
  const botChatsServed =
    remoteControlClient?.capabilities.appAdvisorChats === true;
  // The App Advisor overlay, the Bots list or a Bot's page covers the center.
  const centerCovered =
    appAdvisorOverlayVisible || botsListVisible || shownBotVisible;
  // Whether the worktree panel grid is on screen. It stays mounted under these
  // covers, so its panels follow this as the host's visibility (CAN-10273).
  const centerShown = !archivedOpen && !centerCovered && !showNewTaskView;

  // The URL follows the selection (REG-3030). A cloud chat on screen is
  // `/chat/<chatId>`; New Task, and any selection without a URL of its own (a
  // Remote Control chat, a project's files), is `/chat`. `null` while the
  // center has nothing decided to show.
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
      setChatsDraft(null);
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
      // Opening a chat from an alert is the user's navigation: Back returns.
      markUserChatRouteNavigation();
      if (archivedOpen) onCloseArchived?.();
      setAppAdvisorOpen(false);
      setNewTaskOpen(false);
      openRouteChat(routeTarget);
    },
  });
  const appAdvisorNavHidden =
    appAdvisorOverlayVisible && appAdvisorAvailable && appAdvisorNavCollapsed;
  // The Chats "+" draft is on screen only while its composer is: another
  // surface covering the center hides its row and selection with it.
  const shownChatsDraft =
    chatsDraft !== null && showNewTaskView && !archivedOpen && !centerCovered
      ? chatsDraft
      : null;
  const shownChatsDraftProjected =
    shownChatsDraft !== null &&
    state.standaloneChats.some(
      (chat) => chat.localId === shownChatsDraft.chatId,
    );

  // The task whose work surface is on screen, for terminal activity: the
  // effective target, unless the archive, App Advisor, or New Task covers it.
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

  // The rail's selection gesture: close the drawer, leave the first-run
  // composer, and select.
  const selectFromNavigation = (next: RemoteControlSidebarTarget): void => {
    sidebarDrawer.close();
    setLeftComposerFirst(true);
    handleSelect(next);
  };

  // `Open terminal` on a completion notice. Shows the task and the tab that
  // holds the terminal through the same selection as the rail and tab strip.
  // It never creates, spawns, or wakes anything: a task that is gone is left
  // gone (the toast just dismisses), and a closed terminal stays closed.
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

  // The account's collapse choices overlay inside the surface.
  const railBaseSnapshot = sidebarGroups.state;
  // The chat whose transcript is on screen: the one the reader is reading.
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
  // Adjusted during render, as state derived from a changed projection: the
  // update returns the same map when nothing changed, so this settles at once.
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
  // The draft's optimistic row leads the Chats section until the desktop
  // projects the real chat under the same id, which then takes its place.
  // It stands for the Work Entry desktop will create, which desktop prepends
  // to its manual order (below any pinned entries), so it carries a slot
  // ahead of every persisted one and its own creation time: it leads under
  // either sort mode, as the real entry will.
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
      // A cloud row is the host's alone: closed (the rollout gate is off),
      // it never falls back to the Portal's shared-project flow.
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
    // Only when a listed entry came from the synced inventory: a live list
    // is current and an empty one has nothing to be out of date (CAN-7262).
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
    isWorkspaceCommandDisabled,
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

  // Sidebar Activity (CAN-390). The worktree chat on screen is the selected
  // chat, else the one the desktop reports active; with neither, no row is
  // selected rather than a guessed one.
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
  // Any change of the chat on screen ends the hold on a chat marked unread.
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
  // "Mark as unread" on the chat on screen holds it unread and drops its
  // receipt; a mark on any other chat is left to the desktop's snapshot.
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
  // Adjusted during render like the standalone receipts above.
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
  // Home Continue attention (CAN-4958), through the same session-local read
  // receipts as the sidebar, so opening a chat clears its unread row here too.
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
  // Last viewed (CAN-1783): the destination this browser had persisted when
  // the session opened, resolved against the same context and receipts until
  // a destination selection consumes it.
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
  // The composite reports `sidebarActivityMode` only for a live,
  // command-eligible direct computer (CAN-7433).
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
  // The controlled computer's background clones (CAN-7433). Only `/chat`
  // holds a live direct client, so only `/chat` shows them.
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

  // The shared Bots section (CAN-8318). A custom Bot's row offers what the
  // computer serves over Remote Control (CAN-10099): Settings, read-only as
  // the Bot page's gear, and Archive in its menu. The default Bot's row opens the
  // App Advisor overlay as the Orchestrator row did. Any other Bot's row
  // opens that Bot's page (BOTS-09): its own glyph and name in the top bar,
  // as on desktop, over its Primary chat when the computer serves it
  // (CAN-8412), or a note that its chats can't load here. All Bots, and the
  // page's Show in Bots list, open the Bots list focused on it.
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
      // A pinned row always opens its Bot with that project in the chip;
      // the Bots section's row toggles the page.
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
  // A row's Settings opens the Bot's page with its settings, as desktop's
  // opens the Bot docked with them. An open page stays as it is: no toggle,
  // no remount of its chat.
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
  // A Bot row's hover card (CAN-10656), from a computer that serves its Bot
  // chats; the card reads them only while it is open.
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
      // The selected scope, so the Chats section and its "+" follow it; the
      // portal sidebar sets the same context explicitly (CAN-3537).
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
      // With Bots on, the shared Bots section replaces the Orchestrator row
      // (CAN-8318); its default Bot row opens the same overlay.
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
      // The draft's own row is the selection while a Chats "+" draft is open.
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
      // Below lg the sidebar is a drawer that unmounts when closed, so it
      // can't serve the More page's hidden-row actions; hidden rows stay in
      // the drawer there.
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
        // The draft row is already the view; until its chat exists there is
        // nothing else to open.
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
      // The Chats header "+" (CAN-3108): opens a local draft chat at once;
      // its first send creates the chat on the desktop. Only offered while
      // the paired desktop reports the Chats workspace, so the control is
      // never bound to nothing.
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
      // The first-run composer keeps the rail (brand row, New task, the
      // provisioned project, and the account footer) so a new user can reach
      // Settings and their account. Only the collapsed App Advisor nav hides it.
      railHidden: appAdvisorNavHidden && !archivedOpen,
      railOverride,
      ownsMobileTopBar: true,
      contentContainment: 'none',
    },
    CHAT_CHROME_SCOPE,
  );

  // The active right rail, parameterised by layout so the desktop side rail and
  // the mobile drawer share one wiring. A worktree target shows the activity
  // rail; a standalone-chat target shows the standalone workspace panel.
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
          // Per-target, never `remoteControlClient.capabilities`: that object is the
          // union across the composite's children, so a remote or local
          // worktree would inherit the cloud child's attachment surface.
          chatAttachmentsEnabled={
            capabilitiesForTarget(effectiveTarget.worktreeLocalId)
              .chatAttachments === true
          }
          // CAN-2865: the shared section-interactivity gate, over the same
          // per-target capability answer. `pipelines: 'execute'` installs the
          // run-control rows; anything less stays display-only.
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

  // The shared worktree top bar for the selected worktree. Reads already-
  // projected branch/base/launch state; routes Launch to the existing
  // `handleLaunchWorktree` (owns the launch latch) and Stop to
  // `handleCancelLaunch` (owns the cancel latch), both via the shared
  // `Pick<ActivityPanelHostActions, 'onRunScript' | 'onCancelScript'>` seam.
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
    // Desktop opens this summary with the workspace badge (via `PrStatusBar`);
    // the shared fallback opened with a bare git glyph, so the two surfaces
    // disagreed on what identifies the worktree (CAN-2520). Same shared badge
    // the portal sidebar already renders, so colour and glyph match the row
    // the user clicked to get here. The colour is resolved the sidebar's way
    // too: a project with no stored colour (a cloud project) takes the one
    // its id derives, not the badge's own fallback.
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
    // Stop must stay visible while ANY launch run is in flight (multi-repo
    // worktrees project one launch entry per repo), so surface the first
    // still-active run to the bar; when idle, fall back to the first entry's
    // latest run so the bar reflects the most recent outcome.
    const activeLaunchRun = launchEntries.find(({ latestRun }) =>
      isRunInFlight(latestRun),
    )?.latestRun;
    const runForBar = activeLaunchRun ?? firstLaunchEntry?.latestRun;
    const launchRun = runForBar ? toProtocolScriptRun(runForBar) : undefined;
    // A PR's base branch when one exists, otherwise the branch the worktree
    // tracks (CAN-2521). PR state only appears once a PR is opened, so keying
    // solely off it dropped the `branch › base` breadcrumb's second half for
    // every worktree without one — which the desktop always shows.
    const baseBranchLabel =
      state.prStatuses[worktreeLocalId]?.baseBranch ??
      worktree?.trackedBaseBranch;
    // Route through the existing dispatchers so both optimistic latches stay
    // authoritative; `handleLaunchWorktree` re-derives the launch entry, so the
    // descriptor passed by the bar is redundant and intentionally ignored.
    const hostActions: WorktreeTopBarScriptHostActions = {
      onRunScript: (): void =>
        // Callback is invoked by the bar's click handler, never during render.
        // eslint-disable-next-line react-hooks/refs
        handleLaunchWorktree(workspaceLocalId, worktreeLocalId),
      onCancelScript: (run): void =>
        // Callback is invoked by the bar's click handler, never during render.
        // eslint-disable-next-line react-hooks/refs
        handleCancelLaunch(workspaceLocalId, worktreeLocalId, run),
    };
    // A cloud repository worktree's PR actions (REG-3025): the shared
    // status run and Create PR desktop renders in its `PrStatusBar`.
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

  /**
   * A repoless workspace has no branch, no base branch, no PR, and no worktree
   * scripts — its client rejects `script.run`/`script.cancel` outright — so the
   * bar has nothing left to hold and its 46px frame is dead chrome stacked
   * directly on the panel tab strip (CAN-2337).
   *
   * Keyed on the *content*, not on the workspace type: if a REAL branch ever
   * arrives on a cowork-classified worktree, the bar has something to say
   * again and renders. `CLOUD_SYNTHETIC_BRANCH` does not count — it is the
   * backend's name occupying a required field, not a ref. Remote-control and
   * repo-backed targets are untouched, including a cloud repository worktree
   * (REG-3022), whose bar reads `branch › base` with or without a chat.
   */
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

  // Null while New Task is open, for standalone targets, when no worktree is
  // selected, or when the target is repoless and the bar would be empty;
  // CodeShell additionally null-resolves the region without a
  // workspace+worktree selection, so the bar never flashes for a missing target.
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

  // App Advisor overlay applied at the centerContent level (CAN-2567) so it
  // covers both the legacy/mobile chat center and the desktop panel grid,
  // while the code-viewer behavior inside them is untouched when closed.
  // Mirrors the `codeSelection` pattern: the normal center gets `hidden`
  // (staying mounted) and the overlay fills the container.
  //
  // The single App Advisor entry point is the first-class Advisor sidebar
  // row (both the desktop rail and the mobile drawer render it), so the
  // overlay needs no per-layout chrome of its own.
  // App Advisor is desktop-only but owns no workspace id, so ask the
  // per-workspace gate with a desktop-namespaced sentinel: the `/chat`
  // composition keeps the tab-wide `commandsDisabled` false while cloud is on
  // and answers per-row through `isWorkspaceCommandDisabled` (cloud ids are
  // `cloud:`-namespaced; anything else follows the remote link). Hosts that
  // pass no predicate keep the plain tab-wide flag.
  const appAdvisorCommandsDisabled =
    workspaceScopedCommandsDisabled('app-advisor');
  // The Bots list's project filter and pin chips name the paired desktop's
  // projects (its pins hold the desktop's project ids), never cloud ones.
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
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
          data-testid="remote-control-bots-list"
        >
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
          />
        </div>
      )}
      {shownBotVisible && botChatsServed && remoteControlClient && (
        <RemoteControlBotChat
          key={`${shownBot.botId}:${shownBotOpening.nonce}`}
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
          emptyState={
            <WebBotEmptyState
              bot={shownBot}
              pinNames={botPinNames(shownBot, botsListProjects)}
              triggersRead={botTriggersRead}
              schedulesRead={botSchedulesRead}
            />
          }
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
          <ReadOnlyBotSettingsDialog
            snapshot={botsSnapshot}
            botId={shownBot.botId}
            projects={botsListProjects}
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
            // Keyed by the computer as well: the default Bot has the same id
            // on every computer, so another computer's reply never shows.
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

  // New-task recovery state belongs to the shell, not to a particular panel
  // host. Keep these notices above both the legacy/mobile chat center and the
  // desktop panel grid so switching to the shared grid cannot hide a saved
  // draft's retry path.
  // In flow at the top of the chat area, as the shared notice stack, so a
  // failure never floats over the transcript it is about.
  // Our own overview copy shows as written: a create still pending is a
  // status, and a target that can't be identified tells the user to reload.
  // Anything else is a raw failure behind Copy details.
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

  // The center column (chat, with the file/diff viewer overlaid when open).
  // Shared between the desktop and mobile layouts; on mobile the viewer fills
  // the whole shell over the chat and gets a touch-friendly close button.
  const renderChatCenter = (viewerMobile: boolean): ReactNode => (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {renderPendingTaskNotices()}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div
          className={codeSelection ? 'hidden' : 'flex min-h-0 min-w-0 flex-1'}
        >
          {composerFirstHydrating && !newTaskOpen ? (
            // Neither the composer nor the rail: a returning user whose chats are
            // still in flight must not see the first-run screen. The placeholder
            // waits out its own 200ms window before painting anything. A load
            // that opens on New Task skips it: the hero frame below is the final
            // shape for a first run and a returning user alike, so it renders
            // (from the server HTML on) with only what both share.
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
              {/* Desktop's New task page is the home hero + composer over an
                otherwise empty content area — no chat tab strip, and no page
                header. This row is a SPACER and nothing else.

                It briefly held a duplicate guest Sign-in CTA behind a border, which put
                a visible header band above the composer that the guest's
                pre-navigation document does not have: crossing the handoff, a
                divider and a differently-styled Sign in appeared out of
                nowhere while the brand mark and the legal footnote vanished.
                With the sidebar frame present, its account row remains the
                guest's one sign-in CTA here, so the slot is gone and only the
                height stays. A frameless guest uses the matching route-level
                chrome row instead.

                The 44px lives in ONE place. `ComposerHeroLayout` reserves an
                identically sized chrome row on the pre-navigation guest
                surface, so the composer's centring rectangle is the same on
                both documents. UNCONDITIONAL on desktop, deliberately: gating
                it on a guest-only slot is what made a signed-in user's
                composer sit 22px above a guest's on the same screen. Mobile is
                the one exception — `remote-control-mobile-topbar` is real navigation
                chrome and already carries the same 44px, and the two never
                stack. */}
              {!viewerMobile && sidebarFrameAvailable ? (
                <div
                  className={`${COMPOSER_HERO_CHROME_ROW_CLASSNAME} pointer-events-none`}
                  data-testid="remote-control-new-task-chrome-row"
                >
                  {/* Purely a spacer, on the first run too: the rail is shown
                    there, and its `SidebarBrandRow` is the page's functional
                    brand mark, so painting another here would be a duplicate.
                    Still NO `border-b`: a rule here would paint a header band
                    that the guest document does not have. */}
                </div>
              ) : null}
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
                handoffSendPending={handoffSendPending}
                state={state}
                // CAN-2865: so the pipeline picker is populated with no desktop
                // currently paired. Live cached descriptors still win.
                syncedPipelines={syncedPipelines}
                syncPause={syncPause}
                initialWorkspaceLocalId={
                  shownChatsDraft?.workspaceLocalId ??
                  sharedTaskWorkspaceId ??
                  createTaskWorkspaceId
                }
                workspaceLanding={landedWorkspace}
                visibleStatus={visibleStatus}
                commandsDisabled={workspaceScopedCommandsDisabled(
                  shownChatsDraft?.workspaceLocalId ??
                    createTaskWorkspaceId ??
                    targetWorkspaceLocalId,
                )}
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
                onSubmit={handleSubmitNewTask}
                onRequestWorktreeState={requestNewTaskWorktreeState}
                // Only on the first-run surface: the composer is the whole
                // center there, and the reserved band under it is otherwise
                // empty. An established user's New Task gets no footnote.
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
                // Established users only: the first-run composer (and its
                // hydrating hold) keeps its own surface.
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
                  // Off while the computer's link is down, so a reconnect
                  // drops automatic-retry state the browser may have missed.
                  remoteControlStatus === 'active' &&
                  targetWorkspaceLocalId !== undefined &&
                  capabilitiesForWorkspace(targetWorkspaceLocalId)
                    .chatFailureRetry === true
                }
                sessionId={sessionId}
                state={state}
                target={effectiveTarget}
                visibleStatus={visibleStatus}
                commandsDisabled={chatScopedCommandsDisabled(
                  targetWorkspaceLocalId,
                  activeChatId,
                )}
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
                composerNotice={renderComposerNotice}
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
        )}
      </div>
    </div>
  );

  const renderDesktopCenter = (): ReactNode => {
    if (newTaskOpen || effectiveTarget.kind !== 'worktree') {
      return renderChatCenter(false);
    }
    // Single-file-tab model (v1): each worktree keeps one live selection, so
    // its grid keeps exactly one file pane bound to it — opening a file
    // selects the existing same-file tab, rebinds an existing file tab in
    // place (replaceTab preserves its group/position), or adds the first one.
    // Multiple concurrent file panes need a per-pane request model first
    // (tracked on CAN-1703's ledger).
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
            // `selectChatTarget` reads its ref only when a notice's action
            // is clicked, never during render.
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
            // As above: the turn action selects its chat on click only.
            // eslint-disable-next-line react-hooks/refs
            renderLatestTurnAction,
            codeSelection: worktreeCodeSelection,
            codeSelectionNonce,
            onOpenCode: openCodeInGrid,
            onFilesRenamed: followRenamedFiles,
            // The grid pane hosts the same chat as the direct view above, so
            // it carries the same host notice, empty state, and transcript
            // freshness flags.
            emptyState: chatEmptyState,
            transcriptEpochByChat: chatTranscriptEpochById,
            snapshotMessagesAuthoritativeByChat:
              chatSnapshotMessagesAuthoritativeById,
            sharedChatIds,
            viewOnlySharedChatIds,
            olderFormatChatIds,
            accessLostSharedChatContainers,
            // Same per-target capability answer the rail uses; see
            // `renderRightPanel`.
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
            // The stored receipts: a render that adjusts them re-renders before
            // committing, so they equal `nextWorktreeReceipts` here.
            worktreeChatReadReceipts: currentWorktreeReceipts,
            onChatUnreadMarked: handleChatUnreadMarked,
            // Same per-target answer the rail filters its sections by, so the
            // grid's cards, restored layout and add menu agree with it.
            activitySectionIds: capabilitiesForTarget(
              effectiveTarget.worktreeLocalId,
            ).activitySectionIds,
            taskSummary: capabilitiesForTarget(effectiveTarget.worktreeLocalId)
              .taskSummary,
            // Same per-target answer the rail uses; see `renderRightPanel`.
            pipelineControlEnabled: isActivitySectionInteractive(
              'pipeline-runs',
              capabilitiesForTarget(effectiveTarget.worktreeLocalId),
            ),
            // Same synced-inventory list the rail and New Task read, so the
            // grid's Plans card offers the same pipelines (CAN-3019).
            syncedPipelines,
            syncPause,
            // Subagent viewer gates from the same per-target answer; every
            // field is default-deny.
            subagentCapabilities: remoteControlSubagentViewerCapabilities(
              capabilitiesForTarget(effectiveTarget.worktreeLocalId),
            ),
            // In-panel close mirrors the tab ×: close the bound file tab too,
            // otherwise it would linger as a dead "no longer available" pane.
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
        <div
          // Size against the full dynamic viewport (`dvh`) so the sticky chat
          // composer sits at the true visible bottom instead of being clipped by
          // mobile browser chrome. `/chat` is chromeless — the site `TopNav` no
          // longer renders above this column, so there is no header height to
          // subtract. Top safe-area padding moves `remote-control-mobile-topbar` below a
          // notch while border-box sizing keeps the column's bottom at the
          // viewport edge; the bar lives INSIDE the column and shrinks the chat
          // area from the top rather than offsetting it.
          // No min-height: a short viewport must not force the composer offscreen.
          // The compact connection banner (CAN-1220) lives inside this column, so
          // it shrinks the chat area from the top and never shifts the composer —
          // it is not part of this header math. Safe-area padding (CAN-1206)
          // resolves to 0 on non-notch devices, so their layout is unchanged.
          className={COMPOSER_HERO_APP_FRAME_CLASSNAME}
        >
          {mobileHeader}
          {/* RESIDUAL, and deliberately not fixed here: this banner has no
              pre-navigation counterpart, so it is the one row that can still
              change the composer's centring rectangle across the guest handoff.
              It renders `null` while `visibleStatus === 'active'`, which is
              every healthy handoff — only a degraded-connection handoff shifts
              the hero by this banner's height. Reserving a matching band on the
              guest entry would cost 30-odd permanent pixels on the surface a
              first-time visitor actually lands on, to hold still in a state
              they almost never see. */}
          <RemoteControlShellCompactBanner
            brandDisplayName={brandDisplayName}
            visibleStatus={visibleStatus}
          />
          {/* Mobile: the worktree top bar sits below the compact connection
              banner and above the center content; the drawers are unchanged. */}
          {regions.worktreeTopBar}
          {regions.center}

          <Sheet
            side="right"
            // Panel EXISTENCE, deliberately not `hasRightPanel`. Gating on the
            // latter is what closed the drawer out from under a user who
            // deleted their last attachment, because it also folds in content.
            // Existence is a different question and safe to keep: without it,
            // a target change leaves one commit — before the `queueMicrotask`
            // close lands — where the drawer renders `renderRightPanel` for a
            // target that has no right panel at all (a `workspace`/`empty`
            // target falls through to the standalone panel with no chat id).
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
        {/* Content column: the worktree top bar spans the center + activity
            rail, mounted above that row. The
            center/rail widths keep resolving against `layoutRef` via the
            resizable dividers because the rail stays flush to `layoutRef`'s
            right edge, so `--activity-panel-width`/`--standalone-workspace-panel-width`
            resizing is preserved. */}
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
      {/* The bar itself stays (it carries the right-panel button). The menu
          button is gated on `sidebarFrameAvailable` alone: only the guest
          surface has no rail, and there it would open an empty drawer.

          The brand mark takes the slot the menu button vacates on the guest
          surface, which has no rail and so no drawer. A signed-in first run
          keeps the menu button: its drawer (closed by default) carries the
          brand row, New task, the project, and the account footer. Strictly an
          exchange — the two are mutually exclusive, so the bar's leading slot
          is occupied exactly once and `ml-auto` still pushes the actions right
          either way. */}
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
      {/*
        THE LEADING CONTEXT LABEL (D3/D5), and the only thing that makes this
        44px bar worth its space on the New Task surface.

        The workspace pill used to be the largest object on a first-run phone
        screen: a `min-h-10` bordered row inside the composer, below a divider,
        carrying the LEAST important control there. The composer drops it at
        phone width; this is where it lands when the workspace is real.

        ONE RULE, AND IT IS A NARROW ONE. The label renders on New Task when
        its workspace is known: the signed-in workspace name or Chats for a
        returning guest. The guest first-run bar has no hamburger at
        all — the brand mark and the menu button are strictly an exchange, see
        above — and its pill is hard-coded static decoration ("Chats"), so
        that surface drops the pill outright rather than relocating it. The
        active conversation shows no title here either: Grok and ChatGPT both
        show none on a phone, and the drawer remains where chats are seen and
        switched.

        `min-w-0 truncate` because the widest realistic case is a long
        workspace name beside a guest `Sign in`, and the label is the half that
        must yield.
      */}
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
        {/*
          NEW CHAT, on the active conversation only (D10).

          It is here because the phone hides the in-panel tab strip at one
          chat, and the strip's `+` was the only creation path. Every
          competitor puts new chat in the top bar on a phone, so this is also
          where a visitor looks for it. It calls the handler the strip itself
          calls — published upward by `RemoteControlChatView` — rather than a second
          implementation of the optimistic-create flow.

          Absent on the New Task surfaces by construction: no chat view is
          mounted there, so nothing has registered a handler. That is D3's
          reasoning kept intact — a surface that already IS a new chat does not
          need a button offering one.
        */}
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
        {/* Only the seams the portal's `renderResponsiveShell` actually consumes
        are passed: it consumes the shared center and resolved left-panel/nav
        regions, while composing the right panel itself (the rich
        `SidebarSurface` owns workspace/worktree mutation menus, settings,
        reordering, and the create-workspace dialog, so
        `rightPanelContent` / `sidebarNavigationExtension` /
        `onCreateTask` / `touchTargets` would be dead wiring here. */}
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
          // Required by the lower-level CodeShell contract. The app-level frame
          // owns selection chrome; this callback serves CodeShell internals only.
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
          // CodeShell resolves this into `regions.worktreeTopBar` only when a
          // workspace AND worktree are selected; it is `undefined` while New Task is
          // open or for a standalone target, so the bar never flashes for a
          // missing/unselected worktree.
          worktreeTopBar={
            archivedOpen || centerCovered ? undefined : worktreeTopBarNode
          }
          // The app-level `SidebarFrame`owns the one rail for every route.
          leftPanelContent={null}
          // The compact connection banner intentionally does NOT use the topStatus
          // slot: it must render inside the fixed-height mobile column below so it
          // shrinks the chat area from the top (CAN-1220) instead of adding height
          // above the 100dvh-based column and pushing the sticky composer
          // offscreen in the reconnecting state.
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
        {/* Fixed-position, so it stays visible over every center, drawer, and
 overlay the shell renders. */}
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
              // Same warnings the desktop toasts, such as a Git cleanup left behind.
              for (const message of warnings)
                toastStore.add({ type: 'warning', message });
              void refreshOverview().catch(() => undefined);
            }}
          />
        ) : null}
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
          // A directly attached computer lists its unfinished archives
          // (CAN-7439) and serves their actions (CAN-7444); the panel stays
          // hidden unless the client reports `worktreeRecoveryReads`.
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

/**
 * Mobile connection banner (CAN-1220): a compact single line rendered at the top
 * of the portal shell, under the mobile top bar, with the 🕹️ remote-control
 * glyph leading and the message truncating to one line. Top placement keeps the
 * composer stationary — an appearing/disappearing banner shrinks the chat from
 * the top instead of pushing the textarea. Keeps the amber (reconnecting) / red
 * (disconnected) tones of the desktop banner. Renders nothing while active.
 */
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
