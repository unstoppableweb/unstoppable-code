'use client';

import type { ProjectRepositoryReviewOutcome } from '../../worktree-discard/useProjectRepositoryReview';
import {
  SearchEmptyState,
  TextLink,
  SidebarChatsSectionMenuItems,
  SidebarProjectVisibilityMenuItems,
  SidebarSortMenuItems,
  type SidebarProjectVisibilityOption,
} from '@canopy/ui-shared/components';
import {
  ControlButton,
  Dot,
  SidebarProjectsReturn,
} from '@canopy/ui-shared/components';
import {
  RECOMMENDED_CONNECTORS_DOT_LABEL,
  recommendedConnectorsCueLabel,
  recommendedConnectorsToConnect,
  useRecommendedConnectorCues,
} from '../../capability/recommended-connector-cues';
import {
  SidebarAutoDeleteProvider,
  SidebarAutoDeleteNotice,
  useSidebarAutoDeleteArmed,
  useSidebarAutoDeleteMenu,
} from './SidebarAutoDelete';

import {
  Surface,
  Stack,
  ListRow,
  workspaceChildUnitLabel,
} from '@canopy/ui-shared/components';
import { DEFAULT_SIDEBAR_WIDTH_PX } from '@canopy/protocol';
import { DEFAULT_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import {
  makeArchiveSchedulesYoursThenRecheck,
  type ArchiveScheduleImpact,
  type ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  recordSurfacedError,
  useSidebarHeaderRest,
} from '@canopy/ui-shared/lib';
import {
  createSidebarSectionsStore,
  isSidebarProjectHidden,
  offerLifecycleJournalQuarantine,
  offerProjectDeletionDiscard,
  sidebarProjectCollapseKey,
  sidebarSectionCollapseKey,
  useOptionalCanopyClient,
  useSidebarSections,
  visibleSidebarSections,
  type SidebarSectionId,
  type SidebarSectionsHost,
  type SidebarSectionsStore,
} from '@canopy/app-state';

import {
  CHAT_UNIT_LABEL_PLURAL,
  WORKSPACE_LABEL_PLURAL,
  defaultCoworkWorkspaceIdForContext,
} from '@canopy/protocol/ui-labels';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import type {
  CanopyCapabilities,
  CanopyClient,
  WorkspaceCreateResult,
  WorktreeCreateOptions,
  WorktreeCreateResult,
} from '@canopy/app-core';
import type {
  RemoteControlRowBackend,
  RemoteControlWorkspaceCreatePayload,
} from '@canopy/protocol/remote-control/shell';
import {
  DEFAULT_SIDEBAR_NAV_LAYOUT,
  splitSidebarNavLayout,
  type SidebarNavLayout,
} from '@canopy/protocol/sidebar';
import {
  ConfirmDialog,
  TitlebarIconButton,
  PipelinePickerDialog,
  SyncedInventoryPausedNotice,
  WorkspaceIconDisclosureSwap,
  ProjectAvatarBadge,
  type SpaceNotificationMenuChoice,
  type SpaceNotificationMenuState,
  type WorktreeMenuItem,
  type WorktreeSetupPhase,
  DeferredWorkspaceSettingsDialog,
  type WorkspaceSettingsDangerCopy,
  WorktreeActionsMenu,
  worktreeActionsMenuButtonCount,
  type WorktreeDirectAction,
  WorktreeInfoDialog,
  isSpaceNotificationMuted,
  type PipelineStatusPopoverEntry,
  type TerminalPopoverRow,
  type WorkspaceSectionHeaderContextAction,
} from '@canopy/ui-shared/components';
import { SidebarMoreControl } from '@canopy/ui-shared';
import {
  RailSectionHeader,
  SidebarSelectionHeaderActions,
  SidebarSelectionToolbar,
  MenuItem,
  MenuItemIcon,
  MenuLinkItem,
  MenuDivider,
  SearchField,
  sidebarNavIconClassName,
  sidebarNavIconItemClassName,
  sidebarNavItemClassName,
  SidebarNavRow,
  Tooltip,
  useMenuRowStyle,
  useIsMobile,
  ArchiveScheduleConfirmDialog,
  ArchiveScheduleWarning,
  archiveMakeYoursProblemMessage,
} from '@canopy/ui-shared/components';
import {
  ArchiveBoxIcon,
  ArchiveIcon,
  DownloadIcon,
  ListChecks,
  EditBigIcon,
  PinFilledIcon,
  PinIcon,
  SearchIcon,
  SettingsIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useIsWorktreeArchiving } from '../../worktree-discard/archiving-worktrees';
import { opensAnchorInPlace, routeAnchorClick } from './sidebar-anchor';
import {
  getSidebarNavItemDefs,
  type SidebarNavItemDef,
  type SidebarNavItemKey,
} from './sidebar-nav-items';
import { CreateWorkspaceDialog } from './CreateWorkspaceDialog';
import { SidebarPipelineStatusPopover } from './SidebarPipelineStatusPopover';
import { SidebarTerminalStatusPopover } from './SidebarTerminalStatusPopover';
import { SortableWorkspacesSidebar } from './SortableWorkspacesSidebar';
import {
  SidebarChatsSkeleton,
  SidebarProjectsSkeleton,
} from './SidebarProjectsSkeleton';
import { newWorktreeIdsAfterSnapshot } from './workspace-sections-model';
import {
  hasHoistedPinnedStandaloneChats,
  StandaloneChatsSidebarSection,
  standaloneChatsForWorkspace,
} from './StandaloneChatsSidebarSection';
import type {
  WorkEntryNotificationHandlers,
  StandaloneChatsSidebarChat,
  StandaloneChatsSidebarSectionProps,
  StandaloneChatsSidebarRowsState,
  StandaloneChatsSidebarSnapshot,
} from './StandaloneChatsSidebarSection';
import {
  applySidebarNavigationMask,
  PROJECTS_HEADER_SELECTOR,
  RAIL_SECTION_HEADER_PADDING_RIGHT,
  shouldShowProjectsPin,
  sidebarPinnedChatsContextKey,
  sidebarNavigationMaskStops,
  SIDEBAR_FOOTER_CALLOUT_HOST_SELECTOR,
  SIDEBAR_ROOT_SELECTOR,
  SIDEBAR_VIEWPORT_ATTR,
  SIDEBAR_VIEWPORT_SELECTOR,
  SidebarChrome,
  STICKY_WORKSPACE_SLOT_SELECTOR,
  SHARED_WITH_YOU_SECTION_LABEL,
  SidebarListMemoryContext,
  canDragSidebarRow,
  resolveSidebarSortMode,
  sidebarSectionsListMemory,
} from './sidebar';
import { createPortal } from 'react-dom';
import {
  deriveWorktreeMenuItems,
  foldWorktreeMenuIntoMore,
  foldWorktreeNotificationsIntoSubmenu,
  isSplitPrEligible,
  type SplitPrEligibilityInputs,
  worktreeArchiveBlockedReason,
} from './worktree-menu-items';
import { projectDeletionWarning } from '@canopy/ui-shared/lib/project-deletion-discard-copy';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  useOrchestratorName,
  useOrchestratorNameMask,
} from '../../orchestrator/OrchestratorName';
import {
  isSidebarActivityAvailable,
  withSidebarActivitySpaceMute,
  type SidebarActivityHost,
} from './sidebar-activity-host';
import { SidebarActivityModeSwitch } from './SidebarActivityModeView';
import { IGNORED_FILES_NOTICE } from './worktree-removal-labels';
import { SidebarContextHeader } from './sidebar/SidebarContextHeader';
import type {
  GetWorktreeBatchRemovalFacts,
  RemoveWorktreeInBatch,
  SidebarBatchRemovalUiState,
  WorktreeBatchRemovalUiState,
} from './sidebar/use-sidebar-batch-removal';
import {
  useSidebarWorkEntryBulk,
  type GetWorkEntryBatchRemovalFacts,
  type GetWorkEntryBulkState,
  type RemoveWorkEntryInBatch,
  type WorkEntryMultiSelectBinding,
} from './sidebar/use-sidebar-work-entry-bulk';
import { withSelectionGroupItems } from './sidebar-selection-menu-items';
import { SidebarActivityModeToggle } from './SidebarActivityModeToggle';
import {
  useSidebarWorktreeBulk,
  worktreeBulkRowMenu,
} from './sidebar/use-sidebar-worktree-bulk';
import {
  useSidebarBulk,
  useSidebarSelectionRows,
  type SidebarRowMultiSelect,
} from './sidebar/use-sidebar-bulk';
import { useArchiveScheduleImpact } from './sidebar/use-archive-schedule-impact';

export const CHATS_SECTION_VISIBLE_ENTRIES = 5;

import type {
  UseWorktreeRowOverrides,
  WorkspaceBranchGrouping,
  WorkspaceContextMenuSlotContext,
  WorkspaceHeaderEmphasis,
  WorkspacesSidebarSectionsProps,
  WorktreeActionsSlot,
  WorktreeRowSlotContext,
} from './WorkspacesSidebarSections';
import type { SidebarWorkspace, SnapshotWorktree } from './worktree-status';
import {
  publishSidebarMoreWorkspaces,
  registerSidebarHiddenWorktreeHandler,
  type SidebarHiddenWorktreeAbilities,
  type SidebarHiddenWorktreeEntry,
  type SidebarHiddenWorktreeRequest,
  type SidebarMoreWorkspace,
} from './sidebar-more-bridge';
import {
  compareWorkspaces,
  sidebarRowLabel,
  workspaceLayout,
} from './worktree-status';
import {
  derivePrBadgeStatus,
  hasAllKnownPrsMerged,
  workspaceColor,
  workspaceKind,
} from './sidebar-model';
import {
  isWorktreeDone,
  snapshotWorkspaceMatchesContext,
  worktreeRowKey,
  type SidebarProjectOrdering,
  type WorkspaceSectionsSnapshot,
} from './workspace-sections-model';
import {
  filterSidebarChatSearchResults,
  type SidebarChatSearchResult,
} from './sidebar-chat-search-model';
import { activateSidebarNavItem } from './sidebar/sidebar-nav-activation';

export type SidebarSelection =
  | { readonly kind: 'workspace'; readonly workspaceLocalId: string }
  | {
      readonly kind: 'worktree';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
    }
  | { readonly kind: 'standalone-chat'; readonly standaloneChatId: string }
  | null;

export interface SidebarPipelineEntry {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
}

export interface SidebarSurfaceSnapshot extends StandaloneChatsSidebarSnapshot {
  readonly workspaces: readonly SidebarWorkspace[];
  readonly worktrees: readonly SnapshotWorktree[];
  readonly chatSummaries?: WorkspaceSectionsSnapshot['chatSummaries'];
}

type WorktreeTestId =
  | string
  | ((workspaceLocalId: string, worktreeLocalId: string) => string);

export interface SidebarSurfaceTestIds {
  readonly root?: string;
  readonly scroll?: string;
  readonly loading?: string;
  readonly workspaceList?: string;
  readonly workspaceSection?: string | ((workspaceLocalId: string) => string);
  readonly workspaceHeader?: (workspaceLocalId: string) => string;
  readonly workspaceToggle?: (
    workspaceLocalId: string,
    workspaceType: string,
  ) => string;
  readonly workspaceSortableHeader?: (workspaceLocalId: string) => string;
  readonly workspaceOptionsButton?: string;
  readonly workspaceContextMenu?: string;
  readonly workspaceEmpty?: (workspaceLocalId: string) => string;
  readonly workspacesSection?: string;
  readonly workspacesSectionToggle?: string;
  readonly chatsSection?: string;
  readonly chatsSectionToggle?: string;
  readonly chatsSectionSettings?: string;
  readonly chatsSectionMenu?: string;
  readonly chatsSectionMenuContent?: string;
  readonly chatsSectionShowAll?: string;
  readonly chatsSectionCreateChat?: string;
  readonly chatsSectionContent?: string;
  readonly worktreeRow?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => string;
  readonly hiddenWorkspacesToggle?: string;
  readonly hiddenWorktreesToggle?: (workspaceLocalId: string) => string;
  readonly hiddenWorktreesSection?: string;
  readonly addWorkspace?: string;
  readonly workspacesSectionMenu?: string;
  readonly workspacesSectionMenuContent?: string;
  readonly createWorkspaceDialog?: string;
  readonly worktreeActionsMenuButton?: WorktreeTestId;
  readonly worktreeActionsMenu?: WorktreeTestId;
  readonly worktreeActionSetLabel?: WorktreeTestId;
  readonly worktreeActionBranchInfo?: WorktreeTestId;
  readonly worktreeActionLaunch?: WorktreeTestId;
  readonly worktreeActionDispatchPipeline?: WorktreeTestId;
  readonly worktreeActionSplitPr?: WorktreeTestId;
  readonly worktreeActionAddRepository?: WorktreeTestId;
  readonly worktreeActionCreateBranch?: WorktreeTestId;
  readonly worktreeActionToggleHidden?: WorktreeTestId;
  readonly worktreeActionTogglePin?: WorktreeTestId;
  readonly worktreeActionMoveToOrganization?: WorktreeTestId;
  readonly worktreeActionShare?: WorktreeTestId;
  readonly worktreeActionGrouping?: WorktreeTestId;
  readonly worktreeRemoval?: WorktreeTestId;
  readonly worktreeDeletion?: WorktreeTestId;
  readonly worktreeDirectRemoval?: WorktreeTestId;
  readonly worktreeDirectShow?: WorktreeTestId;
  readonly worktreeNotifications?: WorktreeTestId;
  readonly worktreeRemovalConfirm?: WorktreeTestId;
  readonly worktreeBatchRemovalDialog?: string;
  readonly workEntryBatchRemovalDialog?: string;
  readonly workspaceRemovalConfirm?: string;
  readonly coworkWorkspace?: (workspaceLocalId: string) => string;
  readonly standaloneChatList?: string;
  readonly standaloneChatFolderToggle?: string;
  readonly standaloneChatRow?: (chatLocalId: string) => string;
}

export interface SidebarChatSearchHost {
  readonly candidates: readonly SidebarChatSearchResult[];
  readonly hydrating?: boolean;
  readonly onSelectResult: (result: SidebarChatSearchResult) => void;
}

export interface SidebarNavItemAction {
  readonly href?: string;
  readonly onSelect?: () => void;
  readonly active?: boolean;
  readonly onReturnToRoot?: (attention: boolean) => void;
}

export interface SidebarSurfaceProps {
  readonly variant: 'rail' | 'drawer';
  readonly pointer?: 'fine' | 'coarse';
  readonly snapshot: SidebarSurfaceSnapshot;
  readonly workspaceSnapshotVersion?: object;
  readonly selection: SidebarSelection;
  readonly projectListRetainedWorkspaceIds?: readonly (
    | string
    | null
    | undefined
  )[];
  readonly capabilities: CanopyCapabilities;
  readonly capabilitiesFor?: (localId: string) => CanopyCapabilities;
  readonly dataOwnerId?: string;
  readonly contentState: 'waiting' | 'loading' | 'empty' | 'ready';
  readonly loadingChatsSection?: boolean;
  readonly chatsSectionRowsLoading?: boolean;
  readonly chrome?: 'full' | 'navigation-only';
  readonly onSelect: (selection: SidebarSelection) => void;
  readonly onCreateTask?: () => void;
  readonly createTaskTooltip?: string;
  readonly createTaskActive?: boolean;
  readonly onCreateWorkspace?: (
    payload: RemoteControlWorkspaceCreatePayload,
  ) => Promise<WorkspaceCreateResult>;
  readonly renderProjectCreationMenuItems?: (close: () => void) => ReactNode;
  readonly onOpenCreateWorkspaceOverride?: (
    anchor: HTMLButtonElement,
  ) => boolean;
  readonly onCreateWorktree?: (
    workspaceLocalId: string,
    sidebarItemGroupId?: string,
    options?: WorktreeCreateOptions,
  ) => Promise<WorktreeCreateResult | undefined> | undefined;
  readonly itemGroupCommandsFor?: WorkspacesSidebarSectionsProps['itemGroupCommandsFor'];
  readonly pairedItemGroupCommandsFor?: WorkspacesSidebarSectionsProps['pairedItemGroupCommandsFor'];
  readonly onCreateStandaloneGroupItem?: (
    workspaceLocalId: string,
    groupId: string,
  ) => void;
  readonly onGroupError?: (workspaceLocalId: string, error: unknown) => void;
  readonly onArchiveStandaloneChat?: (
    chat: StandaloneChatsSidebarChat & { readonly projectLocalId: string },
  ) => void | Promise<void>;
  readonly standaloneChatArchiveErrorFor?: StandaloneChatsSidebarSectionProps['archiveErrorFor'];
  readonly onCreateBranchWorktree?: (
    workspaceLocalId: string,
    baseWorktreeLocalId: string,
  ) => void;
  readonly onShowWorktreeDebugInfo?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly onArchiveWorktree?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    mode?: 'archive' | 'delete',
  ) => void | Promise<void>;
  readonly removalFailedMessage?: string;
  readonly onRemoveWorktreeInBatch?: RemoveWorktreeInBatch;
  readonly archiveScheduleImpact?: CanopyClient['archiveScheduleImpact'];
  readonly getWorktreeBatchRemovalFacts?: GetWorktreeBatchRemovalFacts;
  readonly worktreeBatchBranchChoice?: boolean;
  readonly onWorktreeBatchRemovalStateChange?: (
    state: WorktreeBatchRemovalUiState | null,
  ) => void;
  readonly onRemoveWorkEntryInBatch?: RemoveWorkEntryInBatch;
  readonly getWorkEntryBatchRemovalFacts?: GetWorkEntryBatchRemovalFacts;
  readonly getWorkEntryBulkState?: GetWorkEntryBulkState;
  readonly onSetWorkEntryPinned?: (
    workspaceLocalId: string,
    workEntryId: string,
    pinned: boolean,
  ) => Promise<void>;
  readonly onSetWorkEntryStatus?: (
    workspaceLocalId: string,
    workEntryId: string,
    status: 'active' | 'done',
  ) => Promise<void>;
  readonly workEntryRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  readonly onWorkEntryBatchRemovalStateChange?: (
    state: SidebarBatchRemovalUiState | null,
  ) => void;
  readonly getWorktreeNotificationSettings?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => SpaceNotificationMenuState | undefined;
  readonly onWorktreeNotificationSettingsRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly onSetWorktreeNotificationLevel?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    choice: SpaceNotificationMenuChoice,
  ) => void;
  readonly onDeleteWorkspace?: (
    workspaceLocalId: string,
    mode?: 'archive' | 'delete',
  ) => Promise<void>;
  readonly onReviewProjectDeletion?: (project: {
    readonly workspaceId: string;
    readonly projectName: string;
    readonly afterFailedDelete: boolean;
  }) => Promise<ProjectRepositoryReviewOutcome>;
  readonly onCancelProjectDeletionReview?: () => void;
  readonly onOpenAppAdvisor?: () => void;
  readonly appAdvisorActive?: boolean;
  readonly navItemActions?: Partial<
    Record<SidebarNavItemKey, SidebarNavItemAction>
  >;
  readonly onNavigateHref?: (href: string) => void;
  readonly currentDestination?: {
    readonly label: string;
    readonly icon?: ReactNode;
    readonly href?: string;
    readonly testId?: string;
  };
  readonly navLayout?: SidebarNavLayout;
  readonly onOpenWorkspaceSettingsOverride?: (
    workspaceLocalId: string,
    initialTab?: string,
  ) => boolean;
  readonly onConfirmWorktreeRemovalOverride?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    label: string,
    mode: 'archive' | 'delete' | undefined,
  ) => boolean;
  readonly onBranchInfoRequestedOverride?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly onSetLabelRequestedOverride?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly onUpdateWorktree?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    patch: {
      label?: string | null;
      hidden?: boolean;
      pinned?: boolean;
    },
  ) => void;
  readonly branchGroupingEnabled?: boolean;
  readonly getBranchGrouping?: (
    workspace: SidebarSurfaceSnapshot['workspaces'][number],
  ) => WorkspaceBranchGrouping | undefined;
  readonly onSetBranchGroupingOverride?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    override: 'group' | 'ungroup',
  ) => void | Promise<void>;
  readonly onReorderWorkspaces?: (activeId: string, overId: string) => void;
  readonly onReorderWorktrees?: (
    workspaceLocalId: string,
    activeId: string,
    overId: string,
  ) => void;
  readonly onLaunchWorktree?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly onStopRunningScripts?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly getSplitPrEligibilityInputs?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => SplitPrEligibilityInputs;
  readonly getSplitPrBlockers?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => readonly string[];
  readonly onSplitPrRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly isAddRepositoryAvailable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly isAddRepositoryResumable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly hasActiveWorktreeSession?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly isDirectRemovalAvailable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly renderWorkspaceContextMenuItems?: (
    context: WorkspaceContextMenuSlotContext,
  ) => ReactNode;
  readonly isWorkspaceContextMenuAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  readonly getWorkspaceHeaderEmphasis?: (
    workspaceLocalId: string,
  ) => WorkspaceHeaderEmphasis | undefined;
  readonly isWorkspacePinned?: (workspaceLocalId: string) => boolean;
  readonly getWorktreeExtraMenuItems?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => readonly WorktreeMenuItem[];
  readonly getWorktreeSetupPhase?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => WorktreeSetupPhase | undefined;
  readonly isWorktreeRemovalInProgress?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly isWorktreeListed?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly onMoveWorkspaceToOrganizationRequested?: (
    workspaceLocalId: string,
  ) => void;
  readonly onShareWorktreeRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly isWorkspaceMoveToOrganizationAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  readonly onAddRepositoryRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly onDispatchPipeline?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    pipelineLocalId: string,
  ) => void | Promise<void>;
  readonly onDispatchPipelineRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly getPipelineEntries?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => readonly SidebarPipelineEntry[];
  readonly getPipelineSyncPause?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => { readonly deviceName: string | null } | null;
  readonly isLaunchAvailable?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  readonly onWorktreeMenuOpened?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly isLaunchRunning?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  readonly hasRunningScripts?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  readonly getPipelinePopoverEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => PipelineStatusPopoverEntry[];
  readonly subscribePipelinePopoverEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
    onChange: () => void,
  ) => () => void;
  readonly onPipelineBadgeClick?: () => void;
  readonly useWorktreeRowOverrides?: UseWorktreeRowOverrides;
  readonly getTerminalPopoverRows?: (
    worktreeLocalId: string,
  ) => TerminalPopoverRow[];
  readonly subscribeTerminalPopoverRows?: (
    worktreeLocalId: string,
    onChange: () => void,
  ) => () => void;
  readonly onLoadClaudeMd?: (
    workspaceLocalId: string,
  ) => Promise<string | null>;
  readonly onSaveClaudeMd?: (
    workspaceLocalId: string,
    content: string,
  ) => Promise<void>;
  readonly onUpdateWorkspace?: (
    workspaceLocalId: string,
    patch: { name?: string; color?: string },
  ) => Promise<void>;
  readonly workspaceDangerCopy?: (
    workspaceLocalId: string,
  ) => WorkspaceSettingsDangerCopy | undefined;
  readonly onLoadScripts?: (
    workspaceLocalId: string,
  ) => Promise<Record<string, string> | null>;
  readonly onSaveScripts?: (
    workspaceLocalId: string,
    commands: Record<string, string>,
  ) => Promise<void>;
  readonly onSaveWorkspaceArchiveRetention?: (
    workspaceLocalId: string,
    archiveRetentionDays: number,
  ) => Promise<void>;
  readonly renderWorkspaceRepositoriesAccessory?: (
    workspaceLocalId: string,
    onClose: () => void,
    onOpenDestination: (workspaceLocalId: string) => Promise<void>,
  ) => ReactNode;
  readonly renderWorkspaceScriptsAccessory?: (
    workspaceLocalId: string,
  ) => ReactNode;
  readonly sections?: SidebarSectionsStore;
  readonly projectRecencyMs?: (workspaceLocalId: string) => number | undefined;
  readonly isProjectPinned?: (workspaceLocalId: string) => boolean;
  readonly onImportSession?: (workspaceLocalId: string) => void;
  readonly onShareChatsTemplate?: (workspaceLocalId: string) => void;
  readonly workspaceNameTogglesCollapse?: boolean;
  readonly renderProjectsBand?: (header: ReactNode) => ReactNode;
  readonly onWorkspaceCollapsedChange?: (
    workspaceLocalId: string,
    collapsed: boolean,
  ) => void;
  readonly isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  readonly sharedWorkspaceIds?: ReadonlySet<string>;
  readonly sharedWithMeNotices?: ReactNode;
  readonly hiddenWorktreeIds?: ReadonlySet<string>;
  readonly transformWorktreeMenuItems?: (
    context: WorktreeRowSlotContext,
    items: readonly WorktreeMenuItem[],
  ) => readonly WorktreeMenuItem[];
  readonly renderWorktreeStatus?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly renderWorktreeIdSlot?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly deriveWorktreeRowLabel?: WorkspacesSidebarSectionsProps['deriveWorktreeRowLabel'];
  readonly listFooter?: ReactNode;
  readonly sharedWithYouSection?: ReactNode;
  readonly footerCallout?: ReactNode;
  readonly visibleWorkspaceIds?: ReadonlySet<string>;
  readonly context?: WorkspacesSidebarSectionsProps['context'];
  readonly renderContextEmptyState?: (state: {
    readonly chatsListed: boolean;
  }) => ReactNode;
  readonly additionalRows?: WorkspacesSidebarSectionsProps['additionalRows'];
  readonly pendingProjects?: WorkspacesSidebarSectionsProps['pendingProjects'];
  readonly unavailableProjects?: WorkspacesSidebarSectionsProps['unavailableProjects'];
  readonly additionalProjects?: WorkspacesSidebarSectionsProps['additionalProjects'];
  readonly linkedPersonalWorkspaceIds?: WorkspacesSidebarSectionsProps['linkedPersonalWorkspaceIds'];
  readonly onWorktreeIntent?: WorkspacesSidebarSectionsProps['onWorktreeIntent'];
  readonly onWorktreeRowElement?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    element: HTMLDivElement | null,
  ) => void;
  readonly pendingRevealTarget?: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null;
  readonly renderCoworkWorkspace?: WorkspacesSidebarSectionsProps['renderCoworkWorkspace'];
  readonly renderChatsSectionRows?: (
    state: StandaloneChatsSidebarRowsState,
  ) => ReactNode;
  readonly chatsSectionHasSelectedRow?: boolean;
  readonly chatsSectionEmpty?: boolean;
  readonly chatsSectionPending?: boolean;

  readonly chatsRowStatusPlacement?: 'trailing' | 'leading';
  readonly hideWorkspaceCounts?: boolean;
  readonly worktreeRowGap?: 'hairline';
  readonly compactWorktreeHoverActions?: boolean;
  readonly worktreeHoverPreview?: boolean;
  readonly sentenceCaseMenuLabels?: boolean;
  readonly onRenderedWorktreeKeysChange?: (
    worktreeKeys: ReadonlySet<string>,
  ) => void;
  readonly addWorkspaceRevealed?: boolean;
  readonly addWorkspaceButtonDataAttrs?: Record<`data-${string}`, string>;
  readonly onCreateChatsSectionChat?: () => void;
  readonly scrollOwner?: 'surface' | 'host';
  readonly worktreeRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  readonly renderArchivedSection?: WorkspacesSidebarSectionsProps['renderArchivedSection'];
  readonly renderCoworkArchivedSection?: (workspaceId: string) => ReactNode;
  readonly hiddenWorktreesPlacement?: WorkspacesSidebarSectionsProps['hiddenWorktreesPlacement'];
  readonly archivedCount?: WorkspacesSidebarSectionsProps['archivedCount'];
  readonly footer?: ReactNode;
  readonly emptyProjectsSlot?: ReactNode;
  readonly projectsUnavailable?: boolean;
  readonly botsSection?: ReactNode;
  readonly onCustomizeSidebar?: () => void;
  readonly chatSearch?: SidebarChatSearchHost;
  readonly activity?: SidebarActivityHost;
  readonly activityToggleInHeader?: boolean;
  readonly activityToggleInContextRow?: boolean;
  readonly headerSlot?: ReactNode;
  readonly contextRowSlot?: ReactNode;
  readonly chatSearchPresentation?: 'row' | 'header-icon' | 'nav-row';
  readonly workspacesSectionCollapsible?: boolean;
  readonly rowPresentation?: WorkspacesSidebarSectionsProps['rowPresentation'];
  readonly worktreeDiffStatsStyle?: 'short' | 'complete';
  readonly testIds?: SidebarSurfaceTestIds;
}

export async function applyBranchGroupingOverrides(
  ids: readonly string[],
  override: 'group' | 'ungroup',
  apply: (id: string, override: 'group' | 'ungroup') => void | Promise<void>,
): Promise<void> {
  const ordered = override === 'ungroup' ? [...ids].reverse() : ids;
  for (const id of ordered) {
    await apply(id, override);
  }
}

const NAV_ICON_SIZE = 16;

const NAV_ITEM_DEFS = getSidebarNavItemDefs(NAV_ICON_SIZE);

function savedChangesRemovalMessage(
  mode: 'archive' | 'delete' | undefined,
  retentionDays: number,
): string {
  const fallback = "If they can't be saved, you choose what happens.";
  if (mode === 'delete') {
    const kept = `${retentionDays} ${retentionDays === 1 ? 'day' : 'days'}`;
    return `It's archived first, with its changes saved. ${fallback} Deleted worktrees are kept for ${kept}, then removed. You can restore it from Archived and deleted.`;
  }
  const saved = `Its changes are saved before it stops. ${fallback}`;
  return mode === 'archive'
    ? `${saved} Archived worktrees are kept until you delete them.`
    : saved;
}

function navItemDef(key: string): SidebarNavItemDef | undefined {
  return Object.entries(NAV_ITEM_DEFS).find(([defKey]) => defKey === key)?.[1];
}

interface WorktreeRemovalConfirmTarget {
  readonly label: string;
  readonly subject: 'worktree' | 'session';
  readonly mode?: 'archive' | 'delete';
  readonly backend?: RemoteControlRowBackend;
  readonly presentation: 'archive' | 'delete';
  readonly copy?: 'saved-changes';
}

function worktreeRemovalConfirmCopy(
  target: WorktreeRemovalConfirmTarget,
  retentionDays: number,
  remoteRetentionWindow: string,
): { title: ReactNode; message: string; confirmLabel: string } {
  const removal = target.mode ?? target.presentation;
  const verb = removal === 'archive' ? 'Archive' : 'Delete';
  const chatLike = target.backend === 'cloud';
  const noun = chatLike ? 'chat' : target.subject;
  const label = target.label.trim();
  const title =
    label === '' ? (
      `${verb} ${noun}?`
    ) : (
      <>
        {chatLike ? verb : `${verb} ${noun}`} “
        <span className={REPLAY_MASK_CLASS}>{label}</span>”?
      </>
    );
  const kept = `${retentionDays} ${retentionDays === 1 ? 'day' : 'days'}`;
  const ignoredFiles =
    target.subject === 'worktree' && !chatLike
      ? ` ${IGNORED_FILES_NOTICE}`
      : '';
  let message: string;
  if (target.copy === 'saved-changes') {
    message = savedChangesRemovalMessage(target.mode, retentionDays);
  } else if (target.mode === 'archive') {
    message =
      target.backend === 'cloud'
        ? 'Archived chats are kept until you delete them.'
        : `This removes the active checkout. Archived worktrees are kept until you delete them. Restore it from the desktop app.${ignoredFiles}`;
  } else if (target.mode === 'delete') {
    message =
      target.backend === 'cloud'
        ? `Deleted chats are kept for ${kept}, then removed. You can restore it from Archived and deleted.`
        : `This removes the active checkout. Deleted worktrees are kept for ${remoteRetentionWindow}, then removed. If its folder is missing, only its chats, plans and attachments are kept. Restore it from the desktop app.${ignoredFiles}`;
  } else if (removal === 'archive') {
    message =
      target.subject === 'session'
        ? 'This removes the session from the sidebar while keeping its chat history.'
        : `This removes the worktree from disk while keeping its chats and eligible workflow history.${ignoredFiles}`;
  } else {
    message = 'This removes the worktree and its checkout and can’t be undone.';
  }
  return { title, message, confirmLabel: `${verb} ${noun}` };
}

function sidebarNavRegions(
  layout: SidebarNavLayout | undefined,
  actions: SidebarSurfaceProps['navItemActions'],
  slots?: number,
  moreAlwaysShown = false,
): { mainNav: string[]; more: string[] } {
  const regions = splitSidebarNavLayout(layout ?? DEFAULT_SIDEBAR_NAV_LAYOUT);
  const mainNav = regions.mainNav.filter((key) => isServed(actions, key));
  const more = regions.more.filter((key) => isServed(actions, key));
  if (
    slots === undefined ||
    mainNav.length + (more.length > 0 || moreAlwaysShown ? 1 : 0) <= slots
  ) {
    return { mainNav, more };
  }
  const keepMainNav = Math.max(slots - 1, 0);
  const kept = new Set(mainNav.slice(0, keepMainNav));
  const isActive = (key: string): boolean =>
    navActionFor(actions, key)?.active === true;
  if (!mainNav.some((key) => kept.has(key) && isActive(key))) {
    const promoted = mainNav.find(isActive);
    const displaced = mainNav[keepMainNav - 1];
    if (promoted !== undefined && displaced !== undefined) {
      kept.delete(displaced);
      kept.add(promoted);
    }
  }
  return {
    mainNav: mainNav.filter((key) => kept.has(key)),
    more: [...mainNav.filter((key) => !kept.has(key)), ...more],
  };
}

function scrollingNavEnd(nav: HTMLElement | null): number {
  return nav === null ? 0 : nav.offsetTop + nav.offsetHeight;
}

const NARROW_NAV_STRIP_SLOTS = 5;

function isServedAction(action: SidebarNavItemAction): boolean {
  return action.href !== undefined || !!action.onSelect;
}

function isServed(
  actions: SidebarSurfaceProps['navItemActions'],
  key: string,
): boolean {
  const action = navActionFor(actions, key);
  return action !== undefined && isServedAction(action);
}

function navActionFor(
  actions: SidebarSurfaceProps['navItemActions'],
  key: string,
): SidebarNavItemAction | undefined {
  if (!actions) return undefined;
  return Object.entries(actions).find(([entryKey]) => entryKey === key)?.[1];
}

export function scriptsForSave(
  initialScripts: Record<string, string>,
  scripts: Record<string, string>,
): Record<string, string> | undefined {
  const keys = new Set([
    ...Object.keys(initialScripts),
    ...Object.keys(scripts),
  ]);
  const normalized: Record<string, string> = {};
  let changed = false;
  keys.forEach((key) => {
    const nextValue = scripts[key] ?? '';
    normalized[key] = nextValue;
    if (nextValue !== (initialScripts[key] ?? '')) changed = true;
  });
  return changed ? normalized : undefined;
}

interface SidebarNavItemRowProps {
  readonly navKey: string;
  readonly action: SidebarNavItemAction | undefined;
  readonly touch: boolean;
  readonly compact?: boolean;
  readonly onNavigateHref?: (href: string) => void;
  readonly attention?: string;
}

function sidebarNavRowClassName(active: boolean, touch: boolean): string {
  return sidebarNavItemClassName(active, touch);
}

function sidebarNavItemPresentation(
  icon: ReactNode,
  label: string,
  active: boolean,
  touch: boolean,
  compact: boolean,
  attention?: string,
): { className: string; content: ReactNode; ariaLabel: string | undefined } {
  const dot =
    attention === undefined ? null : (
      <Dot
        tone="attention"
        label={RECOMMENDED_CONNECTORS_DOT_LABEL}
        className={compact ? 'absolute right-0.5 top-0.5' : 'ml-auto'}
        data-testid="sidebar-nav-attention"
      />
    );
  if (!compact) {
    return {
      className: sidebarNavRowClassName(active, touch),
      content: (
        <>
          <span className={sidebarNavIconClassName(active)}>{icon}</span>
          {label}
          {dot}
        </>
      ),
      ariaLabel: undefined,
    };
  }
  return {
    className: sidebarNavIconItemClassName(active),
    content: (
      <span className={`relative ${sidebarNavIconClassName(active)}`}>
        {icon}
        {dot}
      </span>
    ),
    ariaLabel:
      attention === undefined
        ? label
        : `${label}, ${RECOMMENDED_CONNECTORS_DOT_LABEL}`,
  };
}

function NavItemTooltip({
  label,
  compact,
  attention,
  children,
}: {
  readonly label: ReactNode;
  readonly compact: boolean;
  readonly attention?: string;
  readonly children: JSX.Element;
}): JSX.Element {
  if (compact)
    return attention === undefined ? (
      <Tooltip label={label}>{children}</Tooltip>
    ) : (
      <Tooltip label={label} description={attention} replayBlock>
        {children}
      </Tooltip>
    );
  return attention === undefined ? (
    children
  ) : (
    <Tooltip label={attention} placement="right" className="w-full" replayBlock>
      {children}
    </Tooltip>
  );
}

function SidebarCurrentDestinationRow({
  destination,
  touch,
  compact = false,
  onNavigateHref,
}: {
  readonly destination: NonNullable<SidebarSurfaceProps['currentDestination']>;
  readonly touch: boolean;
  readonly compact?: boolean;
  readonly onNavigateHref?: (href: string) => void;
}): JSX.Element {
  const iconOnly = compact && destination.icon !== undefined;
  const presentation = sidebarNavItemPresentation(
    destination.icon,
    destination.label,
    true,
    touch,
    iconOnly,
  );
  const className =
    compact && !iconOnly
      ? `${sidebarNavIconItemClassName(true)} w-auto min-w-0 px-2 text-s`
      : presentation.className;
  const content =
    compact && !iconOnly ? (
      <span className="truncate-fade">{destination.label}</span>
    ) : (
      presentation.content
    );
  const href = destination.href;
  if (href !== undefined) {
    return (
      <NavItemTooltip label={destination.label} compact={iconOnly}>
        <TextLink
          href={href}
          onClick={(event): void =>
            routeAnchorClick(event, href, onNavigateHref)
          }
          data-testid={destination.testId}
          aria-current="page"
          aria-label={presentation.ariaLabel}
          data-selected
          variant="sidebar-navigation"
          navigation={{
            selected: true,
            touch,
            layout: compact ? (iconOnly ? 'icon' : 'label') : 'row',
          }}
          target={undefined}
          rel={undefined}
        >
          {content}
        </TextLink>
      </NavItemTooltip>
    );
  }
  return (
    <NavItemTooltip label={destination.label} compact={iconOnly}>
      <div
        data-testid={destination.testId}
        aria-current="page"
        aria-label={presentation.ariaLabel}
        data-selected
        className={className}
      >
        {content}
      </div>
    </NavItemTooltip>
  );
}

function SidebarNavItemRow(props: SidebarNavItemRowProps): JSX.Element | null {
  const orchestratorName = useOrchestratorName();
  const orchestratorNameMask = useOrchestratorNameMask();
  if (props.navKey !== 'app-advisor' || orchestratorNameMask === '')
    return <LabeledSidebarNavItemRow {...props} />;
  return (
    <span className={`contents ${orchestratorNameMask}`}>
      <LabeledSidebarNavItemRow {...props} label={orchestratorName} />
    </span>
  );
}

function LabeledSidebarNavItemRow({
  navKey,
  label: givenLabel,
  action,
  touch,
  compact = false,
  onNavigateHref,
  attention,
}: SidebarNavItemRowProps & {
  readonly label?: string;
}): JSX.Element | null {
  const def = navItemDef(navKey);
  if (!def || !action) return null;
  const label = givenLabel ?? def.label;
  const tooltipLabel =
    givenLabel === undefined ? (
      def.label
    ) : (
      <span className={REPLAY_MASK_CLASS}>{givenLabel}</span>
    );
  const testId =
    navKey === 'app-advisor'
      ? 'remote-control-sidebar-advisor'
      : `remote-control-sidebar-nav-${navKey}`;
  const { content, ariaLabel } = sidebarNavItemPresentation(
    def.icon,
    label,
    action.active === true,
    touch,
    compact,
    attention,
  );
  const href = action.href;
  if (href !== undefined) {
    return (
      <NavItemTooltip
        label={tooltipLabel}
        compact={compact}
        attention={attention}
      >
        <TextLink
          href={href}
          onClick={(event): void => {
            activateSidebarNavItem(
              opensAnchorInPlace(event)
                ? action
                : { ...action, onReturnToRoot: undefined },
              attention !== undefined,
            );
            routeAnchorClick(event, href, onNavigateHref);
          }}
          data-testid={testId}
          aria-current={action.active ? 'page' : undefined}
          aria-label={ariaLabel}
          data-selected={action.active || undefined}
          variant="sidebar-navigation"
          navigation={{
            selected: action.active === true,
            touch,
            layout: compact ? 'icon' : 'row',
          }}
          target={undefined}
          rel={undefined}
        >
          {content}
        </TextLink>
      </NavItemTooltip>
    );
  }
  if (!compact) {
    return (
      <NavItemTooltip
        label={tooltipLabel}
        compact={false}
        attention={attention}
      >
        <SidebarNavRow
          icon={def.icon}
          touchTarget={touch ? 'always' : 'none'}
          selected={action.active}
          data-testid={testId}
          aria-current={action.active ? 'page' : undefined}
          data-selected={action.active || undefined}
          onClick={(): void =>
            activateSidebarNavItem(action, attention !== undefined)
          }
        >
          {label}
          {attention === undefined ? null : (
            <Dot
              tone="attention"
              label={RECOMMENDED_CONNECTORS_DOT_LABEL}
              className="ml-auto"
              data-testid="sidebar-nav-attention"
            />
          )}
        </SidebarNavRow>
      </NavItemTooltip>
    );
  }
  return (
    <NavItemTooltip
      label={tooltipLabel}
      compact={compact}
      attention={attention}
    >
      <ControlButton
        onClick={(): void =>
          activateSidebarNavItem(action, attention !== undefined)
        }
        data-testid={testId}
        aria-current={action.active ? 'page' : undefined}
        aria-label={ariaLabel}
        data-selected={action.active || undefined}
        presentation="sidebar-icon"
        appearance={{ selected: action.active }}
      >
        {content}
      </ControlButton>
    </NavItemTooltip>
  );
}

function MoreMenuAnchorRow({
  testId,
  href,
  icon,
  label,
  touch,
  onClick,
}: {
  readonly testId: string;
  readonly href: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly touch: boolean;
  readonly onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}): JSX.Element {
  const rowStyle = useMenuRowStyle();
  return (
    <MenuLinkItem
      role="menuitem"
      data-testid={testId}
      href={href}
      onClick={onClick}
      touchTarget={touch}
    >
      <MenuItemIcon
        tone={rowStyle.iconTone === 'tertiary' ? 'tertiary' : undefined}
      >
        {icon}
      </MenuItemIcon>
      {label}
    </MenuLinkItem>
  );
}

function MoreMenu({
  touch,
  compact = false,
  itemKeys,
  itemActions,
  onNavigateHref,
  onCustomize,
}: {
  readonly touch: boolean;
  readonly compact?: boolean;
  readonly itemKeys: readonly string[];
  readonly itemActions?: SidebarSurfaceProps['navItemActions'];
  readonly onNavigateHref?: (href: string) => void;
  readonly onCustomize?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <SidebarMoreControl
      open={open}
      onOpenChange={setOpen}
      triggerRef={triggerRef}
      triggerTestId="remote-control-more"
      menuTestId="remote-control-more-menu"
      compact={compact}
      touchTarget={touch ? 'always' : 'none'}
    >
      {itemKeys.map((key) => {
        const item = navItemDef(key);
        if (!item) return null;
        const action = navActionFor(itemActions, key);
        if (!action || !isServedAction(action)) return null;
        const href = action.href;
        if (href !== undefined) {
          return (
            <MoreMenuAnchorRow
              key={key}
              testId={`remote-control-more-item-${key}`}
              href={href}
              icon={item.icon}
              label={item.label}
              touch={touch}
              onClick={(event): void => {
                action.onSelect?.();
                routeAnchorClick(event, href, onNavigateHref);
                setOpen(false);
                if (event.defaultPrevented) {
                  triggerRef.current?.focus({ preventScroll: true });
                }
              }}
            />
          );
        }
        return (
          <MenuItem
            key={key}
            role="menuitem"
            data-testid={`remote-control-more-item-${key}`}
            onClick={(): void => action.onSelect?.()}
            touchTarget={touch}
          >
            <MenuItemIcon>{item.icon}</MenuItemIcon>
            {item.label}
          </MenuItem>
        );
      })}
      {onCustomize !== undefined && (
        <>
          {itemKeys.length > 0 && (
            <MenuDivider data-testid="remote-control-more-customize-divider" />
          )}
          <MenuItem
            role="menuitem"
            data-testid="remote-control-more-item-customize"
            aria-haspopup="dialog"
            onClick={onCustomize}
            touchTarget={touch}
          >
            <MenuItemIcon>
              <SettingsIcon />
            </MenuItemIcon>
            Customize sidebar
          </MenuItem>
        </>
      )}
    </SidebarMoreControl>
  );
}

function ProjectsEmptyStateMark({
  onChange,
}: {
  readonly onChange: (shown: boolean) => void;
}): null {
  useEffect(() => {
    onChange(true);
    return (): void => onChange(false);
  }, [onChange]);
  return null;
}

function withHostMenuItems(
  items: readonly WorktreeMenuItem[],
  extra: readonly WorktreeMenuItem[] | undefined,
): readonly WorktreeMenuItem[] {
  if (!extra || extra.length === 0) return items;
  const anchor = items.findIndex((item) => item.key === 'branch-info');
  if (anchor === -1) return [...items, ...extra];
  return [...items.slice(0, anchor + 1), ...extra, ...items.slice(anchor + 1)];
}

function withWorkEntrySelectability(
  base: SidebarRowMultiSelect,
  isSelectableRef: { readonly current: (workspaceLocalId: string) => boolean },
): WorkEntryMultiSelectBinding {
  return {
    ...base,
    isSelectable: (workspace) => isSelectableRef.current(workspace),
  };
}

const IN_MEMORY_SECTIONS_HOST: SidebarSectionsHost = {
  save: () => Promise.resolve(),
};

export function SidebarSurface(props: SidebarSurfaceProps): JSX.Element {
  const [ownSections] = useState(() =>
    createSidebarSectionsStore(IN_MEMORY_SECTIONS_HOST),
  );
  const sections = props.sections ?? ownSections;
  const listMemory = useMemo(
    () =>
      props.sections === undefined
        ? null
        : sidebarSectionsListMemory(props.sections),
    [props.sections],
  );
  const content = <SidebarSurfaceContent {...props} sections={sections} />;
  return (
    <SidebarAutoDeleteProvider
      retentionDaysFor={props.worktreeRetentionDaysFor}
    >
      {listMemory === null ? (
        content
      ) : (
        <SidebarListMemoryContext.Provider value={listMemory}>
          {content}
        </SidebarListMemoryContext.Provider>
      )}
    </SidebarAutoDeleteProvider>
  );
}

function SidebarSurfaceContent(
  props: SidebarSurfaceProps & { readonly sections: SidebarSectionsStore },
): JSX.Element {
  const sectionsStore = props.sections;
  const sectionPrefs = useSidebarSections(
    sectionsStore,
    (state) => state.rendered,
  );
  const shownSections = visibleSidebarSections(sectionPrefs.layout);
  const autoDelete = useSidebarAutoDeleteMenu();
  const isAutoDeleteArmed = useSidebarAutoDeleteArmed();
  const {
    variant,
    snapshot,
    selection,
    capabilities,
    contentState,
    onSelect,
    testIds,
  } = props;
  const collapsedChoices = sectionPrefs.collapsed;
  const visibilityChoices = sectionPrefs.projectVisibility;
  const collapsedSnapshot = useMemo((): SidebarSurfaceSnapshot => {
    let changed = false;
    const workspaces = snapshot.workspaces.map((workspace) => {
      const collapsed =
        collapsedChoices[sidebarProjectCollapseKey(workspace.localId)] ??
        workspace.collapsed === true;
      const hidden = isSidebarProjectHidden(
        { projectVisibility: visibilityChoices },
        workspace,
      );
      if (
        (workspace.collapsed === true) === collapsed &&
        (workspace.hidden === true) === hidden
      )
        return workspace;
      changed = true;
      return { ...workspace, collapsed, hidden };
    });
    return changed ? { ...snapshot, workspaces } : snapshot;
  }, [snapshot, collapsedChoices, visibilityChoices]);
  const scopedSnapshot = useMemo((): SidebarSurfaceSnapshot => {
    const snapshot = collapsedSnapshot;
    if (props.context === undefined) return snapshot;
    const workspaces = snapshot.workspaces.filter((workspace): boolean =>
      snapshotWorkspaceMatchesContext(
        workspace,
        props.context,
        props.linkedPersonalWorkspaceIds,
      ),
    );
    const workspaceIds = new Set(
      workspaces.map((workspace): string => workspace.localId),
    );
    return {
      ...snapshot,
      workspaces,
      standaloneChats: snapshot.standaloneChats.filter((chat): boolean =>
        chat.projectLocalId === undefined
          ? props.context?.kind === 'personal'
          : workspaceIds.has(chat.projectLocalId),
      ),
    };
  }, [collapsedSnapshot, props.context, props.linkedPersonalWorkspaceIds]);
  const fillsParent = variant === 'drawer';
  const touch =
    (props.pointer ?? (fillsParent ? 'coarse' : 'fine')) === 'coarse';
  const commandChrome = (props.chrome ?? 'full') === 'full';
  const narrow = useIsMobile();
  const ownsScroll = props.scrollOwner !== 'host';
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const [activityAttached, setActivityAttached] = useState(
    props.activity !== undefined,
  );
  if (props.activity !== undefined && !activityAttached)
    setActivityAttached(true);
  const activityToggleAvailable =
    props.activityToggleInHeader === true &&
    isSidebarActivityAvailable(capabilities, props.activity);
  const activityToggleInContextRow =
    activityToggleAvailable &&
    props.activityToggleInContextRow === true &&
    props.contextRowSlot != null;
  const activityToggleInHeader =
    activityToggleAvailable && !activityToggleInContextRow;
  const resetActivityScroll = (): void => {
    const scroller = scrollViewportRef.current?.closest<HTMLElement>(
      SIDEBAR_VIEWPORT_SELECTOR,
    );
    if (scroller) scroller.scrollTop = 0;
  };
  const projectsPinRef = useRef<HTMLButtonElement | null>(null);
  const [slotContainer, setSlotContainer] = useState<HTMLElement | null>(null);
  const [chatsStuck, setChatsStuck] = useState(false);
  const [pendingCloudChat, setPendingCloudChat] = useState<{
    workspaceLocalId: string;
    baseline: ReadonlySet<string>;
    worktreeId?: string;
  } | null>(null);
  const [projectsListEmpty, setProjectsListEmpty] = useState(false);
  const [footerCalloutHost, setFooterCalloutHost] =
    useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (props.scrollOwner !== 'host') {
      setSlotContainer(null);
      setFooterCalloutHost(null);
      return;
    }
    const rail = scrollViewportRef.current?.closest<HTMLElement>(
      SIDEBAR_ROOT_SELECTOR,
    );
    setSlotContainer(
      rail?.querySelector<HTMLElement>(STICKY_WORKSPACE_SLOT_SELECTOR) ?? null,
    );
    setFooterCalloutHost(
      rail?.querySelector<HTMLElement>(SIDEBAR_FOOTER_CALLOUT_HOST_SELECTOR) ??
        null,
    );
  }, [props.scrollOwner]);
  useEffect((): (() => void) | undefined => {
    if (!ownsScroll) return;
    const viewport = scrollViewportRef.current;
    const pin = projectsPinRef.current;
    if (!viewport || !pin) return;
    const sync = (): void => {
      const header = viewport.querySelector<HTMLElement>(
        PROJECTS_HEADER_SELECTOR,
      );
      const headerRect = header?.getBoundingClientRect();
      const nextHidden =
        headerRect === undefined ||
        !shouldShowProjectsPin({
          controlsTop: headerRect.top,
          controlsHeight: headerRect.height,
          hostBottom: viewport.getBoundingClientRect().bottom,
          scrollDelta: 0,
        });
      if (pin.hidden !== nextHidden) pin.hidden = nextHidden;
    };
    sync();
    viewport.addEventListener('scroll', sync, { passive: true });
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    observer?.observe(viewport);
    for (const content of viewport.children) observer?.observe(content);
    return (): void => {
      viewport.removeEventListener('scroll', sync);
      observer?.disconnect();
    };
  }, [ownsScroll]);

  const navItemActions: SidebarSurfaceProps['navItemActions'] =
    props.onOpenAppAdvisor
      ? {
          ...props.navItemActions,
          'app-advisor': props.navItemActions?.['app-advisor'] ?? {
            onSelect: props.onOpenAppAdvisor,
            active: props.appAdvisorActive,
          },
        }
      : props.navItemActions;
  const chatSearchInNav =
    props.chatSearch !== undefined &&
    props.chatSearchPresentation === 'nav-row' &&
    !props.contextRowSlot;
  const chatSearchInContextRow =
    props.chatSearch !== undefined &&
    Boolean(props.contextRowSlot) &&
    (props.chatSearchPresentation === 'nav-row' ||
      props.chatSearchPresentation === 'header-icon');
  const navStrip = narrow && commandChrome;
  const navScrolls = ownsScroll && !fillsParent && !navStrip;
  const recommendationsRead = useRecommendedConnectorCues(
    props.navItemActions?.plugins === undefined ? null : {},
  );
  const recommendedToConnect =
    recommendationsRead === null
      ? []
      : recommendedConnectorsToConnect(recommendationsRead);
  const recommendedCue =
    recommendedToConnect.length > 0
      ? recommendedConnectorsCueLabel(recommendedToConnect)
      : null;
  const navRegions = sidebarNavRegions(
    props.navLayout,
    navItemActions,
    navStrip
      ? NARROW_NAV_STRIP_SLOTS -
          (chatSearchInNav ? 1 : 0) -
          (props.currentDestination ? 1 : 0)
      : undefined,
    props.onCustomizeSidebar !== undefined,
  );
  const navBlockRef = useRef<HTMLDivElement | null>(null);
  const focusedNavRef = useRef<HTMLElement | null>(null);
  const scrollingNavRef = useRef<HTMLDivElement | null>(null);
  const removalPresentation =
    capabilities.worktreeRemoval === 'archive' ? 'archive' : 'delete';
  const capabilitiesOf = (localId: string): CanopyCapabilities =>
    props.capabilitiesFor?.(localId) ?? capabilities;
  const workspaceRemovalOf = (
    localId: string,
  ): false | 'archive' | 'delete' => {
    const removal = capabilitiesOf(localId).workspaceRemoval;
    return removal === undefined ? false : removal;
  };
  const [createOpen, setCreateOpen] = useState(false);
  const [workspacesMenuOpen, setWorkspacesMenuOpen] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState('');
  const chatSearchInHeader =
    props.chatSearch !== undefined &&
    props.chatSearchPresentation === 'header-icon' &&
    !chatSearchInContextRow;
  const chatSearchDisclosed =
    chatSearchInHeader || chatSearchInNav || chatSearchInContextRow;
  const [chatSearchRevealed, setChatSearchRevealed] = useState(false);
  const chatSearchInputRef = useRef<HTMLInputElement | null>(null);
  const chatSearchToggleRef = useRef<HTMLButtonElement | null>(null);
  const chatSearchInputId = useId();
  const chatSearchVisible = !chatSearchDisclosed || chatSearchRevealed;
  const pendingNavMoveRef = useRef<{
    readonly scrollTop: number;
    readonly navEnd: number;
  } | null>(null);
  const captureNavMove = (): void => {
    const viewport = scrollViewportRef.current;
    if (!navScrolls || !chatSearchDisclosed || !viewport) return;
    pendingNavMoveRef.current = {
      scrollTop: viewport.scrollTop,
      navEnd: scrollingNavEnd(scrollingNavRef.current),
    };
  };
  const collapseChatSearch = (): void => {
    if (chatSearchRevealed) captureNavMove();
    setChatSearchRevealed(false);
    setChatSearchQuery('');
  };
  const toggleChatSearch = (): void => {
    if (chatSearchRevealed) {
      collapseChatSearch();
      return;
    }
    captureNavMove();
    setChatSearchRevealed(true);
  };
  const onRenderedWorktreeKeysChangeRef = useRef(
    props.onRenderedWorktreeKeysChange,
  );
  onRenderedWorktreeKeysChangeRef.current = props.onRenderedWorktreeKeysChange;
  const workspacesSectionCollapsed =
    sectionPrefs.collapsed[sidebarSectionCollapseKey('projects')] === true;
  const setWorkspacesSectionCollapsed = (collapsed: boolean): void => {
    void sectionsStore.setSectionCollapsed('projects', collapsed);
  };
  const setProjectCollapsed = (
    workspaceLocalId: string,
    collapsed: boolean,
  ): void => {
    void sectionsStore.setProjectCollapsed(workspaceLocalId, collapsed);
    props.onWorkspaceCollapsedChange?.(workspaceLocalId, collapsed);
  };
  const projectSortMode = resolveSidebarSortMode(sectionPrefs.sort.projects);
  const isProjectPinned = props.isProjectPinned;
  const projectRecencyMs = props.projectRecencyMs;
  const projectOrdering = useMemo(
    (): SidebarProjectOrdering => ({
      mode: projectSortMode,
      ...(isProjectPinned === undefined
        ? {}
        : { isPinned: (workspace) => isProjectPinned(workspace.localId) }),
      ...(projectRecencyMs === undefined
        ? {}
        : { recencyMs: (workspace) => projectRecencyMs(workspace.localId) }),
    }),
    [projectSortMode, isProjectPinned, projectRecencyMs],
  );
  const projectCapabilitiesFor =
    projectSortMode === 'manual'
      ? props.capabilitiesFor
      : (localId: string): CanopyCapabilities => {
          const base = props.capabilitiesFor?.(localId) ?? {
            ...capabilities,
            workspaceReordering: true,
            worktreeReordering: true,
          };
          return canDragSidebarRow(
            projectSortMode,
            isProjectPinned?.(localId) === true,
          )
            ? base
            : { ...base, workspaceReordering: false };
        };
  const workspacesListHidden =
    (props.workspacesSectionCollapsible === true &&
      workspacesSectionCollapsed) ||
    contentState !== 'ready' ||
    projectsListEmpty;
  useEffect(() => {
    if (workspacesListHidden) {
      onRenderedWorktreeKeysChangeRef.current?.(new Set());
    }
  }, [workspacesListHidden]);
  const workspacesHeaderRest = useSidebarHeaderRest(
    workspacesSectionCollapsed,
    workspacesMenuOpen,
  );
  const chatSearchActive =
    props.chatSearch !== undefined && chatSearchQuery.trim().length > 0;
  const searchPinsNav = chatSearchDisclosed && chatSearchRevealed;
  const navRowsScroll = navScrolls && !searchPinsNav;
  const navSearchPin = useRef({ navScrolls, searchPinsNav });
  const navPinOffsetsRef = useRef<{
    readonly from: number;
    readonly to: number;
  } | null>(null);
  useLayoutEffect((): void => {
    const previous = navSearchPin.current;
    navSearchPin.current = { navScrolls, searchPinsNav };
    const pending = pendingNavMoveRef.current;
    pendingNavMoveRef.current = null;
    const viewport = scrollViewportRef.current;
    if (previous.searchPinsNav === searchPinsNav) return;
    if (
      pending === null ||
      viewport === null ||
      !previous.navScrolls ||
      !navScrolls
    ) {
      navPinOffsetsRef.current = null;
      return;
    }
    if (searchPinsNav) {
      viewport.scrollTop = Math.max(0, pending.scrollTop - pending.navEnd);
      navPinOffsetsRef.current = {
        from: pending.scrollTop,
        to: viewport.scrollTop,
      };
      return;
    }
    const pinned = navPinOffsetsRef.current;
    navPinOffsetsRef.current = null;
    viewport.scrollTop =
      pinned !== null && pinned.to === pending.scrollTop
        ? pinned.from
        : pending.scrollTop + scrollingNavEnd(scrollingNavRef.current);
  }, [navScrolls, searchPinsNav]);
  useLayoutEffect((): void => {
    const previous = focusedNavRef.current;
    const block = navBlockRef.current ?? scrollingNavRef.current;
    if (!previous || previous.isConnected || !block) return;
    focusedNavRef.current = null;
    const doc = block.ownerDocument;
    if (doc.activeElement !== doc.body) return;
    const id = previous.dataset.testid ?? '';
    const inBlock = (testId: string): HTMLElement | undefined =>
      [navBlockRef.current, scrollingNavRef.current]
        .flatMap((container) =>
          container === null
            ? []
            : Array.from(
                container.querySelectorAll<HTMLElement>('[data-testid]'),
              ),
        )
        .find((node) => node.dataset.testid === testId);
    const sameControl = id === '' ? undefined : inBlock(id);
    const key =
      id === 'remote-control-sidebar-advisor'
        ? 'app-advisor'
        : id.replace(/^portal-(?:more-item-|sidebar-nav-)/, '');
    const destination = inBlock(
      key === 'app-advisor'
        ? 'remote-control-sidebar-advisor'
        : `remote-control-sidebar-nav-${key}`,
    );
    const menuItem = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '[data-testid^="remote-control-more-item-"]',
      ),
    ).find((node) => node.dataset.testid === `remote-control-more-item-${key}`);
    const fallback = block.querySelector<HTMLElement>(
      'button:not(:disabled), a[href]',
    );
    (
      sameControl ??
      destination ??
      menuItem ??
      inBlock('remote-control-more') ??
      fallback
    )?.focus();
  }, [navRegions.mainNav, navRegions.more, navRowsScroll]);
  useEffect((): (() => void) | undefined => {
    const viewport = scrollViewportRef.current;
    const nav = scrollingNavRef.current;
    if (!navRowsScroll || !viewport || !nav) return;
    const sync = (): void =>
      applySidebarNavigationMask(
        nav,
        sidebarNavigationMaskStops(
          viewport.scrollTop,
          nav.offsetTop,
          nav.offsetHeight,
        ),
      );
    sync();
    viewport.addEventListener('scroll', sync, { passive: true });
    return (): void => viewport.removeEventListener('scroll', sync);
  }, [navRowsScroll]);
  const chatSearchResults = chatSearchActive
    ? filterSidebarChatSearchResults(
        props.chatSearch?.candidates ?? [],
        chatSearchQuery,
      )
    : [];
  const [pendingDelete, setPendingDelete] = useState<{
    workspaceId: string;
    worktreeId: string;
    label: string;
    subject: 'worktree' | 'session';
    mode?: 'archive' | 'delete';
    backend?: RemoteControlRowBackend;
    presentation: 'archive' | 'delete';
    copy?: CanopyCapabilities['worktreeRemovalCopy'];
  } | null>(null);
  const [pendingDeleteStatus, setPendingDeleteStatus] = useState<
    'idle' | 'busy' | 'failed'
  >('idle');
  const pendingRetentionDays = pendingDelete
    ? props.worktreeRetentionDaysFor?.(pendingDelete.workspaceId)
    : undefined;
  const remoteRetentionWindow =
    pendingRetentionDays === undefined
      ? "the project's retention window"
      : `${pendingRetentionDays} ${pendingRetentionDays === 1 ? 'day' : 'days'}`;
  const clientArchiveImpact = useOptionalCanopyClient()?.archiveScheduleImpact;
  const archiveImpact = props.archiveScheduleImpact ?? clientArchiveImpact;
  const pendingDeleteImpact = useArchiveScheduleImpact(
    archiveImpact,
    pendingDelete?.workspaceId,
    pendingDelete?.worktreeId,
  );
  const pendingDeleteCopy = (
    target: NonNullable<typeof pendingDelete>,
  ): { title: ReactNode; message: ReactNode; confirmLabel: string } => {
    const copy = worktreeRemovalConfirmCopy(
      target,
      pendingRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
      remoteRetentionWindow,
    );
    const { schedules } = pendingDeleteImpact;
    if (schedules.length === 0) return copy;
    const action = target.mode ?? target.presentation;
    return {
      ...copy,
      message: (
        <Stack gap="inline">
          <p>{copy.message}</p>
          <ArchiveScheduleWarning
            schedules={schedules}
            scope="task"
            action={action}
            onOpenWorkflow={
              archiveImpact?.openWorkflow
                ? (schedule): void => {
                    setPendingDeleteStatus('idle');
                    setPendingDelete(null);
                    archiveImpact.openWorkflow?.(schedule);
                  }
                : undefined
            }
          />
        </Stack>
      ),
      confirmLabel: `${action === 'archive' ? 'Archive' : 'Delete'} anyway`,
    };
  };
  const [standaloneScheduleWarning, setStandaloneScheduleWarning] = useState<{
    readonly schedules: readonly ArchiveScheduleImpact[];
    readonly target: ArchiveScheduleTarget;
    readonly makingYours?: true;
    readonly makeYoursError?: string;
    readonly madeYours?: number;
    readonly taken?: readonly string[];
  } | null>(null);
  const standaloneScheduleSettleRef = useRef<
    ((confirmed: boolean) => void) | null
  >(null);
  const settleStandaloneScheduleWarning = (confirmed: boolean): void => {
    standaloneScheduleSettleRef.current?.(confirmed);
    standaloneScheduleSettleRef.current = null;
    setStandaloneScheduleWarning(null);
  };
  const makeStandaloneSchedulesYours = async (): Promise<void> => {
    const warning = standaloneScheduleWarning;
    const settle = standaloneScheduleSettleRef.current;
    const impact = archiveImpact;
    if (!warning || impact?.makeYours === undefined) return;
    setStandaloneScheduleWarning({ ...warning, makingYours: true });
    const outcome = await makeArchiveSchedulesYoursThenRecheck(
      warning.schedules,
      warning.target,
      () => impact.list(warning.target),
      (schedules, target) =>
        impact.makeYours?.(schedules, target) ?? Promise.resolve({ taken: [] }),
      warning.taken,
    );
    if (standaloneScheduleSettleRef.current !== settle) return;
    if (outcome.archive) {
      settleStandaloneScheduleWarning(true);
      return;
    }
    setStandaloneScheduleWarning({
      schedules: outcome.schedules,
      target: warning.target,
      madeYours: (warning.madeYours ?? 0) + outcome.madeYours,
      taken: outcome.taken,
      ...(outcome.problem === undefined
        ? {}
        : {
            makeYoursError: archiveMakeYoursProblemMessage(outcome.problem),
          }),
    });
  };
  const [pendingWorkspaceRemoval, setPendingWorkspaceRemoval] = useState<{
    workspaceId: string;
    name: string;
    presentation: 'archive' | 'delete';
    busy: boolean;
    error: string | null;
  } | null>(null);
  const menuTriggersRef = useRef(new Map<string, HTMLButtonElement>());
  const [worktreeDialog, setWorktreeDialog] = useState<{
    workspaceId: string;
    id: string;
    mode: 'label' | 'info' | 'pipeline';
    focus: { readonly current: HTMLButtonElement | null };
  } | null>(null);
  const [settingsDialog, setSettingsDialog] = useState<{
    workspace: SidebarSurfaceSnapshot['workspaces'][number];
    initialTab?: string;
    content: string;
    scripts: Record<string, string>;
    detailsOnly?: true;
    retentionDays?: number;
  } | null>(null);
  const [pendingWorkspaceMetadata, setPendingWorkspaceMetadata] = useState<
    Readonly<
      Record<
        string,
        {
          name?: {
            value: string;
            before: string;
            afterSnapshotVersion: object;
          };
          color?: {
            value: string;
            before: string | undefined;
            afterSnapshotVersion: object;
          };
        }
      >
    >
  >({});
  const [lastDataOwnerId, setLastDataOwnerId] = useState(props.dataOwnerId);
  const [ownerGeneration, setOwnerGeneration] = useState(0);
  if (props.dataOwnerId !== lastDataOwnerId) {
    setLastDataOwnerId(props.dataOwnerId);
    setOwnerGeneration((generation) => generation + 1);
    setPendingDelete(null);
    setStandaloneScheduleWarning(null);
    setPendingWorkspaceRemoval(null);
    setWorktreeDialog(null);
    setSettingsDialog(null);
    setPendingWorkspaceMetadata({});
    setPendingCloudChat(null);
  }
  const workspaceSnapshotVersion =
    props.workspaceSnapshotVersion ?? snapshot.workspaces;
  const currentWorkspaceSnapshot = useRef({
    version: workspaceSnapshotVersion,
    workspaces: snapshot.workspaces,
  });
  useEffect(() => {
    currentWorkspaceSnapshot.current = {
      version: workspaceSnapshotVersion,
      workspaces: snapshot.workspaces,
    };
  }, [snapshot.workspaces, workspaceSnapshotVersion]);
  const settingsRequest = useRef(0);
  const sidebarMountedRef = useRef(false);
  useEffect(() => {
    sidebarMountedRef.current = true;
    return (): void => {
      sidebarMountedRef.current = false;
    };
  }, []);
  const generationRef = useRef(ownerGeneration);
  useLayoutEffect(() => {
    generationRef.current = ownerGeneration;
  }, [ownerGeneration]);
  useLayoutEffect(() => {
    standaloneScheduleSettleRef.current?.(false);
    standaloneScheduleSettleRef.current = null;
  }, [ownerGeneration]);
  const archiveStandaloneChat = props.onArchiveStandaloneChat;
  const archiveStandaloneChatChecked: SidebarSurfaceProps['onArchiveStandaloneChat'] =
    archiveStandaloneChat === undefined
      ? undefined
      : async (chat): Promise<void> => {
          const generation = ownerGeneration;
          const current = (): boolean =>
            sidebarMountedRef.current && generationRef.current === generation;
          const entryId = chat.workEntryId;
          if (
            archiveImpact !== undefined &&
            entryId !== undefined &&
            archiveImpact.supports(chat.projectLocalId)
          ) {
            const target = {
              projectId: chat.projectLocalId,
              worktreeId: entryId,
            };
            const schedules = await archiveImpact
              .list(target)
              .catch((): ArchiveScheduleImpact[] => []);
            if (!current()) return;
            if (schedules.length > 0) {
              const confirmed = await new Promise<boolean>((settle) => {
                standaloneScheduleSettleRef.current?.(false);
                standaloneScheduleSettleRef.current = settle;
                setStandaloneScheduleWarning({ schedules, target });
              });
              if (!confirmed || !current()) return;
            }
          }
          await archiveStandaloneChat(chat);
        };
  const reviewProjectDeletion = (
    workspaceId: string,
    projectName: string,
    afterFailedDelete = false,
  ): Promise<ProjectRepositoryReviewOutcome> | undefined =>
    snapshot.workspaces.find((item) => item.localId === workspaceId)?.type ===
    'cowork'
      ? props.onReviewProjectDeletion?.({
          workspaceId,
          projectName,
          afterFailedDelete,
        })
      : undefined;
  const confirmWorkspaceRemoval = (workspaceId: string, name: string): void => {
    const presentation =
      workspaceRemovalOf(workspaceId) === 'delete' ? 'delete' : 'archive';
    const open = (): void =>
      setPendingWorkspaceRemoval({
        workspaceId,
        name,
        presentation,
        busy: false,
        error: null,
      });
    const review =
      presentation === 'delete'
        ? reviewProjectDeletion(workspaceId, name)
        : undefined;
    if (!review) {
      open();
      return;
    }
    const generation = ownerGeneration;
    void review.then((outcome) => {
      if (outcome === 'clear' && generationRef.current === generation) open();
    });
  };
  const pendingRemovalType = snapshot.workspaces.find(
    (item) => item.localId === pendingWorkspaceRemoval?.workspaceId,
  )?.type;
  const deleteWorkspaceRef = useRef(props.onDeleteWorkspace);
  useLayoutEffect(() => {
    deleteWorkspaceRef.current = props.onDeleteWorkspace;
  });
  const offerDeletionDiscard = (
    removal: {
      workspaceId: string;
      name: string;
      presentation: 'archive' | 'delete';
    },
    message: string,
    generation: number,
    onOpen: () => void,
  ): void => {
    if (generationRef.current !== generation) return;
    if (capabilitiesOf(removal.workspaceId).projectDeletionDiscard !== true)
      return;
    offerProjectDeletionDiscard({
      workspaceId: removal.workspaceId,
      projectName: removal.name,
      message,
      onOpen,
      retry: () => {
        const remove = deleteWorkspaceRef.current;
        if (!remove || generationRef.current !== generation) return;
        remove(removal.workspaceId).catch((error: unknown) => {
          offerLifecycleJournalQuarantine(error);
          if (generationRef.current !== generation) return;
          const text =
            error instanceof Error && error.message
              ? error.message
              : `Could not ${removal.presentation} this project.`;
          setPendingWorkspaceRemoval({ ...removal, busy: false, error: text });
          offerDeletionDiscard(removal, text, generation, () => {
            if (generationRef.current === generation)
              setPendingWorkspaceRemoval(null);
          });
        });
      },
    });
  };
  const liveSettingsWorkspace = settingsDialog
    ? snapshot.workspaces.find(
        (item) => item.localId === settingsDialog.workspace.localId,
      )
    : undefined;
  const settingsPendingMetadata = settingsDialog
    ? pendingWorkspaceMetadata[settingsDialog.workspace.localId]
    : undefined;
  const settingsWorkspace = settingsDialog
    ? settingsPendingMetadata
      ? {
          ...(liveSettingsWorkspace ?? settingsDialog.workspace),
          ...(settingsPendingMetadata.name
            ? { name: settingsPendingMetadata.name.value }
            : {}),
          ...(settingsPendingMetadata.color
            ? { color: settingsPendingMetadata.color.value }
            : {}),
        }
      : (liveSettingsWorkspace ?? settingsDialog.workspace)
    : null;
  useEffect(() => {
    const entries = Object.entries(pendingWorkspaceMetadata);
    if (entries.length === 0) return;
    const liveById = new Map(
      snapshot.workspaces.map((workspace) => [workspace.localId, workspace]),
    );
    setPendingWorkspaceMetadata((current) => {
      if (current !== pendingWorkspaceMetadata) return current;
      let changed = false;
      const next = { ...current };
      for (const [workspaceId, pending] of entries) {
        const live = liveById.get(workspaceId);
        if (!live) continue;
        const nameReconciled =
          pending.name !== undefined &&
          workspaceSnapshotVersion !== pending.name.afterSnapshotVersion &&
          (live.name === pending.name.value ||
            live.name !== pending.name.before);
        const colorReconciled =
          pending.color !== undefined &&
          workspaceSnapshotVersion !== pending.color.afterSnapshotVersion &&
          (live.color === pending.color.value ||
            live.color !== pending.color.before);
        if (!nameReconciled && !colorReconciled) continue;
        changed = true;
        if (
          (!pending.name || nameReconciled) &&
          (!pending.color || colorReconciled)
        ) {
          delete next[workspaceId];
          continue;
        }
        next[workspaceId] = {
          ...(!nameReconciled && pending.name ? { name: pending.name } : {}),
          ...(!colorReconciled && pending.color
            ? { color: pending.color }
            : {}),
        };
      }
      return changed ? next : current;
    });
  }, [pendingWorkspaceMetadata, snapshot.workspaces, workspaceSnapshotVersion]);
  const worktreeTestIdsFor =
    (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): ((value: WorktreeTestId | undefined, fallback: string) => string) =>
    (value, fallback) =>
      (typeof value === 'function'
        ? value(workspaceLocalId, worktreeLocalId)
        : value) ?? fallback;
  const defaultChatsWorkspaceId = defaultCoworkWorkspaceIdForContext(
    props.context,
  );
  const chatsSortMode = sectionPrefs.sort.chats;
  const sections = scopedSnapshot.workspaces.map((workspace) => {
    const layout = workspaceLayout(workspace);
    return {
      ...workspace,
      type: workspace.type ?? workspaceKind(workspace),
      layout,
      ...(chatsSortMode !== undefined &&
      layout === 'flat' &&
      workspace.localId === defaultChatsWorkspaceId
        ? { itemSortMode: chatsSortMode }
        : {}),
    };
  });
  const defaultChatsWorkspace = sections.find(
    (workspace) =>
      workspace.layout === 'flat' &&
      workspace.localId === defaultChatsWorkspaceId,
  );
  const cloudChatsCandidates = defaultChatsWorkspace
    ? []
    : sections.filter(
        (workspace) =>
          workspace.chatsHome === true &&
          workspace.layout === 'tree' &&
          workspace.backend === 'cloud' &&
          workspace.sharedFrom !== true &&
          props.sharedWorkspaceIds?.has(workspace.localId) !== true,
      );
  const cloudChatsWorkspace =
    cloudChatsCandidates.length === 1 ? cloudChatsCandidates[0] : undefined;
  const chatsOwner = defaultChatsWorkspace ?? cloudChatsWorkspace;
  const chatsSectionHoistsPinned =
    defaultChatsWorkspace !== undefined && shownSections.includes('chats');
  const selectionRows = useSidebarSelectionRows();
  const isArchiving = useIsWorktreeArchiving();
  const { isWorktreeRemovalInProgress } = props;
  const hostRemovalInProgress = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): boolean =>
      isWorktreeRemovalInProgress?.(workspaceLocalId, worktreeLocalId) ===
        true || isArchiving(workspaceLocalId, worktreeLocalId),
    [isArchiving, isWorktreeRemovalInProgress],
  );
  const worktreeBulk = useSidebarWorktreeBulk({
    enabled: props.onRemoveWorktreeInBatch !== undefined,
    snapshot,
    navigation: selection,
    capabilitiesOf,
    remove: props.onRemoveWorktreeInBatch,
    getFacts: props.getWorktreeBatchRemovalFacts,
    branchChoice: props.worktreeBatchBranchChoice === true,
    onStateChange: props.onWorktreeBatchRemovalStateChange,
    isWorkspaceCommandDisabled: props.isWorkspaceCommandDisabled,
    isWorktreeRemovalInProgress: hostRemovalInProgress,
    hasActiveWorktreeSession: props.hasActiveWorktreeSession,
    getWorktreeSetupPhase: (workspaceLocalId, worktreeLocalId) => {
      const phase = props.getWorktreeSetupPhase?.(
        workspaceLocalId,
        worktreeLocalId,
      );
      return phase === 'git-pending' || phase === 'running-setup'
        ? phase
        : undefined;
    },
    worktreeRetentionDaysFor: props.worktreeRetentionDaysFor,
    dialogTestId: testIds?.worktreeBatchRemovalDialog,
    setWorktreePinned: props.onUpdateWorktree
      ? (workspaceLocalId, worktreeLocalId, pinned): void => {
          if (capabilitiesOf(worktreeLocalId).worktreePinning !== true) return;
          props.onUpdateWorktree?.(workspaceLocalId, worktreeLocalId, {
            pinned,
          });
        }
      : undefined,
    hideWorktree: props.onUpdateWorktree
      ? (workspaceLocalId, worktreeLocalId): void =>
          props.onUpdateWorktree?.(workspaceLocalId, worktreeLocalId, {
            hidden: true,
          })
      : undefined,
    hasRunningScripts: (workspaceLocalId, worktreeLocalId) =>
      props.hasRunningScripts?.(worktreeLocalId, workspaceLocalId) === true,
    stopRunningScripts: props.onStopRunningScripts,
    getNotificationState: props.getWorktreeNotificationSettings,
    setNotificationChoice: props.onSetWorktreeNotificationLevel,
    requestNotificationState: props.onWorktreeNotificationSettingsRequested,
  });
  const readSelectionRows = selectionRows.readLiveRows;
  const readOpenWorkEntryKey = useCallback((): string | undefined => {
    for (const listRows of readSelectionRows().values()) {
      const open = listRows.find(
        (row) => row.kind === 'work-entry' && row.open,
      );
      if (open !== undefined) return open.key;
    }
    return undefined;
  }, [readSelectionRows]);
  const workEntryBulk = useSidebarWorkEntryBulk({
    enabled: props.onRemoveWorkEntryInBatch !== undefined,
    remove: props.onRemoveWorkEntryInBatch,
    getFacts: props.getWorkEntryBatchRemovalFacts,
    rows: selectionRows.rows,
    readActiveKey: readOpenWorkEntryKey,
    isWorkspaceCommandDisabled: props.isWorkspaceCommandDisabled,
    retentionDaysFor: props.workEntryRetentionDaysFor,
    dialogTestId: testIds?.workEntryBatchRemovalDialog,
    onStateChange: props.onWorkEntryBatchRemovalStateChange,
    getEntryState: props.getWorkEntryBulkState,
    setPinned: props.onSetWorkEntryPinned,
    setStatus: props.onSetWorkEntryStatus,
    getNotificationState: props.getWorktreeNotificationSettings,
    setNotificationChoice: props.onSetWorktreeNotificationLevel,
    requestNotificationState: props.onWorktreeNotificationSettingsRequested,
  });
  const bulk = useSidebarBulk({
    enableSelectMode: true,
    chatsListId: chatsOwner?.localId,
    ...selectionRows,
    bindings: [worktreeBulk.binding, workEntryBulk.binding],
    ...(props.archiveScheduleImpact
      ? { archiveScheduleImpact: props.archiveScheduleImpact }
      : {}),
  });
  const isQueuedForRemoval = bulk.isQueuedForRemoval;
  const isRowRemovalInProgress = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): boolean =>
      hostRemovalInProgress(workspaceLocalId, worktreeLocalId) ||
      isQueuedForRemoval(worktreeRowKey(workspaceLocalId, worktreeLocalId)),
    [hostRemovalInProgress, isQueuedForRemoval],
  );
  const queuedRemovalFor = bulk.queuedRemovalFor;
  const hiddenWorktreeActions = (
    workspaceLocalId: string,
    worktreeLocalIds: readonly string[],
  ): readonly WorkspaceSectionHeaderContextAction[] => {
    if (!worktreeBulk.binding.enabled) return [];
    const keys = worktreeLocalIds.map((worktreeLocalId) =>
      worktreeRowKey(workspaceLocalId, worktreeLocalId),
    );
    const availability = worktreeBulk.binding.availabilityFor(keys);
    const actions: WorkspaceSectionHeaderContextAction[] = [];
    if (availability.archive.offered !== false && availability.archive.enabled)
      actions.push({
        id: 'archive-hidden',
        label: 'Archive all',
        icon: <ArchiveIcon />,
        onSelect: () => bulk.removeRows('worktree', keys, 'archive'),
        testId: `hidden-worktrees-archive-all-${workspaceLocalId}`,
      });
    if (availability.delete.offered !== false && availability.delete.enabled)
      actions.push({
        id: 'delete-hidden',
        label: 'Delete all',
        icon: <TrashIcon />,
        onSelect: () => bulk.removeRows('worktree', keys, 'delete'),
        testId: `hidden-worktrees-delete-all-${workspaceLocalId}`,
      });
    return actions;
  };
  const queuedWorktreeRemoval = useCallback(
    (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): 'archive' | 'delete' | undefined =>
      queuedRemovalFor(worktreeRowKey(workspaceLocalId, worktreeLocalId)),
    [queuedRemovalFor],
  );
  const workEntryIsSelectableRef = useRef(workEntryBulk.isSelectable);
  workEntryIsSelectableRef.current = workEntryBulk.isSelectable;
  const workEntryBindingsRef = useRef(
    new WeakMap<SidebarRowMultiSelect, WorkEntryMultiSelectBinding>(),
  );
  const workEntryMultiSelectFor = (
    workspaceLocalId: string,
  ): WorkEntryMultiSelectBinding | undefined => {
    if (!workEntryBulk.binding.enabled) return undefined;
    const base = bulk.bindingFor(workspaceLocalId);
    const cached = workEntryBindingsRef.current.get(base);
    if (cached !== undefined) return cached;
    const extended = withWorkEntrySelectability(base, workEntryIsSelectableRef);
    workEntryBindingsRef.current.set(base, extended);
    return extended;
  };

  const getNotificationSettings = props.getWorktreeNotificationSettings;
  const requestNotificationSettings =
    props.onWorktreeNotificationSettingsRequested;
  const setNotificationLevel = props.onSetWorktreeNotificationLevel;
  const workEntryNotifications = useMemo(
    (): WorkEntryNotificationHandlers | undefined =>
      getNotificationSettings && setNotificationLevel
        ? {
            getState: getNotificationSettings,
            onOpen: (workspaceLocalId, workEntryId): void =>
              requestNotificationSettings?.(workspaceLocalId, workEntryId),
            onSelect: setNotificationLevel,
          }
        : undefined,
    [
      getNotificationSettings,
      requestNotificationSettings,
      setNotificationLevel,
    ],
  );
  const isWorktreeSpaceMuted = useMemo(
    () =>
      getNotificationSettings
        ? (workspaceLocalId: string, worktreeLocalId: string): boolean =>
            isSpaceNotificationMuted(
              getNotificationSettings(workspaceLocalId, worktreeLocalId),
            )
        : undefined,
    [getNotificationSettings],
  );
  const activityHost = useMemo(
    () => withSidebarActivitySpaceMute(props.activity, isWorktreeSpaceMuted),
    [props.activity, isWorktreeSpaceMuted],
  );
  const canOpenWorkspaceSettings =
    props.onOpenWorkspaceSettingsOverride !== undefined ||
    (props.onLoadClaudeMd !== undefined && props.onLoadScripts !== undefined);

  const archiveRetentionOf = (
    workspace: SidebarSurfaceSnapshot['workspaces'][number],
  ): { retentionDays?: number } => {
    if (
      props.onSaveWorkspaceArchiveRetention === undefined ||
      workspace.type === 'cowork' ||
      capabilitiesOf(workspace.localId).workspaceArchiveRetention !== true
    )
      return {};
    const days = props.worktreeRetentionDaysFor?.(workspace.localId);
    return days === undefined ? {} : { retentionDays: days };
  };

  const openSettings = (workspaceId: string, initialTab?: string): void => {
    if (
      props.onOpenWorkspaceSettingsOverride?.(workspaceId, initialTab) === true
    ) {
      return;
    }
    if (capabilitiesOf(workspaceId).workspaceSettings === 'details') {
      const workspace = snapshot.workspaces.find(
        (item) => item.localId === workspaceId,
      );
      if (workspace)
        setSettingsDialog({
          workspace,
          initialTab,
          content: '',
          scripts: {},
          detailsOnly: true,
          ...archiveRetentionOf(workspace),
        });
      return;
    }
    if (!props.onLoadClaudeMd || !props.onLoadScripts) return;
    const workspace = snapshot.workspaces.find(
      (item) => item.localId === workspaceId,
    );
    if (!workspace) return;
    const token = settingsRequest.current + 1;
    settingsRequest.current = token;
    const generation = ownerGeneration;
    void Promise.all([
      props.onLoadClaudeMd(workspaceId),
      props.onLoadScripts(workspaceId),
    ])
      .then(([content, scripts]) => {
        if (
          token === settingsRequest.current &&
          generationRef.current === generation &&
          content !== null &&
          scripts !== null
        ) {
          setSettingsDialog({
            workspace,
            initialTab,
            content,
            scripts,
            ...archiveRetentionOf(workspace),
          });
        }
      })
      .catch((error: unknown) => {
        if (
          !sidebarMountedRef.current ||
          token !== settingsRequest.current ||
          generationRef.current !== generation
        )
          return;
        recordSurfacedError({
          chokePoint: 'notice',
          identifier: 'sidebar-workspace-settings-load',
          error,
        });
      });
  };

  const openSettingsRef = useRef({ snapshot, open: openSettings });
  useLayoutEffect(() => {
    openSettingsRef.current = { snapshot, open: openSettings };
  });

  const hiddenWorktreeAbilities = (
    workspace: SidebarWorkspace,
    worktree: SnapshotWorktree,
  ): SidebarHiddenWorktreeAbilities & {
    readonly retention: boolean;
  } => {
    const commandsDisabled =
      props.isWorkspaceCommandDisabled?.(workspace.localId) === true;
    const rowCapabilities = capabilitiesOf(worktree.localId);
    const removal =
      commandsDisabled ||
      props.onArchiveWorktree === undefined ||
      rowCapabilities.worktreeRemoval === undefined ||
      rowCapabilities.worktreeRemoval === false
        ? false
        : rowCapabilities.worktreeRemoval;
    const presentation =
      removal === 'archive' || removal === 'delete'
        ? removal
        : removalPresentation;
    const retention = rowCapabilities.worktreeRetention === 'archive-or-delete';
    const removalBlocked =
      worktree.isStreaming === true ||
      props.hasActiveWorktreeSession?.(workspace.localId, worktree.localId) ===
        true ||
      worktree.splitPrLocked === true ||
      isRowRemovalInProgress(workspace.localId, worktree.localId);
    return {
      unhide:
        !commandsDisabled &&
        !isPairedComputerId(worktree.localId) &&
        props.onUpdateWorktree !== undefined,
      archive: removal !== false && (retention || presentation === 'archive'),
      delete: removal !== false && (retention || presentation === 'delete'),
      removalLocked: removalBlocked,
      retention,
    };
  };
  const hiddenWorktreeRequestRef = useRef<
    (request: SidebarHiddenWorktreeRequest) => void
  >(() => undefined);
  useEffect(() => {
    hiddenWorktreeRequestRef.current = (request): void => {
      const workspace = snapshot.workspaces.find(
        (entry) => entry.localId === request.workspaceLocalId,
      );
      const worktree = snapshot.worktrees.find(
        (entry) =>
          entry.localId === request.worktreeLocalId &&
          entry.workspaceLocalId === request.workspaceLocalId,
      );
      if (workspace === undefined || worktree === undefined) return;
      const abilities = hiddenWorktreeAbilities(workspace, worktree);
      if (request.kind !== 'remove') {
        if (request.kind === 'open') {
          onSelect({
            kind: 'worktree',
            workspaceLocalId: workspace.localId,
            worktreeLocalId: worktree.localId,
          });
        } else if (abilities.unhide) {
          props.onUpdateWorktree?.(workspace.localId, worktree.localId, {
            hidden: false,
          });
        }
        return;
      }
      if (!abilities[request.mode] || abilities.removalLocked) return;
      const mode = abilities.retention ? request.mode : undefined;
      const label = sidebarRowLabel(workspace, worktree);
      if (
        props.onConfirmWorktreeRemovalOverride?.(
          workspace.localId,
          worktree.localId,
          label,
          mode,
        ) === true
      ) {
        return;
      }
      const copy = capabilitiesOf(worktree.localId).worktreeRemovalCopy;
      setPendingDelete({
        workspaceId: workspace.localId,
        worktreeId: worktree.localId,
        label,
        subject: workspace.type === 'cowork' ? 'session' : 'worktree',
        ...(mode === undefined ? {} : { mode }),
        ...(worktree.backend === undefined
          ? {}
          : { backend: worktree.backend }),
        presentation: request.mode,
        ...(copy === undefined ? {} : { copy }),
      });
    };
  });
  const hiddenWorktreesPlacement = props.hiddenWorktreesPlacement;
  const hiddenWorktreesBehindMore = hiddenWorktreesPlacement !== undefined;
  useEffect(() => {
    if (!hiddenWorktreesBehindMore) return undefined;
    return registerSidebarHiddenWorktreeHandler((request) =>
      hiddenWorktreeRequestRef.current(request),
    );
  }, [hiddenWorktreesBehindMore]);
  useEffect(() => {
    if (!hiddenWorktreesBehindMore) return;
    const published = new Map<string, SidebarMoreWorkspace>();
    for (const workspace of snapshot.workspaces) {
      if (hiddenWorktreesPlacement?.(workspace.localId) !== 'more') continue;
      const hidden = snapshot.worktrees
        .filter(
          (worktree) =>
            worktree.hidden === true &&
            worktree.workspaceLocalId === workspace.localId &&
            !isPairedComputerId(worktree.localId),
        )
        .map((worktree): SidebarHiddenWorktreeEntry => {
          const {
            unhide,
            archive,
            delete: remove,
            removalLocked,
          } = hiddenWorktreeAbilities(workspace, worktree);
          return {
            worktree,
            label: sidebarRowLabel(workspace, worktree),
            abilities: { unhide, archive, delete: remove, removalLocked },
          };
        });
      published.set(workspace.localId, {
        name: workspace.name,
        unitLabelPlural: workspaceChildUnitLabel(
          workspace.type === 'cowork' ? 'cowork' : 'single-repo',
          'plural',
        ),
        hidden,
      });
    }
    publishSidebarMoreWorkspaces(published);
  });
  const renderActions = ({
    workspace,
    worktree,
    worktreeRemoval,
    groupingState,
    structuralDescendantIds,
    pinnedSurface,
    itemGroupMenuItems,
  }: WorktreeRowSlotContext): WorktreeActionsSlot => {
    const pipelines =
      props.getPipelineEntries?.(workspace.localId, worktree.localId) ?? [];
    const splitPrInputs = props.getSplitPrEligibilityInputs?.(
      workspace.localId,
      worktree.localId,
    );
    const splitPrBlockers =
      props.getSplitPrBlockers?.(workspace.localId, worktree.localId) ?? [];
    const rowRepositoryAttachment = capabilitiesOf(
      worktree.localId,
    ).worktreeRepositoryAttachment;
    const addRepositoryAvailable =
      rowRepositoryAttachment === true &&
      props.isAddRepositoryAvailable?.(workspace.localId, worktree.localId) ===
        true &&
      props.onAddRepositoryRequested !== undefined;
    const baseWorktreeTestId = worktreeTestIdsFor(
      workspace.localId,
      worktree.localId,
    );
    const worktreeTestId = (
      value: WorktreeTestId | undefined,
      fallback: string,
    ): string =>
      `${baseWorktreeTestId(value, fallback)}${pinnedSurface ? `-${pinnedSurface}` : ''}`;
    const triggerKey = `${worktreeRowKey(workspace.localId, worktree.localId)}${pinnedSurface ? `-${pinnedSurface}` : ''}`;
    const currentTrigger = (): HTMLButtonElement | null =>
      menuTriggersRef.current.get(triggerKey) ?? null;
    const rowCommandsDisabled =
      props.isWorkspaceCommandDisabled?.(workspace.localId) === true;
    const gate = <THandler,>(
      handler: THandler | undefined,
    ): THandler | undefined => (rowCommandsDisabled ? undefined : handler);
    const rowRemoval =
      worktreeRemoval === undefined || worktreeRemoval === false
        ? undefined
        : gate(props.onArchiveWorktree);
    const rowRemovalPresentation =
      worktreeRemoval === 'archive' || worktreeRemoval === 'delete'
        ? worktreeRemoval
        : removalPresentation;
    const rowSubject = workspace.type === 'cowork' ? 'session' : 'worktree';
    const rowLabel = sidebarRowLabel(workspace, worktree);
    const menuLabel =
      rowSubject === 'session' ? (worktree.label?.trim() ?? '') : rowLabel;
    const branchCapabilities = capabilitiesOf(worktree.localId);
    const createBranchWorktree =
      rowSubject === 'worktree' &&
      branchCapabilities.worktreeCreation === true &&
      branchCapabilities.worktreeBranching === true
        ? gate(props.onCreateBranchWorktree)
        : undefined;
    const hostDispatch =
      rowSubject === 'worktree'
        ? gate(props.onDispatchPipelineRequested)
        : undefined;
    const groupingAction = groupingState?.isChild
      ? ({ kind: 'ungroup-from-base' } as const)
      : groupingState?.hasStructuralChildren
        ? ({
            kind:
              groupingState.nestedChildIds.length > 0
                ? 'ungroup-children'
                : 'group-children',
          } as const)
        : groupingState?.hasEligibleParent
          ? ({ kind: 'group-with-base' } as const)
          : undefined;
    const rowBulk = worktreeBulkRowMenu(
      worktreeBulk.binding.enabled
        ? bulk.bindingFor(workspace.localId)
        : undefined,
      worktreeRowKey(workspace.localId, worktree.localId),
    );
    const menu = deriveWorktreeMenuItems(
      {
        ...rowBulk.context,
        subject: rowSubject,
        label: menuLabel,
        branch: worktree.branch,
        hidden: worktree.hidden === true,
        pinned: worktree.pinned === true,
        done: isWorktreeDone(worktree),
        backend: worktree.backend,
        launchAvailable:
          props.isLaunchAvailable?.(worktree.localId, workspace.localId) ===
          true,
        launchRunning:
          props.isLaunchRunning?.(worktree.localId, workspace.localId) === true,
        scriptsRunning:
          worktree.scriptStatus === 'running' ||
          props.hasRunningScripts?.(worktree.localId, workspace.localId) ===
            true,
        pipelineAvailable: hostDispatch !== undefined || pipelines.length > 0,
        sentenceCaseLabels: props.sentenceCaseMenuLabels === true,
        splitPrEligible:
          splitPrInputs !== undefined && isSplitPrEligible(splitPrInputs),
        splitPrLocked: worktree.splitPrLocked === true,
        splitPrBlockers,
        groupingAction,
        addRepositoryAvailable,
        addRepositoryResumable:
          props.isAddRepositoryResumable?.(
            workspace.localId,
            worktree.localId,
          ) === true,
        hasActiveSession:
          worktree.isStreaming === true ||
          props.hasActiveWorktreeSession?.(
            workspace.localId,
            worktree.localId,
          ) === true,
        setupPhase:
          worktree.setupPhase === 'git-pending' ||
          worktree.setupPhase === 'running-setup'
            ? worktree.setupPhase
            : undefined,
        directRemovalAvailable:
          props.isDirectRemovalAvailable?.(
            workspace.localId,
            worktree.localId,
          ) === true,
        removalLockedBySplitPr: worktree.splitPrLocked === true,
        removalInProgress: isRowRemovalInProgress(
          workspace.localId,
          worktree.localId,
        ),
        retentionDays: props.worktreeRetentionDaysFor?.(workspace.localId),
        notifications: props.getWorktreeNotificationSettings?.(
          workspace.localId,
          worktree.localId,
        ),
        renameLabelAction: props.compactWorktreeHoverActions === true,
      },
      {
        pipelines: capabilities.pipelines,
        worktreeSplitPr: capabilities.worktreeSplitPr,
        worktreeBranchGrouping: capabilities.worktreeBranchGrouping,
        worktreeRepositoryAttachment: rowRepositoryAttachment,
        removal: {
          behavior: rowRemoval ? 'archive' : false,
          presentation: rowRemovalPresentation,
          retention: capabilitiesOf(worktree.localId).worktreeRetention,
        },
      },
      {
        onSetLabelRequested: gate(props.onUpdateWorktree)
          ? (): void => {
              if (
                props.onSetLabelRequestedOverride?.(
                  workspace.localId,
                  worktree.localId,
                ) === true
              ) {
                return;
              }
              setWorktreeDialog({
                workspaceId: workspace.localId,
                id: worktree.localId,
                mode: 'label',
                focus: { current: currentTrigger() },
              });
            }
          : undefined,
        onBranchInfoRequested:
          rowSubject === 'worktree'
            ? (): void => {
                if (
                  props.onBranchInfoRequestedOverride?.(
                    workspace.localId,
                    worktree.localId,
                  ) === true
                ) {
                  return;
                }
                setWorktreeDialog({
                  workspaceId: workspace.localId,
                  id: worktree.localId,
                  mode: 'info',
                  focus: { current: currentTrigger() },
                });
              }
            : undefined,
        onDebugInfoRequested:
          worktree.backend === 'cloud' && props.onShowWorktreeDebugInfo
            ? (): void =>
                props.onShowWorktreeDebugInfo?.(
                  workspace.localId,
                  worktree.localId,
                )
            : undefined,
        onLaunchRequested: gate(props.onLaunchWorktree)
          ? (): void =>
              props.onLaunchWorktree?.(workspace.localId, worktree.localId)
          : undefined,
        onStopRunningScriptsRequested: gate(props.onStopRunningScripts)
          ? (): void =>
              props.onStopRunningScripts?.(workspace.localId, worktree.localId)
          : undefined,
        onDispatchPipelineRequested: hostDispatch
          ? (): void => hostDispatch(workspace.localId, worktree.localId)
          : gate(props.onDispatchPipeline)
            ? (): void =>
                setWorktreeDialog({
                  workspaceId: workspace.localId,
                  id: worktree.localId,
                  mode: 'pipeline',
                  focus: { current: currentTrigger() },
                })
            : undefined,
        onSplitPrRequested: gate(props.onSplitPrRequested)
          ? (): void =>
              props.onSplitPrRequested?.(workspace.localId, worktree.localId)
          : undefined,
        onCreateBranchRequested: createBranchWorktree
          ? (): void =>
              createBranchWorktree(workspace.localId, worktree.localId)
          : undefined,
        onGroupingRequested:
          groupingAction && gate(props.onSetBranchGroupingOverride)
            ? (): Promise<void> => {
                const override =
                  groupingAction.kind === 'ungroup-from-base' ||
                  groupingAction.kind === 'ungroup-children'
                    ? 'ungroup'
                    : 'group';
                const isDescendantAction =
                  groupingAction.kind === 'ungroup-children' ||
                  groupingAction.kind === 'group-children';
                const ids = isDescendantAction
                  ? (structuralDescendantIds ?? [])
                  : [worktree.localId];
                return applyBranchGroupingOverrides(
                  ids,
                  override,
                  (id, nextOverride) =>
                    props.onSetBranchGroupingOverride?.(
                      workspace.localId,
                      id,
                      nextOverride,
                    ),
                );
              }
            : undefined,
        onAddRepositoryRequested:
          addRepositoryAvailable && !rowCommandsDisabled
            ? (): void =>
                props.onAddRepositoryRequested?.(
                  workspace.localId,
                  worktree.localId,
                )
            : undefined,
        onShareRequested:
          props.capabilities.liveShareOwner === true &&
          gate(props.onShareWorktreeRequested)
            ? (): void =>
                props.onShareWorktreeRequested?.(
                  workspace.localId,
                  worktree.localId,
                )
            : undefined,
        onMoveToOrganizationRequested:
          props.capabilities.workspaceMoveToOrganization === true &&
          props.isWorkspaceMoveToOrganizationAvailable?.(workspace.localId) ===
            true &&
          gate(props.onMoveWorkspaceToOrganizationRequested)
            ? (): void =>
                props.onMoveWorkspaceToOrganizationRequested?.(
                  workspace.localId,
                )
            : undefined,
        onToggleHiddenRequested: gate(props.onUpdateWorktree)
          ? (): void =>
              props.onUpdateWorktree?.(workspace.localId, worktree.localId, {
                hidden: worktree.hidden !== true,
              })
          : undefined,
        onTogglePinnedRequested:
          capabilitiesOf(worktree.localId).worktreePinning === true &&
          gate(props.onUpdateWorktree)
            ? (): void =>
                props.onUpdateWorktree?.(workspace.localId, worktree.localId, {
                  pinned: worktree.pinned !== true,
                })
            : undefined,
        onNotificationChoiceRequested: props.onSetWorktreeNotificationLevel
          ? (choice): void =>
              props.onSetWorktreeNotificationLevel?.(
                workspace.localId,
                worktree.localId,
                choice,
              )
          : undefined,
        ...rowBulk.callbacks,
        onRemovalRequested: rowRemoval
          ? (mode): void => {
              if (
                props.onConfirmWorktreeRemovalOverride?.(
                  workspace.localId,
                  worktree.localId,
                  rowLabel,
                  mode,
                ) === true
              ) {
                return;
              }
              const copy = capabilitiesOf(worktree.localId).worktreeRemovalCopy;
              setPendingDelete({
                workspaceId: workspace.localId,
                worktreeId: worktree.localId,
                label: rowLabel,
                subject: rowSubject,
                mode,
                backend: worktree.backend,
                presentation: rowRemovalPresentation,
                ...(copy === undefined ? {} : { copy }),
              });
            }
          : undefined,
        testIds: {
          setLabel: worktreeTestId(
            testIds?.worktreeActionSetLabel,
            'remote-control-worktree-actions-set-label',
          ),
          debugInfo: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-debug-info',
          ),
          branchInfo: worktreeTestId(
            testIds?.worktreeActionBranchInfo,
            'remote-control-worktree-actions-info',
          ),
          launch: worktreeTestId(
            testIds?.worktreeActionLaunch,
            'remote-control-worktree-actions-launch',
          ),
          stopScripts: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-stop-scripts',
          ),
          dispatchPipeline: worktreeTestId(
            testIds?.worktreeActionDispatchPipeline,
            'remote-control-worktree-actions-dispatch-pipeline',
          ),
          splitPr: worktreeTestId(
            testIds?.worktreeActionSplitPr,
            'remote-control-worktree-actions-split-pr',
          ),
          addRepository: worktreeTestId(
            testIds?.worktreeActionAddRepository,
            'remote-control-worktree-actions-add-repository',
          ),
          createBranch: worktreeTestId(
            testIds?.worktreeActionCreateBranch,
            'remote-control-worktree-actions-create-branch',
          ),
          toggleHidden: worktreeTestId(
            testIds?.worktreeActionToggleHidden,
            'remote-control-worktree-actions-toggle-hidden',
          ),
          togglePin: worktreeTestId(
            testIds?.worktreeActionTogglePin,
            'remote-control-worktree-actions-toggle-pin',
          ),
          moveToOrganization: worktreeTestId(
            testIds?.worktreeActionMoveToOrganization,
            'remote-control-worktree-actions-move-to-organization',
          ),
          share: worktreeTestId(
            testIds?.worktreeActionShare,
            'remote-control-worktree-actions-share',
          ),
          grouping: worktreeTestId(
            testIds?.worktreeActionGrouping,
            'remote-control-worktree-actions-grouping',
          ),
          delete: worktreeTestId(
            testIds?.worktreeDeletion,
            'remote-control-worktree-actions-delete',
          ),
          removal: worktreeTestId(
            testIds?.worktreeRemoval,
            'remote-control-delete-worktree',
          ),
          ...(testIds?.worktreeDeletion !== undefined
            ? {
                removalDelete: worktreeTestId(
                  testIds.worktreeDeletion,
                  'remote-control-delete-worktree',
                ),
              }
            : {}),
          directRemoval: worktreeTestId(
            testIds?.worktreeDirectRemoval,
            'remote-control-worktree-delete-button',
          ),
          directShow: worktreeTestId(
            testIds?.worktreeDirectShow,
            'remote-control-worktree-show-button',
          ),
          bulkPin: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-bulk-pin',
          ),
          bulkStopScripts: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-bulk-stop-scripts',
          ),
          bulkArchive: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-bulk-archive',
          ),
          bulkDelete: worktreeTestId(
            undefined,
            'remote-control-worktree-actions-bulk-delete',
          ),
          notifications: worktreeTestId(
            testIds?.worktreeNotifications,
            'remote-control-worktree-actions',
          ),
        },
      },
    );
    const hostContext: WorktreeRowSlotContext = {
      workspace,
      worktree,
      selected:
        props.selection?.kind === 'worktree' &&
        props.selection.workspaceLocalId === workspace.localId &&
        props.selection.worktreeLocalId === worktree.localId,
      hidden: worktree.hidden === true,
      sortable: false,
      worktreeRemoval,
      groupingState,
      structuralDescendantIds,
      ...(pinnedSurface ? { pinnedSurface } : {}),
    };
    const pinIndex = menu.items.findIndex((item) => item.key === 'toggle-pin');
    const bulkMenu =
      rowBulk.context.bulkSelection !== undefined &&
      rowBulk.context.bulkSelection.count >= 2 &&
      rowBulk.callbacks.onBulkRemovalRequested !== undefined;
    const organizingItems =
      itemGroupMenuItems && !rowCommandsDisabled
        ? bulkMenu
          ? withSelectionGroupItems(menu.items, itemGroupMenuItems)
          : [
              ...menu.items.slice(0, pinIndex + 1),
              ...itemGroupMenuItems,
              ...menu.items.slice(pinIndex + 1),
            ]
        : menu.items;
    const autoDeleteItem = autoDelete(
      workspace.localId,
      worktree.localId,
      worktree.label || worktree.branch || worktree.localId,
    );
    const removalIndex = organizingItems.findIndex(
      (item) => item.key === 'archive' || item.key === 'delete',
    );
    const armedItems =
      !bulkMenu && autoDeleteItem
        ? [
            ...organizingItems.slice(
              0,
              removalIndex < 0 ? organizingItems.length : removalIndex,
            ),
            autoDeleteItem,
            ...organizingItems.slice(
              removalIndex < 0 ? organizingItems.length : removalIndex,
            ),
          ]
        : organizingItems;
    const transformedItems = bulkMenu
      ? armedItems
      : (props.transformWorktreeMenuItems?.(hostContext, armedItems) ??
        armedItems);
    const removalSourceKeys: readonly string[] =
      capabilitiesOf(worktree.localId).worktreeRetention === 'archive-or-delete'
        ? ['delete']
        : ['archive', 'delete'];
    const autoDeleteArmed = isAutoDeleteArmed(
      workspace.localId,
      worktree.localId,
    );
    const availableDirectActions = props.transformWorktreeMenuItems
      ? menu.directActions.filter((action) =>
          action.key === 'show'
            ? transformedItems.some((item) => item.key === 'toggle-hidden')
            : action.key === 'remove'
              ? transformedItems.some((item) =>
                  removalSourceKeys.includes(item.key),
                )
              : true,
        )
      : menu.directActions;
    const directActions = autoDeleteArmed
      ? availableDirectActions.filter((action) => action.key !== 'remove')
      : availableDirectActions;
    const allMenuItems = bulkMenu
      ? transformedItems
      : withHostMenuItems(
          transformedItems,
          props.getWorktreeExtraMenuItems?.(
            workspace.localId,
            worktree.localId,
          ),
        );
    const notificationMenuItems =
      foldWorktreeNotificationsIntoSubmenu(allMenuItems);
    const menuItems =
      props.compactWorktreeHoverActions === true
        ? foldWorktreeMenuIntoMore(notificationMenuItems)
        : notificationMenuItems;
    const pinItem = menuItems.find(
      (item) => item.key === 'toggle-pin' && !item.disabled && item.onSelect,
    );
    const archiveItem = menuItems.find(
      (item) => item.key === 'archive' && !item.disabled && item.onSelect,
    );
    const pinSelect = pinItem?.onSelect;
    const archiveSelect = archiveItem?.onSelect;
    const archiveBlockedReason =
      archiveSelect === undefined && !bulkMenu
        ? menuItems.some(
            (item) => item.key === 'archive' && item.disabled && item.onSelect,
          )
          ? worktreeArchiveBlockedReason({
              removalLockedBySplitPr: worktree.splitPrLocked === true,
              removalInProgress: isRowRemovalInProgress(
                workspace.localId,
                worktree.localId,
              ),
            })
          : isPairedComputerId(worktree.localId)
            ? 'Archive it on the computer it runs on'
            : "Archiving isn't available here"
        : undefined;
    const hoverActions: readonly WorktreeDirectAction[] =
      props.compactWorktreeHoverActions === true
        ? [
            ...directActions.filter((action) => action.key === 'show'),
            ...(pinSelect
              ? [
                  {
                    key: 'pin',
                    icon: worktree.pinned === true ? PinFilledIcon : PinIcon,
                    label: worktree.pinned === true ? 'Unpin' : 'Pin',
                    onSelect: pinSelect,
                    tone: 'neutral' as const,
                    testId: worktreeTestId(
                      undefined,
                      'remote-control-worktree-pin-button',
                    ),
                    visibility: 'fine-pointer' as const,
                  },
                ]
              : []),
            ...(autoDeleteArmed
              ? []
              : archiveSelect
                ? [
                    {
                      key: 'archive',
                      icon: ArchiveBoxIcon,
                      label: 'Archive',
                      onSelect: archiveSelect,
                      tone: 'neutral' as const,
                      testId: worktreeTestId(
                        undefined,
                        'remote-control-worktree-archive-button',
                      ),
                      visibility: 'fine-pointer' as const,
                    },
                  ]
                : archiveBlockedReason !== undefined
                  ? [
                      {
                        key: 'archive',
                        icon: ArchiveBoxIcon,
                        label: `Archive: ${archiveBlockedReason}`,
                        tooltip: archiveBlockedReason,
                        disabled: true,
                        onSelect: (): void => undefined,
                        tone: 'neutral' as const,
                        testId: worktreeTestId(
                          undefined,
                          'remote-control-worktree-archive-button',
                        ),
                        visibility: 'fine-pointer' as const,
                      },
                    ]
                  : []),
          ]
        : directActions;
    const menuControl = (
      <WorktreeActionsMenu
        ref={(node) => {
          if (node) menuTriggersRef.current.set(triggerKey, node);
          else menuTriggersRef.current.delete(triggerKey);
        }}
        items={menuItems}
        directActions={hoverActions}
        hideTriggerForFinePointer={props.compactWorktreeHoverActions === true}
        accessibleLabel={
          isPairedComputerId(worktree.localId)
            ? 'Actions for this task'
            : `Actions for ${rowLabel}`
        }
        triggerTestId={worktreeTestId(
          testIds?.worktreeActionsMenuButton,
          'remote-control-worktree-actions-menu-button',
        )}
        menuTestId={worktreeTestId(
          testIds?.worktreeActionsMenu,
          'remote-control-worktree-actions-menu',
        )}
        triggerDataAttributes={
          rowRemoval ? { 'data-delete-enabled': 'true' } : undefined
        }
        onOpen={
          props.onWorktreeNotificationSettingsRequested ||
          props.onWorktreeMenuOpened
            ? (): void => {
                props.onWorktreeNotificationSettingsRequested?.(
                  workspace.localId,
                  worktree.localId,
                );
                props.onWorktreeMenuOpened?.(
                  workspace.localId,
                  worktree.localId,
                );
              }
            : undefined
        }
      />
    );
    return {
      node: menuControl,
      archiveAfterPin:
        props.compactWorktreeHoverActions === true &&
        hoverActions[hoverActions.length - 2]?.key === 'pin' &&
        hoverActions[hoverActions.length - 1]?.key === 'archive',
      buttonCount:
        props.compactWorktreeHoverActions === true
          ? hoverActions.length
          : worktreeActionsMenuButtonCount({
              items: menuItems,
              directActions,
            }),
    };
  };

  const renderDialogs = ({
    workspace,
    worktree,
  }: WorktreeRowSlotContext): ReactNode => {
    if (
      worktreeDialog?.workspaceId !== workspace.localId ||
      worktreeDialog.id !== worktree.localId
    ) {
      return null;
    }
    const close = (): void => setWorktreeDialog(null);
    if (worktreeDialog.mode === 'pipeline') {
      const syncPause =
        props.getPipelineSyncPause?.(workspace.localId, worktree.localId) ??
        null;
      return (
        <PipelinePickerDialog
          notice={
            syncPause ? (
              <SyncedInventoryPausedNotice deviceName={syncPause.deviceName} />
            ) : undefined
          }
          entries={(
            props.getPipelineEntries?.(workspace.localId, worktree.localId) ??
            []
          ).map((entry) => ({
            id: entry.id,
            name: entry.name,
            disabled: entry.running,
            statusLabel: entry.running ? 'Running' : undefined,
          }))}
          onRun={(id) =>
            props.onDispatchPipeline?.(workspace.localId, worktree.localId, id)
          }
          onClose={close}
          returnFocusRef={worktreeDialog.focus}
        />
      );
    }
    return (
      <WorktreeInfoDialog
        mode={worktreeDialog.mode}
        branch={workspace.type === 'cowork' ? 'Session' : worktree.branch}
        worktreeId={worktree.localId}
        initialLabel={worktree.label}
        onSaveLabel={
          props.onUpdateWorktree &&
          props.isWorkspaceCommandDisabled?.(workspace.localId) !== true
            ? (label): void =>
                props.onUpdateWorktree?.(workspace.localId, worktree.localId, {
                  label,
                })
            : undefined
        }
        onClose={close}
        returnFocusRef={worktreeDialog.focus}
        renameTitle={props.compactWorktreeHoverActions === true}
      />
    );
  };

  const style: CSSProperties | undefined = fillsParent
    ? undefined
    : { width: `var(--worktree-panel-width, ${DEFAULT_SIDEBAR_WIDTH_PX}px)` };
  const className = fillsParent
    ? 'relative min-w-0 flex-1'
    : 'relative min-w-0';
  const visibleWorktrees = props.hiddenWorktreeIds
    ? scopedSnapshot.worktrees.filter(
        (worktree) => !props.hiddenWorktreeIds?.has(worktree.localId),
      )
    : scopedSnapshot.worktrees;
  const hiddenWorkspacesToggleId =
    testIds?.hiddenWorkspacesToggle ??
    'remote-control-hidden-workspaces-toggle';
  const canArchiveStandaloneChat = (chat: {
    readonly projectLocalId: string;
  }): boolean => {
    const owner = scopedSnapshot.workspaces.find(
      (workspace) => workspace.localId === chat.projectLocalId,
    );
    return (
      owner !== undefined &&
      owner.type === 'cowork' &&
      owner.backend !== 'cloud' &&
      owner.sharedFrom !== true &&
      !props.sharedWorkspaceIds?.has(chat.projectLocalId) &&
      !props.isWorkspaceCommandDisabled?.(chat.projectLocalId) &&
      (props.capabilitiesFor?.(chat.projectLocalId) ?? capabilities)
        .standaloneChatArchive === true
    );
  };
  const collaborateLiveProps = (
    readOnly: boolean,
  ): {
    readonly collaborateLiveFor?: (
      workspaceLocalId: string,
    ) => ((workEntryId: string) => void) | undefined;
  } => {
    const share = props.onShareWorktreeRequested;
    if (readOnly || share === undefined) return {};
    return {
      collaborateLiveFor: (workspaceLocalId) => {
        const owner = scopedSnapshot.workspaces.find(
          (workspace) => workspace.localId === workspaceLocalId,
        );
        return owner !== undefined &&
          owner.type === 'cowork' &&
          owner.backend !== 'cloud' &&
          owner.sharedFrom !== true &&
          !isBotProjectId(workspaceLocalId) &&
          !props.sharedWorkspaceIds?.has(workspaceLocalId) &&
          !props.isWorkspaceCommandDisabled?.(workspaceLocalId) &&
          (props.capabilitiesFor?.(workspaceLocalId) ?? capabilities)
            .liveShareOwner === true
          ? (workEntryId): void => share(workspaceLocalId, workEntryId)
          : undefined;
      },
    };
  };
  const standaloneChatArchiveProps = (
    readOnly: boolean,
  ): {
    readonly onArchiveChat?: SidebarSurfaceProps['onArchiveStandaloneChat'];
    readonly archiveErrorFor?: SidebarSurfaceProps['standaloneChatArchiveErrorFor'];
    readonly canArchiveChat?: (chat: {
      readonly projectLocalId: string;
    }) => boolean;
  } =>
    readOnly
      ? {}
      : {
          archiveErrorFor: props.standaloneChatArchiveErrorFor,
          onArchiveChat: archiveStandaloneChatChecked,
          canArchiveChat: canArchiveStandaloneChat,
        };

  const renderWorkspaceList = (
    listWorkspaces: typeof sections,
    listTestIds: {
      readonly root?: string;
      readonly hiddenWorkspacesToggle: string;
    },
    readOnly = false,
    suppressContextEmptyState = false,
    headerless = false,
  ): JSX.Element => {
    const listPendingProjects = readOnly ? [] : (props.pendingProjects ?? []);
    const listUnavailableProjects = readOnly
      ? []
      : (props.unavailableProjects ?? []);
    if (
      suppressContextEmptyState &&
      listWorkspaces.length === 0 &&
      listPendingProjects.length === 0 &&
      listUnavailableProjects.length === 0 &&
      props.context?.kind !== 'organization'
    ) {
      return readOnly ? (
        <></>
      ) : (
        <>
          <ProjectsEmptyStateMark onChange={setProjectsListEmpty} />
          {props.workspacesSectionCollapsible ? null : props.additionalRows}
          {props.projectsUnavailable !== true && props.emptyProjectsSlot}
        </>
      );
    }
    const renderContextEmptyState = props.renderContextEmptyState;
    return (
      <SortableWorkspacesSidebar
        paginateProjects={!headerless}
        projectPaginationKey={readOnly ? 'shared' : 'projects'}
        projectOrdering={headerless ? undefined : projectOrdering}
        headerless={headerless}
        hideWorkspaceCounts={props.hideWorkspaceCounts}
        hideWorkspaceOptionsForFinePointer={
          props.compactWorktreeHoverActions === true
        }
        worktreeRowGap={props.worktreeRowGap}
        worktreeHoverPreview={props.worktreeHoverPreview}
        retainedWorkspaceIds={[
          ...(props.projectListRetainedWorkspaceIds ?? []),
          selection?.kind === 'standalone-chat'
            ? scopedSnapshot.standaloneChats.find(
                (chat) => chat.localId === selection.standaloneChatId,
              )?.projectLocalId
            : undefined,
        ]}
        state={{
          workspaces: listWorkspaces,
          worktrees: visibleWorktrees,
          standaloneChats: scopedSnapshot.standaloneChats,
          chatSummaries: scopedSnapshot.chatSummaries,
        }}
        rowPresentation={props.rowPresentation}
        worktreeDiffStatsStyle={props.worktreeDiffStatsStyle}
        capabilities={capabilities}
        capabilitiesFor={
          headerless || readOnly
            ? props.capabilitiesFor
            : projectCapabilitiesFor
        }
        onRemoveWorkspace={
          !readOnly && props.onDeleteWorkspace
            ? (workspaceLocalId): void =>
                confirmWorkspaceRemoval(
                  workspaceLocalId,
                  listWorkspaces.find(
                    (workspace) => workspace.localId === workspaceLocalId,
                  )?.name ?? workspaceLocalId,
                )
            : undefined
        }
        selected={selection?.kind === 'standalone-chat' ? null : selection}
        onSelectWorkspace={(workspaceLocalId) =>
          onSelect({ kind: 'workspace', workspaceLocalId })
        }
        onSelectWorktree={(workspaceLocalId, worktreeLocalId) =>
          onSelect({
            kind: 'worktree',
            workspaceLocalId,
            worktreeLocalId,
          })
        }
        workEntryMultiSelectFor={readOnly ? undefined : workEntryMultiSelectFor}
        worktreeMultiSelect={
          !worktreeBulk.binding.enabled
            ? undefined
            : {
                ...bulk.bindingFor(listTestIds.hiddenWorkspacesToggle),
                isSelectable: (workspace, worktree) =>
                  worktreeBulk.isSelectable(workspace, worktree) &&
                  !isQueuedForRemoval(
                    worktreeRowKey(workspace.localId, worktree.localId),
                  ),
              }
        }
        touchTargets={touch}
        creationEnabled={!readOnly && props.onCreateWorktree !== undefined}
        isWorkspaceCommandDisabled={
          readOnly ? (): boolean => true : props.isWorkspaceCommandDisabled
        }
        itemGroupCommandsFor={readOnly ? undefined : props.itemGroupCommandsFor}
        pairedItemGroupCommandsFor={
          readOnly ? undefined : props.pairedItemGroupCommandsFor
        }
        onCreationError={props.onGroupError}
        branchGroupingEnabled={props.branchGroupingEnabled}
        getBranchGrouping={props.getBranchGrouping}
        onWorkspaceCollapsedChange={setProjectCollapsed}
        workspaceNameTogglesCollapse={props.workspaceNameTogglesCollapse}
        visibleWorkspaceIds={props.visibleWorkspaceIds}
        onRenderedWorktreeKeysChange={
          readOnly || headerless
            ? undefined
            : props.onRenderedWorktreeKeysChange
        }
        context={props.context}
        emptyListMark={
          readOnly ? undefined : (
            <ProjectsEmptyStateMark onChange={setProjectsListEmpty} />
          )
        }
        renderContextEmptyState={
          !headerless &&
          !readOnly &&
          props.context?.kind === 'organization' &&
          renderContextEmptyState
            ? (): ReactNode =>
                renderContextEmptyState({
                  chatsListed: suppressContextEmptyState,
                })
            : undefined
        }
        additionalRows={
          readOnly || props.workspacesSectionCollapsible || headerless
            ? undefined
            : props.additionalRows
        }
        pendingProjects={headerless ? undefined : listPendingProjects}
        unavailableProjects={headerless ? undefined : listUnavailableProjects}
        additionalProjects={headerless ? undefined : props.additionalProjects}
        linkedPersonalWorkspaceIds={props.linkedPersonalWorkspaceIds}
        onWorktreeIntent={props.onWorktreeIntent}
        onWorktreeRowElement={props.onWorktreeRowElement}
        pendingRevealTarget={props.pendingRevealTarget}
        onCreateWorktree={async (id, groupId, options) =>
          readOnly
            ? { status: 'pending' }
            : props.onCreateWorktree?.(id, groupId, options)
        }
        onReorderWorkspace={readOnly ? undefined : props.onReorderWorkspaces}
        onReorderWorktree={readOnly ? undefined : props.onReorderWorktrees}
        renderWorkspaceDragHandleContent={({
          workspace,
          testIdSuffix,
          collapsed,
        }) => {
          const icon = (
            <ProjectAvatarBadge
              workspaceId={workspace.localId}
              testIdSuffix={testIdSuffix}
              kind={workspaceKind(workspace)}
              temporary={workspace.temporary}
              color={workspace.temporary ? undefined : workspace.color}
              fallbackColor={workspaceColor(workspace)}
              avatarUrl={workspace.avatarUrl}
            />
          );
          return props.workspaceNameTogglesCollapse === true ? (
            <WorkspaceIconDisclosureSwap
              collapsed={collapsed}
              testIdSuffix={testIdSuffix ?? ''}
            >
              {icon}
            </WorkspaceIconDisclosureSwap>
          ) : (
            icon
          );
        }}
        renderWorktreeStatus={props.renderWorktreeStatus}
        useWorktreeRowOverrides={props.useWorktreeRowOverrides}
        renderWorktreeIdSlot={props.renderWorktreeIdSlot}
        deriveWorktreeRowLabel={props.deriveWorktreeRowLabel}
        renderWorktreeActions={readOnly ? undefined : renderActions}
        renderWorktreeDialogs={readOnly ? undefined : renderDialogs}
        renderWorkspaceContextMenuItems={props.renderWorkspaceContextMenuItems}
        isWorkspaceContextMenuAvailable={props.isWorkspaceContextMenuAvailable}
        getWorkspaceHeaderEmphasis={props.getWorkspaceHeaderEmphasis}
        isWorkspacePinned={props.isWorkspacePinned}
        getWorktreeSetupPhase={props.getWorktreeSetupPhase}
        isWorktreeRemovalInProgress={isRowRemovalInProgress}
        getWorktreeQueuedRemoval={queuedWorktreeRemoval}
        isWorktreeSpaceMuted={isWorktreeSpaceMuted}
        isWorktreeListed={props.isWorktreeListed}
        onPipelineBadgeClick={props.onPipelineBadgeClick}
        renderPipelinePopover={({
          workspace,
          worktree,
          pipelineStatus,
          anchorRect,
          popoverListId,
          onPopoverMouseEnter,
          onPopoverMouseLeave,
          onPopoverFocus,
          onPopoverBlur,
          onPopoverDismiss,
          onPopoverListReady,
        }) =>
          pipelineStatus && anchorRect ? (
            <SidebarPipelineStatusPopover
              anchorRect={anchorRect}
              worktreeLocalId={worktree.localId}
              workspaceLocalId={workspace.localId}
              getEntries={props.getPipelinePopoverEntries}
              subscribeEntries={props.subscribePipelinePopoverEntries}
              status={pipelineStatus}
              listId={popoverListId}
              onPopoverMouseEnter={onPopoverMouseEnter}
              onPopoverMouseLeave={onPopoverMouseLeave}
              onListFocus={onPopoverFocus}
              onListBlur={onPopoverBlur}
              onListDismiss={onPopoverDismiss}
              onScrollableListReady={onPopoverListReady}
            />
          ) : null
        }
        renderTerminalPopover={({ worktree, anchorRect }) =>
          worktree.terminalStatus && anchorRect ? (
            <SidebarTerminalStatusPopover
              anchorRect={anchorRect}
              worktreeLocalId={worktree.localId}
              status={worktree.terminalStatus}
              getRows={props.getTerminalPopoverRows}
              subscribeRows={props.subscribeTerminalPopoverRows}
            />
          ) : null
        }
        derivePrStatus={({ worktree }) =>
          derivePrBadgeStatus(worktree.lastKnownPrStatus)
        }
        deriveDoneLabel={({ worktree }) =>
          hasAllKnownPrsMerged(worktree.lastKnownPrStatus)
            ? 'PR merged'
            : undefined
        }
        renderCoworkWorkspace={
          props.renderCoworkWorkspace ??
          (({
            workspace,
            onSelect: onSelectWorkspace,
            onCollapsedChange,
            workEntryMultiSelect,
          }): JSX.Element | null =>
            snapshotWorkspaceMatchesContext(
              workspace,
              props.context,
              props.linkedPersonalWorkspaceIds,
            ) ? (
              <StandaloneChatsSidebarSection
                snapshot={scopedSnapshot}
                workspace={workspace}
                excludePinnedChats={chatsSectionHoistsPinned}
                archivedNav={props.renderCoworkArchivedSection?.(
                  workspace.localId,
                )}
                workEntryMultiSelect={workEntryMultiSelect}
                {...standaloneChatArchiveProps(readOnly)}
                {...collaborateLiveProps(readOnly)}
                itemGroupCommands={
                  !readOnly &&
                  !props.isWorkspaceCommandDisabled?.(workspace.localId) &&
                  (props.capabilitiesFor?.(workspace.localId) ?? capabilities)
                    .itemGrouping === true
                    ? props.itemGroupCommandsFor?.(workspace.localId)
                    : undefined
                }
                onCreateInGroup={(groupId) =>
                  props.onCreateStandaloneGroupItem?.(
                    workspace.localId,
                    groupId,
                  )
                }
                onGroupError={(error) =>
                  props.onGroupError?.(workspace.localId, error)
                }
                collapsed={workspace.collapsed === true}
                onCollapsedChange={onCollapsedChange}
                selectedStandaloneChatId={
                  selection?.kind === 'standalone-chat'
                    ? selection.standaloneChatId
                    : null
                }
                touchTargets={touch}
                onSelectChat={(standaloneChatId) =>
                  onSelect({ kind: 'standalone-chat', standaloneChatId })
                }
                onSelectWorkspace={onSelectWorkspace}
                nameTogglesCollapse={props.workspaceNameTogglesCollapse}
                testIds={{
                  root:
                    testIds?.coworkWorkspace?.(workspace.localId) ??
                    `remote-control-cowork-workspace-${workspace.localId}`,
                  folderToggle: testIds?.workspaceToggle?.(
                    workspace.localId,
                    workspace.type,
                  ),
                  chatRow: testIds?.standaloneChatRow,
                }}
              />
            ) : null)
        }
        renderArchivedSection={props.renderArchivedSection}
        hiddenWorktreesPlacement={props.hiddenWorktreesPlacement}
        hiddenWorktreeActions={hiddenWorktreeActions}
        archivedCount={props.archivedCount}
        onOpenWorkspaceSettings={
          !readOnly &&
          (props.onOpenWorkspaceSettingsOverride ||
            (props.onLoadClaudeMd && props.onLoadScripts))
            ? openSettings
            : undefined
        }
        onShareWorkspaceTemplate={
          !readOnly && props.onOpenWorkspaceSettingsOverride
            ? (workspaceId: string): void => openSettings(workspaceId, 'share')
            : undefined
        }
        testIds={{
          root: listTestIds.root,
          workspace: testIds?.workspaceSection,
          workspaceHeader: testIds?.workspaceHeader,
          workspaceToggle: testIds?.workspaceToggle,
          workspaceSortableHeader: testIds?.workspaceSortableHeader,
          hiddenWorktreesSection: testIds?.hiddenWorktreesSection,
          workspaceOptionsButton: testIds?.workspaceOptionsButton,
          workspaceContextMenu: testIds?.workspaceContextMenu,
          workspaceEmpty: testIds?.workspaceEmpty,
          worktreeRow: testIds?.worktreeRow,
          hiddenWorktreesToggle: (id) =>
            testIds?.hiddenWorktreesToggle?.(id) ??
            `remote-control-hidden-worktrees-toggle-${id}`,
        }}
      />
    );
  };

  const cloudChatsWorkspaceId = cloudChatsWorkspace?.localId;
  useEffect(() => {
    if (!pendingCloudChat) return;
    if (pendingCloudChat.workspaceLocalId !== cloudChatsWorkspaceId) {
      setPendingCloudChat(null);
      return;
    }
    const newIds = pendingCloudChat.worktreeId
      ? [pendingCloudChat.worktreeId]
      : newWorktreeIdsAfterSnapshot(
          pendingCloudChat.baseline,
          pendingCloudChat.workspaceLocalId,
          snapshot.worktrees,
        );
    if (newIds.length === 0) return;
    setPendingCloudChat(null);
    if (newIds.length === 1) {
      onSelect({
        kind: 'worktree',
        workspaceLocalId: pendingCloudChat.workspaceLocalId,
        worktreeLocalId: newIds[0],
      });
    }
  }, [cloudChatsWorkspaceId, onSelect, pendingCloudChat, snapshot.worktrees]);
  const showStandaloneChats =
    snapshotWorkspaceMatchesContext({}, props.context) &&
    sections.every(
      (workspace): boolean => workspaceLayout(workspace) !== 'flat',
    );
  const listedSections = chatsOwner
    ? sections.filter((workspace) => workspace !== chatsOwner)
    : sections;
  const sharedSections = props.sharedWorkspaceIds
    ? listedSections.filter(
        (workspace) =>
          props.sharedWorkspaceIds?.has(workspace.localId) &&
          visibleWorktrees.some(
            (worktree) => worktree.workspaceLocalId === workspace.localId,
          ),
      )
    : [];
  const ownedSections = props.sharedWorkspaceIds
    ? listedSections.filter(
        (workspace) => !props.sharedWorkspaceIds?.has(workspace.localId),
      )
    : listedSections;
  const chatsOwnerId = chatsOwner?.localId;
  const projectVisibilityOptions = useMemo(
    (): readonly SidebarProjectVisibilityOption[] =>
      scopedSnapshot.workspaces
        .filter(
          (workspace) =>
            workspace.placeholder === undefined &&
            workspace.localId !== chatsOwnerId &&
            props.sharedWorkspaceIds?.has(workspace.localId) !== true &&
            (props.visibleWorkspaceIds === undefined ||
              props.visibleWorkspaceIds.has(workspace.localId)),
        )
        .slice()
        .sort(compareWorkspaces)
        .map((workspace) => ({
          id: workspace.localId,
          name: workspace.name,
          worktreeCount:
            workspaceLayout(workspace) === 'flat'
              ? scopedSnapshot.standaloneChats.filter(
                  (chat) =>
                    chat.projectLocalId === workspace.localId &&
                    chat.archived !== true,
                ).length
              : scopedSnapshot.worktrees.filter(
                  (worktree) =>
                    worktree.workspaceLocalId === workspace.localId &&
                    worktree.hidden !== true,
                ).length,
          icon: (
            <ProjectAvatarBadge
              workspaceId={workspace.localId}
              kind={workspaceKind(workspace)}
              color={workspace.temporary ? undefined : workspace.color}
              fallbackColor={workspaceColor(workspace)}
              temporary={workspace.temporary}
              avatarUrl={workspace.avatarUrl}
              testIdSuffix="-visibility"
            />
          ),
        })),
    [
      scopedSnapshot,
      chatsOwnerId,
      props.sharedWorkspaceIds,
      props.visibleWorkspaceIds,
    ],
  );
  const hiddenProjectIds = useMemo(
    (): readonly string[] =>
      scopedSnapshot.workspaces
        .filter((workspace) => workspace.hidden === true)
        .map((workspace) => workspace.localId),
    [scopedSnapshot],
  );
  const projectsFiltered = projectVisibilityOptions.some((option) =>
    hiddenProjectIds.includes(option.id),
  );
  const projectsPartitionEmpty =
    contentState === 'ready' &&
    ownedSections.length === 0 &&
    (props.pendingProjects?.length ?? 0) === 0 &&
    (props.unavailableProjects?.length ?? 0) === 0;
  const defaultChatsCount = defaultChatsWorkspace
    ? standaloneChatsForWorkspace(scopedSnapshot, defaultChatsWorkspace).length
    : 0;
  const hostKeepsChatsSection =
    props.renderChatsSectionRows !== undefined ||
    props.onCreateChatsSectionChat !== undefined;
  const railLoading = contentState === 'loading' || contentState === 'waiting';
  const chatsSectionLoading =
    (railLoading && (props.loadingChatsSection ?? hostKeepsChatsSection)) ||
    (contentState === 'ready' && props.chatsSectionRowsLoading === true);
  const hasHoistedPinnedChats =
    chatsSectionHoistsPinned && hasHoistedPinnedStandaloneChats(scopedSnapshot);
  const pinnedChatsContextKey = sidebarPinnedChatsContextKey(props.context);
  const chatsSectionVisible =
    cloudChatsWorkspace !== undefined ||
    (defaultChatsWorkspace !== undefined &&
      (props.renderChatsSectionRows !== undefined ||
        props.onCreateChatsSectionChat !== undefined ||
        defaultChatsCount > 0 ||
        hasHoistedPinnedChats ||
        Boolean(
          props.renderCoworkArchivedSection?.(defaultChatsWorkspace.localId),
        )));
  const cloudChatsRows = cloudChatsWorkspace
    ? visibleWorktrees.filter(
        (worktree) => worktree.workspaceLocalId === cloudChatsWorkspace.localId,
      )
    : [];
  const cloudChatsCapabilities = cloudChatsWorkspace
    ? (props.capabilitiesFor?.(cloudChatsWorkspace.localId) ?? capabilities)
    : capabilities;
  const cloudChatsCommandsDisabled =
    cloudChatsWorkspace !== undefined &&
    props.isWorkspaceCommandDisabled?.(cloudChatsWorkspace.localId) === true;
  const onCreateWorktree = props.onCreateWorktree;
  const createCloudChatsChat =
    cloudChatsWorkspace && onCreateWorktree && !cloudChatsCommandsDisabled
      ? (): void => {
          if (pendingCloudChat) return;
          const workspaceLocalId = cloudChatsWorkspace.localId;
          const request = {
            workspaceLocalId,
            baseline: new Set(
              snapshot.worktrees
                .filter(
                  (worktree) => worktree.workspaceLocalId === workspaceLocalId,
                )
                .map((worktree) => worktree.localId),
            ),
          };
          setPendingCloudChat(request);
          void Promise.resolve()
            .then(async (): Promise<WorktreeCreateResult | undefined> =>
              onCreateWorktree(workspaceLocalId),
            )
            .then((result) => {
              if (result?.status === 'completed') {
                setPendingCloudChat((previous) =>
                  previous === request
                    ? { ...request, worktreeId: result.worktreeId }
                    : previous,
                );
              }
            })
            .catch((error: unknown) => {
              setPendingCloudChat((previous) =>
                previous === request ? null : previous,
              );
              props.onGroupError?.(workspaceLocalId, error);
            });
        }
      : undefined;
  const chatsOwnerSettings =
    canOpenWorkspaceSettings &&
    !cloudChatsCommandsDisabled &&
    (cloudChatsWorkspace === undefined ||
      cloudChatsCapabilities.workspaceSettings === 'full');
  const selectionActionsFor = (section: 'projects' | 'chats'): ReactNode =>
    bulk.selectionMode === section ? (
      <SidebarSelectionHeaderActions
        projects={section === 'projects'}
        allSelected={bulk.allInSectionSelected(section)}
        onToggleAll={() => bulk.toggleSection(section)}
        onDone={bulk.exitSelection}
      />
    ) : undefined;
  const startSelection = (section: 'projects' | 'chats'): void => {
    if (section === 'projects') {
      setWorkspacesSectionCollapsed(false);
    } else if (chatsOwner) {
      if (cloudChatsWorkspace) setProjectCollapsed(chatsOwner.localId, false);
      else void sectionsStore.setSectionCollapsed('chats', false);
    }
    bulk.enterSection(section);
  };
  const sectionGap = <div aria-hidden="true" className="h-3" />;
  const chatsSection =
    chatsOwner && chatsSectionVisible ? (
      <div
        data-testid={testIds?.chatsSection ?? 'remote-control-chats-section'}
        data-workspace-id={chatsOwner.localId}
        data-sidebar-chats-stuck={chatsStuck ? 'true' : undefined}
        className="contents"
      >
        {ownsScroll && sectionGap}
        <StandaloneChatsSidebarSection
          key={chatsOwner.localId}
          snapshot={scopedSnapshot}
          workspace={chatsOwner}
          itemGroupCommands={
            cloudChatsWorkspace === undefined &&
            !props.isWorkspaceCommandDisabled?.(chatsOwner.localId) &&
            (props.capabilitiesFor?.(chatsOwner.localId) ?? capabilities)
              .itemGrouping === true
              ? props.itemGroupCommandsFor?.(chatsOwner.localId)
              : undefined
          }
          onCreateInGroup={(groupId) =>
            props.onCreateStandaloneGroupItem?.(chatsOwner.localId, groupId)
          }
          hoistPinnedChats={chatsSectionHoistsPinned}
          pinnedChatOrder={sectionPrefs.pinnedChatOrder[pinnedChatsContextKey]}
          onReorderPinnedChats={
            cloudChatsWorkspace === undefined
              ? (order): void => {
                  void sectionsStore.setPinnedChatOrder(
                    pinnedChatsContextKey,
                    order,
                  );
                }
              : undefined
          }
          itemGroupCommandsFor={
            cloudChatsWorkspace === undefined
              ? (
                  workspaceLocalId,
                ): ReturnType<
                  NonNullable<SidebarSurfaceProps['itemGroupCommandsFor']>
                > =>
                  !props.isWorkspaceCommandDisabled?.(workspaceLocalId) &&
                  (props.capabilitiesFor?.(workspaceLocalId) ?? capabilities)
                    .itemGrouping === true
                    ? props.itemGroupCommandsFor?.(workspaceLocalId)
                    : undefined
              : undefined
          }
          onWorkspaceGroupError={props.onGroupError}
          onGroupError={(error) =>
            props.onGroupError?.(chatsOwner.localId, error)
          }
          headerPresentation="section"
          {...standaloneChatArchiveProps(cloudChatsWorkspace !== undefined)}
          {...collaborateLiveProps(cloudChatsWorkspace !== undefined)}
          workEntryNotifications={workEntryNotifications}
          selectionActions={selectionActionsFor('chats')}
          onEnterSelection={
            (
              cloudChatsWorkspace
                ? worktreeBulk.binding.enabled
                : workEntryBulk.binding.enabled
            )
              ? (): void => startSelection('chats')
              : undefined
          }
          workEntryMultiSelect={workEntryMultiSelectFor(chatsOwner.localId)}
          archivedNav={
            cloudChatsWorkspace
              ? undefined
              : props.renderCoworkArchivedSection?.(chatsOwner.localId)
          }
          onOpenSettings={
            chatsOwnerSettings
              ? (): void => openSettings(chatsOwner.localId)
              : undefined
          }
          collapsed={
            cloudChatsWorkspace
              ? cloudChatsWorkspace.collapsed === true
              : (sectionPrefs.collapsed[sidebarSectionCollapseKey('chats')] ??
                chatsOwner.collapsed === true)
          }
          onCollapsedChange={(collapsed): void => {
            if (cloudChatsWorkspace) {
              setProjectCollapsed(chatsOwner.localId, collapsed);
              return;
            }
            void sectionsStore.setSectionCollapsed('chats', collapsed);
          }}
          onStuckChange={setChatsStuck}
          selectedStandaloneChatId={
            selection?.kind === 'standalone-chat'
              ? selection.standaloneChatId
              : null
          }
          touchTargets={touch}
          rowStatusPlacement={props.chatsRowStatusPlacement}
          onSelectChat={(standaloneChatId) =>
            onSelect({ kind: 'standalone-chat', standaloneChatId })
          }
          onSelectWorkspace={(): void =>
            onSelect({
              kind: 'workspace',
              workspaceLocalId: chatsOwner.localId,
            })
          }
          testIds={{
            root:
              props.renderChatsSectionRows || cloudChatsWorkspace
                ? `${
                    testIds?.coworkWorkspace?.(chatsOwner.localId) ??
                    `remote-control-cowork-workspace-${chatsOwner.localId}`
                  }-section`
                : (testIds?.coworkWorkspace?.(chatsOwner.localId) ??
                  `remote-control-cowork-workspace-${chatsOwner.localId}`),
            sectionToggle:
              testIds?.chatsSectionToggle ??
              'remote-control-chats-section-toggle',
            sectionSettings:
              testIds?.chatsSectionSettings ??
              'remote-control-chats-section-settings',
            sectionMenu:
              testIds?.chatsSectionMenu ?? 'remote-control-chats-section-menu',
            sectionMenuContent:
              testIds?.chatsSectionMenuContent ??
              'remote-control-chats-section-menu-content',
            sectionShowAll:
              testIds?.chatsSectionShowAll ??
              'remote-control-chats-section-show-all',
            sectionCreateChat:
              testIds?.chatsSectionCreateChat ??
              'remote-control-chats-section-new-chat',
            sectionContent: testIds?.chatsSectionContent,
            chatRow: testIds?.standaloneChatRow,
          }}
          renderRows={
            cloudChatsWorkspace
              ? ({ collapsed }): ReactNode =>
                  cloudChatsRows.length === 0
                    ? null
                    : renderWorkspaceList(
                        [{ ...cloudChatsWorkspace, collapsed }],
                        {
                          hiddenWorkspacesToggle: `${hiddenWorkspacesToggleId}-chats`,
                        },
                        false,
                        false,
                        true,
                      )
              : props.renderChatsSectionRows
          }
          hasSelectedRow={
            cloudChatsWorkspace
              ? selection?.kind === 'worktree' &&
                selection.workspaceLocalId === cloudChatsWorkspace.localId &&
                cloudChatsRows.some(
                  (worktree) => worktree.localId === selection.worktreeLocalId,
                )
              : props.chatsSectionHasSelectedRow
          }
          rowsEmpty={
            cloudChatsWorkspace
              ? cloudChatsRows.length === 0
              : props.chatsSectionEmpty
          }
          renderHeaderMenuItems={
            cloudChatsWorkspace
              ? undefined
              : (): ReactNode => (
                  <SidebarChatsSectionMenuItems
                    mode={chatsOwner.itemSortMode}
                    sortLabel={`Sort ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()} by`}
                    onSort={(mode): void => {
                      void sectionsStore.setSortMode('chats', mode);
                    }}
                    onShare={
                      props.onShareChatsTemplate === undefined
                        ? undefined
                        : (): void =>
                            props.onShareChatsTemplate?.(chatsOwner.localId)
                    }
                    onImport={
                      props.onImportSession === undefined
                        ? undefined
                        : (): void =>
                            props.onImportSession?.(chatsOwner.localId)
                    }
                  />
                )
          }
          headerActionsDisabled={
            cloudChatsWorkspace
              ? pendingCloudChat !== null
              : props.chatsSectionPending === true
          }
          stickyHeader={props.scrollOwner === 'host'}
          maxEntries={CHATS_SECTION_VISIBLE_ENTRIES}
          onCreateChat={
            cloudChatsWorkspace
              ? createCloudChatsChat
              : props.onCreateChatsSectionChat
          }
        />
      </div>
    ) : null;

  const canAddWorkspace =
    props.onCreateWorkspace !== undefined ||
    props.onOpenCreateWorkspaceOverride !== undefined;
  const belowChatsHeader =
    props.scrollOwner !== 'host' && chatsSection !== null;
  const sectionFollowsChats = (section: SidebarSectionId): boolean =>
    shownSections.indexOf('chats') !== -1 &&
    shownSections.indexOf('chats') < shownSections.indexOf(section);
  const listedProjectIds = projectVisibilityOptions
    .map((option) => option.id)
    .filter((id) => !hiddenProjectIds.includes(id));
  const onImportSession = props.onImportSession;
  const projectsImportTarget =
    onImportSession !== undefined && listedProjectIds.length === 1
      ? listedProjectIds[0]
      : undefined;
  const renderProjectsMenuItems = (close: () => void): ReactNode => (
    <>
      {props.renderProjectCreationMenuItems?.(close)}
      <SidebarSortMenuItems
        mode={projectSortMode}
        testIdPrefix="sidebar-projects-sort"
        label="Sort projects by"
        onSelect={(mode): void => {
          void sectionsStore.setSortMode('projects', mode);
          close();
        }}
        divider={false}
        dividerAfter={projectsImportTarget !== undefined}
      />
      {projectsImportTarget !== undefined && (
        <MenuItem
          data-testid="workspace-import-session-menu-item"
          onClick={(): void => {
            close();
            onImportSession?.(projectsImportTarget);
          }}
        >
          <MenuItemIcon>
            <DownloadIcon />
          </MenuItemIcon>
          <span className="truncate">Import session…</span>
        </MenuItem>
      )}
      <SidebarProjectVisibilityMenuItems
        options={projectVisibilityOptions}
        hiddenWorkspaceIds={hiddenProjectIds}
        onChange={(next): void => {
          const nextHidden = new Set(next);
          for (const option of projectVisibilityOptions) {
            const hidden = nextHidden.has(option.id);
            if (hidden === hiddenProjectIds.includes(option.id)) continue;
            void sectionsStore.setProjectVisible(option.id, !hidden);
          }
        }}
      />
    </>
  );
  const projectsEmpty =
    projectsListEmpty || projectsPartitionEmpty || contentState === 'empty';
  const workspacesHeader = (
    <RailSectionHeader
      kind="projects"
      label={WORKSPACE_LABEL_PLURAL}
      empty={projectsEmpty}
      touchTargets={touch}
      expanded={!workspacesSectionCollapsed}
      chevronTestId="remote-control-workspaces-chevron"
      toggleProps={
        props.workspacesSectionCollapsible
          ? {
              'data-onboarding-anchor': 'sidebar-workspaces',
              'data-sidebar-projects-return-focus': '',
              'data-testid':
                testIds?.workspacesSectionToggle ??
                'remote-control-workspaces-section-toggle',
              'aria-label': workspacesSectionCollapsed
                ? 'Expand projects'
                : 'Collapse projects',
              onClick: (event): void => {
                const next = !workspacesSectionCollapsed;
                setWorkspacesSectionCollapsed(next);
                if (event.detail > 0) event.currentTarget.blur();
              },
            }
          : undefined
      }
      data-testid="remote-control-workspaces-header"
      data-sidebar-projects-header=""
      data-sidebar-header-resting={workspacesHeaderRest.resting || undefined}
      onPointerEnter={workspacesHeaderRest.onPointerEnter}
      onPointerMove={workspacesHeaderRest.onPointerMove}
      onFocusCapture={workspacesHeaderRest.onFocusCapture}
      onKeyDownCapture={workspacesHeaderRest.onKeyDownCapture}
      resting={workspacesHeaderRest.resting}
      sticky={!props.renderProjectsBand}
      belowChats={belowChatsHeader && sectionFollowsChats('projects')}
      style={
        props.scrollOwner === 'host'
          ? { paddingRight: RAIL_SECTION_HEADER_PADDING_RIGHT }
          : undefined
      }
      menuOpen={workspacesMenuOpen}
      onMenuOpenChange={setWorkspacesMenuOpen}
      menuTestId={
        testIds?.workspacesSectionMenu ?? 'remote-control-workspaces-menu'
      }
      menuContentTestId={
        testIds?.workspacesSectionMenuContent ??
        'remote-control-workspaces-menu-content'
      }
      menuFiltered={projectsFiltered}
      actions={selectionActionsFor('projects')}
      renderMenuItems={
        !worktreeBulk.binding.enabled && !workEntryBulk.binding.enabled
          ? renderProjectsMenuItems
          : (close): ReactNode => (
              <>
                {renderProjectsMenuItems(close)}
                <MenuDivider />
                <MenuItem
                  onClick={() => {
                    close();
                    startSelection('projects');
                  }}
                >
                  <MenuItemIcon>
                    <ListChecks />
                  </MenuItemIcon>
                  Select
                </MenuItem>
              </>
            )
      }
      onCreate={
        canAddWorkspace
          ? (anchor): void => {
              if (props.onOpenCreateWorkspaceOverride?.(anchor) === true)
                return;
              if (props.onCreateWorkspace) setCreateOpen(true);
            }
          : undefined
      }
      createTestId={testIds?.addWorkspace ?? 'remote-control-add-workspace'}
      createDataAttrs={props.addWorkspaceButtonDataAttrs}
      createRevealed={props.addWorkspaceRevealed === true || projectsEmpty}
    />
  );

  const searchPresentation = sidebarNavItemPresentation(
    <SearchIcon size={16} />,
    'Search',
    chatSearchRevealed,
    touch,
    navStrip,
  );
  const navSearchRow = chatSearchInNav && (
    <NavItemTooltip label="Search" compact={navStrip}>
      <ControlButton
        ref={chatSearchToggleRef}
        onClick={toggleChatSearch}
        aria-expanded={chatSearchRevealed}
        aria-controls={chatSearchRevealed ? chatSearchInputId : undefined}
        aria-label={searchPresentation.ariaLabel}
        data-testid="remote-control-sidebar-chat-search-toggle"
        {...(navStrip
          ? {
              presentation: 'sidebar-icon',
              appearance: { selected: chatSearchRevealed },
            }
          : {
              presentation: 'sidebar-nav',
              appearance: { selected: chatSearchRevealed, touchTarget: touch },
            })}
      >
        {searchPresentation.content}
      </ControlButton>
    </NavItemTooltip>
  );
  const navItems = (
    <>
      {!navScrolls && navSearchRow}
      {navRegions.mainNav.map((key) => (
        <SidebarNavItemRow
          key={key}
          navKey={key}
          action={navActionFor(navItemActions, key)}
          touch={touch}
          compact={navStrip}
          onNavigateHref={props.onNavigateHref}
          {...(key === 'plugins' && recommendedCue !== null
            ? { attention: recommendedCue }
            : {})}
        />
      ))}
      {props.currentDestination && (
        <SidebarCurrentDestinationRow
          destination={props.currentDestination}
          touch={touch}
          compact={navStrip}
          onNavigateHref={props.onNavigateHref}
        />
      )}
      {commandChrome &&
        (navRegions.more.length > 0 ||
          props.onCustomizeSidebar !== undefined) && (
          <MoreMenu
            touch={touch}
            compact={navStrip}
            itemKeys={navRegions.more}
            itemActions={navItemActions}
            onNavigateHref={props.onNavigateHref}
            {...(props.onCustomizeSidebar === undefined
              ? {}
              : { onCustomize: props.onCustomizeSidebar })}
          />
        )}
    </>
  );
  const navStripHasItems =
    chatSearchInNav ||
    navRegions.mainNav.length > 0 ||
    props.currentDestination !== undefined ||
    navRegions.more.length > 0 ||
    props.onCustomizeSidebar !== undefined;

  const chatsNode = (
    <>
      {chatsSectionLoading && (
        <div
          className={
            contentState === 'waiting' ? 'contents invisible' : 'contents'
          }
          aria-hidden={contentState === 'waiting' ? true : undefined}
        >
          {ownsScroll && sectionGap}
          <SidebarChatsSkeleton
            rowStatusPlacement={props.chatsRowStatusPlacement}
          />
        </div>
      )}
      {contentState === 'ready' && !chatsSectionLoading && chatsSection}
    </>
  );
  const sharedNode = (
    <>
      {((contentState === 'ready' && sharedSections.length > 0) ||
        props.sharedWithMeNotices) && (
        <section
          data-testid="remote-control-shared-with-me-section"
          aria-labelledby="portal-shared-with-me-heading"
          className="contents"
          data-sidebar-flow-section=""
        >
          {sectionGap}
          <RailSectionHeader
            kind="projects"
            label={SHARED_WITH_YOU_SECTION_LABEL}
            touchTargets={touch}
            belowChats={
              belowChatsHeader &&
              sectionFollowsChats('shared') &&
              contentState === 'ready'
            }
            id="portal-shared-with-me-heading"
            data-testid="remote-control-shared-with-me-header"
          />
          {props.sharedWithMeNotices}
          {contentState === 'ready' && sharedSections.length > 0 && (
            <Stack gap="tight">
              {renderWorkspaceList(
                sharedSections,
                {
                  root: 'remote-control-shared-with-me-list',
                  hiddenWorkspacesToggle:
                    'remote-control-shared-with-me-hidden-toggle',
                },
                true,
              )}
            </Stack>
          )}
        </section>
      )}
      {props.sharedWithYouSection}
    </>
  );
  const projectsNode = (
    <>
      {props.renderProjectsBand ? (
        props.renderProjectsBand(workspacesHeader)
      ) : (
        <>
          {sectionGap}
          {workspacesHeader}
        </>
      )}
      <div className="contents" data-testid={testIds?.workspacesSection}>
        {props.workspacesSectionCollapsible &&
        workspacesSectionCollapsed ? null : railLoading ? (
          <div
            className={contentState === 'waiting' ? 'invisible' : undefined}
            aria-hidden={contentState === 'waiting' ? true : undefined}
          >
            <SidebarProjectsSkeleton
              testId={testIds?.loading}
              rowStatusPlacement={props.chatsRowStatusPlacement}
            />
          </div>
        ) : contentState === 'empty' &&
          props.projectsUnavailable !== true &&
          (props.pendingProjects?.length ?? 0) === 0 &&
          (props.unavailableProjects?.length ?? 0) === 0 ? null : (
          <div
            className={
              props.scrollOwner === 'host'
                ? 'sidebar-workspaces-rows-clip flex flex-col gap-1 pb-1'
                : 'flex flex-col gap-1'
            }
            {...(props.scrollOwner === 'host'
              ? { 'data-sidebar-workspaces-rows': '' }
              : {})}
          >
            {renderWorkspaceList(
              ownedSections,
              {
                root: testIds?.workspaceList,
                hiddenWorkspacesToggle: hiddenWorkspacesToggleId,
              },
              false,
              chatsOwner !== undefined,
            )}
            {showStandaloneChats && (
              <StandaloneChatsSidebarSection
                snapshot={scopedSnapshot}
                {...standaloneChatArchiveProps(false)}
                {...collaborateLiveProps(false)}
                selectedStandaloneChatId={
                  selection?.kind === 'standalone-chat'
                    ? selection.standaloneChatId
                    : null
                }
                touchTargets={touch}
                onSelectChat={(standaloneChatId) =>
                  onSelect({ kind: 'standalone-chat', standaloneChatId })
                }
                testIds={{
                  root:
                    testIds?.standaloneChatList ??
                    'remote-control-standalone-chat-list',
                  folderToggle:
                    testIds?.standaloneChatFolderToggle ??
                    'remote-control-default-folder-toggle',
                  chatRow: testIds?.standaloneChatRow,
                }}
              />
            )}
          </div>
        )}
        {props.workspacesSectionCollapsible &&
          !workspacesSectionCollapsed &&
          !railLoading &&
          props.additionalRows}
      </div>
    </>
  );
  const botsNode = props.botsSection && (
    <>
      <div
        data-sidebar-flow-section=""
        aria-hidden="true"
        className={
          !ownsScroll && (activityAttached || shownSections[0] === 'bots')
            ? 'h-2.75'
            : 'h-3'
        }
      />
      {props.botsSection}
    </>
  );
  const sectionNodes: Readonly<Record<SidebarSectionId, ReactNode>> = {
    bots: botsNode,
    chats: chatsNode,
    shared: sharedNode,
    projects: projectsNode,
  };
  const treeSections = activityAttached
    ? shownSections.filter((section) => section !== 'bots')
    : shownSections;
  const workspaceTree = (
    <>
      {treeSections.map((section) => (
        <Fragment key={section}>{sectionNodes[section]}</Fragment>
      ))}
      {props.listFooter}
    </>
  );

  const headerSearchButton = (
    <TitlebarIconButton
      ref={chatSearchToggleRef}
      icon={SearchIcon}
      onClick={toggleChatSearch}
      aria-label="Search chats"
      aria-expanded={chatSearchRevealed}
      aria-controls={chatSearchRevealed ? chatSearchInputId : undefined}
      data-testid="remote-control-sidebar-chat-search-toggle"
      holdHoverWhenExpanded
    />
  );
  const footerCallout = (
    <div
      data-testid="sidebar-footer-callout"
      className="relative flex shrink-0 flex-col gap-2 px-1.5 pb-1.5 pt-2 empty:hidden"
    >
      <SidebarAutoDeleteNotice />
      {bulk.notice}
      {props.footerCallout}
    </div>
  );

  const selectionToolbar = (
    <div className="pointer-events-none absolute inset-x-2 bottom-2 z-sticky">
      <SidebarSelectionToolbar
        count={chatSearchActive ? 0 : bulk.selectionCount}
        items={bulk.toolbarItems}
        onCancel={bulk.exitSelection}
      />
    </div>
  );
  const chromeScrolls = fillsParent && ownsScroll;
  const topChrome = (
    <>
      {(props.headerSlot || activityToggleInHeader) && (
        <div
          data-testid="remote-control-sidebar-header"
          className="relative flex h-11 shrink-0 items-center gap-2 px-3"
        >
          <div className="flex min-w-0 flex-1 items-center">
            {props.headerSlot}
          </div>
          {chatSearchInHeader && headerSearchButton}
          {activityToggleInHeader && (
            <SidebarActivityModeToggle
              host={activityHost}
              capabilities={capabilities}
            />
          )}
        </div>
      )}
      {props.contextRowSlot &&
        (activityToggleInContextRow || chatSearchInContextRow ? (
          <SidebarContextHeader
            testId="remote-control-sidebar-context-row"
            action={
              <>
                {activityToggleInContextRow && (
                  <SidebarActivityModeToggle
                    host={activityHost}
                    capabilities={capabilities}
                  />
                )}
                {chatSearchInContextRow && headerSearchButton}
              </>
            }
          >
            {props.contextRowSlot}
          </SidebarContextHeader>
        ) : (
          <div
            data-testid="remote-control-sidebar-context-row"
            className="relative flex shrink-0 px-2 pt-2"
          >
            {props.contextRowSlot}
          </div>
        ))}
      {(commandChrome ||
        chatSearchInNav ||
        (!navRowsScroll &&
          (navRegions.mainNav.length > 0 || props.currentDestination))) && (
        <div
          ref={navBlockRef}
          data-testid="remote-control-sidebar-menu-block"
          onFocusCapture={(event): void => {
            if (event.target instanceof HTMLElement) {
              focusedNavRef.current = event.target;
            }
          }}
          className={`relative flex shrink-0 flex-col gap-px px-2 pt-2 ${navRowsScroll ? 'pb-px' : ''}`}
        >
          {commandChrome && (
            <Tooltip
              label={props.createTaskTooltip}
              disabled={props.createTaskTooltip === undefined}
              className="w-full"
            >
              <SidebarNavRow
                onClick={props.onCreateTask}
                disabled={!props.onCreateTask}
                data-testid="remote-control-create-task"
                aria-current={props.createTaskActive ? 'page' : undefined}
                data-selected={props.createTaskActive || undefined}
                selected={props.createTaskActive === true}
                touchTarget={touch ? 'always' : 'none'}
                icon={<EditBigIcon size={16} />}
              >
                New task
              </SidebarNavRow>
            </Tooltip>
          )}
          {navScrolls && navSearchRow}
          {!navRowsScroll && (
            <div
              data-testid={
                navStrip && navStripHasItems
                  ? 'remote-control-sidebar-nav-strip'
                  : undefined
              }
              className={
                navStrip && navStripHasItems
                  ? 'flex min-w-0 items-center gap-1'
                  : 'contents'
              }
            >
              {navItems}
            </div>
          )}
        </div>
      )}
    </>
  );
  const chatSearchField = props.chatSearch && chatSearchVisible && (
    <Surface variant="section" boundary="bottom" className="shrink-0">
      <div className="relative flex shrink-0 items-center gap-1.5 px-2.5 py-1.5">
        <SearchField
          id={chatSearchInputId}
          className="min-w-0 flex-1"
          clearLabel="Clear chat search"
          clearTestId="remote-control-sidebar-chat-search-clear"
          clearOnEscape={false}
          ref={chatSearchInputRef}
          autoFocus={chatSearchDisclosed}
          value={chatSearchQuery}
          onValueChange={setChatSearchQuery}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            if (chatSearchQuery.length > 0) {
              event.stopPropagation();
              setChatSearchQuery('');
              return;
            }
            if (chatSearchDisclosed) {
              event.stopPropagation();
              collapseChatSearch();
              chatSearchToggleRef.current?.focus();
            }
          }}
          placeholder="Search chats"
          aria-label="Search chats"
          data-testid="remote-control-sidebar-chat-search-input"
        />
      </div>
    </Surface>
  );
  const chatSearchResultsPanel = chatSearchActive && props.chatSearch && (
    <Surface
      variant="rail"
      padding="tight"
      data-testid="remote-control-sidebar-chat-search-results"
      className={
        chromeScrolls
          ? undefined
          : 'absolute inset-0 z-10 overflow-y-auto overflow-x-hidden overscroll-contain'
      }
    >
      {props.chatSearch.hydrating === true && (
        <p
          data-testid="remote-control-sidebar-chat-search-syncing"
          role="status"
          className="px-3 py-1 text-xs fg-secondary"
        >
          Syncing chats…
        </p>
      )}
      {chatSearchResults.length === 0 ? (
        props.chatSearch.hydrating === true ? null : (
          <SearchEmptyState
            testId="remote-control-sidebar-chat-search-empty"
            title={
              <>
                No chats match &ldquo;
                <span className={REPLAY_MASK_CLASS}>
                  {chatSearchQuery.trim()}
                </span>
                &rdquo;.
              </>
            }
            actionLabel="Clear search"
            onAction={() => setChatSearchQuery('')}
            actionTestId="remote-control-sidebar-chat-search-clear"
          />
        )
      ) : (
        <ul className="flex flex-col gap-0.5">
          {chatSearchResults.map((result) => (
            <li key={`${result.kind}-${result.chatId}`}>
              <ListRow
                onClick={() => props.chatSearch?.onSelectResult(result)}
                data-testid={`remote-control-sidebar-chat-search-result-${result.chatId}`}
                touchTarget={touch}
                description={
                  <span className={REPLAY_MASK_CLASS}>
                    {result.kind === 'worktree-chat'
                      ? `${result.workspaceName} · ${result.worktreeName}`
                      : result.workspaceName}
                  </span>
                }
              >
                <span className={REPLAY_MASK_CLASS}>{result.title}</span>
              </ListRow>
            </li>
          ))}
        </ul>
      )}
    </Surface>
  );
  const listBody = (
    <>
      {navRowsScroll && (
        <div
          ref={scrollingNavRef}
          data-testid="remote-control-sidebar-scrolling-nav"
          onFocusCapture={(event): void => {
            if (event.target instanceof HTMLElement) {
              focusedNavRef.current = event.target;
            }
          }}
          className="sidebar-new-task-scroll-mask flex flex-col gap-px"
        >
          {navItems}
        </div>
      )}
      {activityAttached && shownSections.includes('bots') && botsNode}
      {activityAttached ? (
        <SidebarActivityModeSwitch
          host={activityHost}
          sections={sectionsStore}
          capabilities={capabilities}
          touch={touch}
          rowStatusPlacement={props.chatsRowStatusPlacement}
          tree={workspaceTree}
          liveSnapshot={scopedSnapshot ?? undefined}
          onModeChange={resetActivityScroll}
        />
      ) : (
        workspaceTree
      )}
    </>
  );
  return (
    <>
      <SidebarChrome
        variant={variant}
        width="full"
        density={touch ? 'touch' : 'default'}
        scroll={props.scrollOwner === 'host' ? 'none' : 'host'}
        fullHeight={false}
        surface="sidebar"
        split={!fillsParent}
        className={className}
        style={style}
        data-testid={testIds?.root}
      >
        {!chromeScrolls && topChrome}
        {!chromeScrolls && chatSearchField}
        <div className="relative min-h-0 flex-1">
          {!chromeScrolls && chatSearchResultsPanel}
          <div
            ref={scrollViewportRef}
            data-testid={testIds?.scroll}
            {...(props.scrollOwner === 'host'
              ? {}
              : { [SIDEBAR_VIEWPORT_ATTR]: '' })}
            inert={!chromeScrolls && chatSearchActive}
            aria-hidden={(!chromeScrolls && chatSearchActive) || undefined}
            className={
              props.scrollOwner === 'host'
                ? undefined
                : 'relative isolate h-full overflow-y-auto overflow-x-hidden overscroll-contain px-2 pb-2'
            }
          >
            {chromeScrolls ? (
              <>
                <div
                  data-testid="remote-control-sidebar-scrolling-chrome"
                  className="-mx-2 flex flex-col"
                >
                  {topChrome}
                  {chatSearchField}
                  {chatSearchResultsPanel}
                </div>
                <div hidden={chatSearchActive}>{listBody}</div>
              </>
            ) : (
              listBody
            )}
          </div>
          {footerCalloutHost === null
            ? selectionToolbar
            : createPortal(
                <div className="relative">{selectionToolbar}</div>,
                footerCalloutHost,
              )}
        </div>
        {slotContainer !== null &&
          createPortal(
            ownedSections.map((workspace) => (
              <div
                key={workspace.localId}
                aria-hidden="true"
                className="pointer-events-auto absolute inset-0"
                data-sidebar-sticky-slot-workspace-id={workspace.localId}
                hidden
              />
            )),
            slotContainer,
          )}
        {ownsScroll && (
          <SidebarProjectsReturn
            ref={projectsPinRef}
            label={WORKSPACE_LABEL_PLURAL}
            testId="remote-control-projects-pin-bottom"
            resolveTarget={() => {
              const viewport = scrollViewportRef.current;
              const header = viewport?.querySelector<HTMLElement>(
                PROJECTS_HEADER_SELECTOR,
              );
              return viewport && header
                ? {
                    viewport,
                    header,
                    focusTarget:
                      header.querySelector<HTMLElement>(
                        '[data-sidebar-projects-return-focus]',
                      ) ?? header,
                  }
                : null;
            }}
          />
        )}
        {footerCallout !== null &&
          (footerCalloutHost === null
            ? footerCallout
            : createPortal(footerCallout, footerCalloutHost))}
        {props.footer && (
          <Surface
            variant="section"
            padding="tight"
            boundary={
              props.footerCallout || bulk.notice !== null ? 'none' : 'top'
            }
            data-testid="remote-control-sidebar-footer"
            className="relative flex shrink-0 items-center"
          >
            {props.footer}
          </Surface>
        )}
      </SidebarChrome>
      {createOpen && props.onCreateWorkspace && (
        <CreateWorkspaceDialog
          mode="remote-clone"
          onCreate={props.onCreateWorkspace}
          onClose={() => setCreateOpen(false)}
          testIds={{
            dialog:
              testIds?.createWorkspaceDialog ??
              'remote-control-create-workspace-dialog',
            remoteUrl: 'remote-control-create-workspace-remote-url',
            submit: 'remote-control-create-workspace-submit',
            error: 'remote-control-create-workspace-error',
          }}
        />
      )}
      {pendingWorkspaceRemoval && props.onDeleteWorkspace && (
        <ConfirmDialog
          title={
            <>
              {pendingWorkspaceRemoval.presentation === 'archive'
                ? 'Archive'
                : 'Delete'}{' '}
              project “
              <span className={REPLAY_MASK_CLASS}>
                {pendingWorkspaceRemoval.name}
              </span>
              ”?
            </>
          }
          message={
            pendingWorkspaceRemoval.presentation === 'archive'
              ? 'It stops appearing in the sidebar and its work is kept on the server.'
              : projectDeletionWarning(pendingRemovalType)
          }
          errorMessage={pendingWorkspaceRemoval.error}
          errorRecordingDisabled
          busy={pendingWorkspaceRemoval.busy}
          busyLabel={
            pendingWorkspaceRemoval.presentation === 'archive'
              ? 'Archiving…'
              : 'Deleting…'
          }
          confirmLabel={
            pendingWorkspaceRemoval.presentation === 'archive'
              ? 'Archive project'
              : 'Delete project'
          }
          destructive={pendingWorkspaceRemoval.presentation === 'delete'}
          dataTestId={
            testIds?.workspaceRemovalConfirm ??
            'remote-control-remove-workspace-confirm'
          }
          onConfirm={() => {
            const pending = pendingWorkspaceRemoval;
            const generation = ownerGeneration;
            setPendingWorkspaceRemoval({
              ...pending,
              busy: true,
              error: null,
            });
            void (async (): Promise<void> => {
              try {
                await props.onDeleteWorkspace?.(pending.workspaceId);
                if (generationRef.current !== generation) return;
                setPendingWorkspaceRemoval(null);
              } catch (error) {
                offerLifecycleJournalQuarantine(error);
                if (generationRef.current !== generation) return;
                const reviewed =
                  pending.presentation === 'delete'
                    ? await reviewProjectDeletion(
                        pending.workspaceId,
                        pending.name,
                        true,
                      )
                    : undefined;
                if (generationRef.current !== generation) return;
                if (reviewed !== undefined && reviewed !== 'clear') {
                  setPendingWorkspaceRemoval(null);
                  return;
                }
                const message =
                  error instanceof Error && error.message
                    ? error.message
                    : `Could not ${pending.presentation} this project.`;
                setPendingWorkspaceRemoval({
                  ...pending,
                  busy: false,
                  error: message,
                });
                offerDeletionDiscard(pending, message, generation, () => {
                  if (generationRef.current === generation)
                    setPendingWorkspaceRemoval(null);
                });
              }
            })();
          }}
          onCancel={() => setPendingWorkspaceRemoval(null)}
        />
      )}
      {standaloneScheduleWarning && (
        <ArchiveScheduleConfirmDialog
          schedules={standaloneScheduleWarning.schedules}
          scope="task"
          onOpenWorkflow={
            archiveImpact?.openWorkflow
              ? (schedule): void => {
                  settleStandaloneScheduleWarning(false);
                  archiveImpact.openWorkflow?.(schedule);
                }
              : undefined
          }
          onConfirm={() => settleStandaloneScheduleWarning(true)}
          onCancel={() => settleStandaloneScheduleWarning(false)}
          {...(archiveImpact?.makeYours
            ? { onMakeYours: () => void makeStandaloneSchedulesYours() }
            : {})}
          madeYoursCount={standaloneScheduleWarning.madeYours ?? 0}
          makingYours={standaloneScheduleWarning.makingYours === true}
          makeYoursError={standaloneScheduleWarning.makeYoursError ?? null}
        />
      )}
      {pendingDelete && props.onArchiveWorktree && (
        <ConfirmDialog
          {...pendingDeleteCopy(pendingDelete)}
          confirmDisabled={pendingDeleteImpact.checking}
          focusCancel={pendingDeleteImpact.schedules.length > 0}
          destructive={
            (pendingDelete.mode ?? pendingDelete.presentation) === 'delete'
          }
          dataTestId={worktreeTestIdsFor(
            pendingDelete.workspaceId,
            pendingDelete.worktreeId,
          )(
            testIds?.worktreeRemovalConfirm,
            'remote-control-delete-worktree-confirm',
          )}
          busy={pendingDeleteStatus === 'busy'}
          errorMessage={
            pendingDeleteStatus === 'failed'
              ? (props.removalFailedMessage ?? "Couldn't remove it. Try again.")
              : null
          }
          errorSource="sidebar-worktree-removal"
          onConfirm={() => {
            const removal = props.onArchiveWorktree?.(
              pendingDelete.workspaceId,
              pendingDelete.worktreeId,
              ...(pendingDelete.mode ? [pendingDelete.mode] : []),
            );
            if (!(removal instanceof Promise)) {
              setPendingDelete(null);
              return;
            }
            setPendingDeleteStatus('busy');
            removal.then(
              () => {
                setPendingDeleteStatus('idle');
                setPendingDelete(null);
              },
              () => setPendingDeleteStatus('failed'),
            );
          }}
          onCancel={() => {
            setPendingDeleteStatus('idle');
            setPendingDelete(null);
          }}
        />
      )}
      {bulk.dialog}
      {settingsDialog &&
        settingsWorkspace &&
        (settingsDialog.detailsOnly === true ||
          (props.onSaveClaudeMd && props.onSaveScripts)) &&
        props.onUpdateWorkspace && (
          <DeferredWorkspaceSettingsDialog
            workspaceName={settingsWorkspace.name}
            projectIdentity={{
              workspaceId: settingsWorkspace.localId,
              kind: settingsWorkspace.type ?? 'single-repo',
              avatarUrl: settingsWorkspace.avatarUrl,
              temporary: settingsWorkspace.temporary,
            }}
            initialTab={settingsDialog.initialTab}
            initialValues={{
              name: settingsWorkspace.name,
              color: settingsWorkspace.color,
              content: settingsDialog.content,
              scripts: settingsDialog.scripts,
              ...(settingsDialog.retentionDays === undefined
                ? {}
                : { deletionRetentionDays: settingsDialog.retentionDays }),
            }}
            retentionNoun="worktrees"
            tabs={
              settingsDialog.detailsOnly === true
                ? ['details', 'danger']
                : ['details', 'claude-md', 'scripts', 'danger']
            }
            tabLabels={{ 'claude-md': 'Instructions' }}
            {...(props.workspaceDangerCopy === undefined
              ? {}
              : {
                  dangerCopy: props.workspaceDangerCopy(
                    settingsWorkspace.localId,
                  ),
                })}
            extraTabs={
              settingsDialog.detailsOnly !== true &&
              (props.renderWorkspaceRepositoriesAccessory ||
                settingsWorkspace.type === 'multi-repo') &&
              settingsWorkspace.owner?.type === 'organization'
                ? [
                    {
                      id: 'repositories',
                      label: 'Repositories',
                      content:
                        settingsWorkspace.type === 'multi-repo' ? (
                          <Stack aria-label="Repositories" as="ul" gap="inline">
                            {settingsWorkspace.repos?.map((repo) => (
                              <li key={repo.id} className="text-s fg-primary">
                                {repo.name}
                              </li>
                            ))}
                          </Stack>
                        ) : (
                          props.renderWorkspaceRepositoriesAccessory?.(
                            settingsWorkspace.localId,
                            () => setSettingsDialog(null),
                            async (id): Promise<void> => {
                              for (
                                let attempt = 0;
                                attempt < 100;
                                attempt += 1
                              ) {
                                if (generationRef.current !== ownerGeneration)
                                  throw new Error('The settings owner changed');
                                const current = openSettingsRef.current;
                                if (
                                  current.snapshot.workspaces.some(
                                    (item) => item.localId === id,
                                  )
                                ) {
                                  current.open(id, 'repositories');
                                  return;
                                }
                                await new Promise<void>((resolve) =>
                                  setTimeout(resolve, 100),
                                );
                              }
                              throw new Error(
                                'The destination has not reached the sidebar',
                              );
                            },
                          )
                        ),
                    },
                  ]
                : undefined
            }
            scriptsAccessory={props.renderWorkspaceScriptsAccessory?.(
              settingsWorkspace.localId,
            )}
            claudeMdCopy={{
              title: 'Instructions',
              description:
                'Shared instructions for agents working in this project.',
              placeholder:
                'Add instructions for agents working in this project',
            }}
            onBeforeDelete={() =>
              reviewProjectDeletion(
                settingsWorkspace.localId,
                settingsWorkspace.name,
              )
            }
            onDelete={
              props.onDeleteWorkspace &&
              workspaceRemovalOf(settingsWorkspace.localId) !== false &&
              props.isWorkspaceCommandDisabled?.(settingsWorkspace.localId) !==
                true
                ? async (): Promise<void | 'cancelled'> => {
                    const generation = ownerGeneration;
                    try {
                      await props.onDeleteWorkspace?.(
                        settingsWorkspace.localId,
                      );
                    } catch (error) {
                      offerLifecycleJournalQuarantine(error);
                      const reviewed = await reviewProjectDeletion(
                        settingsWorkspace.localId,
                        settingsWorkspace.name,
                        true,
                      );
                      if (reviewed === 'deleted') return;
                      if (reviewed === 'cancelled') return reviewed;
                      offerDeletionDiscard(
                        {
                          workspaceId: settingsWorkspace.localId,
                          name: settingsWorkspace.name,
                          presentation: 'delete',
                        },
                        error instanceof Error && error.message
                          ? error.message
                          : 'Could not delete this project.',
                        generation,
                        () => {
                          if (generationRef.current === generation)
                            setSettingsDialog(null);
                        },
                      );
                      throw error;
                    }
                  }
                : undefined
            }
            onSave={async ({
              name,
              color,
              content,
              scripts,
              deletionRetentionDays,
            }) => {
              const workspace = settingsWorkspace;
              const generation = ownerGeneration;
              const patch: { name?: string; color?: string } = {};
              if (name !== workspace.name) patch.name = name;
              if (color !== undefined && color !== workspace.color)
                patch.color = color;
              if (patch.name !== undefined || patch.color !== undefined) {
                const requestSnapshotVersion =
                  currentWorkspaceSnapshot.current.version;
                await props.onUpdateWorkspace?.(workspace.localId, patch);
                if (generationRef.current !== generation) return;
                const authoritativeSnapshot = currentWorkspaceSnapshot.current;
                const liveAfterRequest = authoritativeSnapshot.workspaces.find(
                  (item) => item.localId === workspace.localId,
                );
                setPendingWorkspaceMetadata((current) => {
                  const pending = {
                    ...current[workspace.localId],
                  };
                  if (patch.name !== undefined) {
                    const alreadyReconciled =
                      authoritativeSnapshot.version !==
                        requestSnapshotVersion &&
                      liveAfterRequest !== undefined &&
                      (liveAfterRequest.name === patch.name ||
                        liveAfterRequest.name !== workspace.name);
                    if (alreadyReconciled) delete pending.name;
                    else {
                      pending.name = {
                        value: patch.name,
                        before: workspace.name,
                        afterSnapshotVersion: authoritativeSnapshot.version,
                      };
                    }
                  }
                  if (patch.color !== undefined) {
                    const alreadyReconciled =
                      authoritativeSnapshot.version !==
                        requestSnapshotVersion &&
                      liveAfterRequest !== undefined &&
                      (liveAfterRequest.color === patch.color ||
                        liveAfterRequest.color !== workspace.color);
                    if (alreadyReconciled) delete pending.color;
                    else {
                      pending.color = {
                        value: patch.color,
                        before: workspace.color,
                        afterSnapshotVersion: authoritativeSnapshot.version,
                      };
                    }
                  }
                  const next = { ...current };
                  if (pending.name || pending.color)
                    next[workspace.localId] = pending;
                  else delete next[workspace.localId];
                  return next;
                });
                setSettingsDialog((current) =>
                  current?.workspace.localId === workspace.localId
                    ? {
                        ...current,
                        workspace: { ...workspace, ...patch },
                      }
                    : current,
                );
              }
              if (content !== settingsDialog.content) {
                await props.onSaveClaudeMd?.(workspace.localId, content);
                if (generationRef.current !== generation) return;
                setSettingsDialog((current) =>
                  current?.workspace.localId === workspace.localId
                    ? { ...current, content }
                    : current,
                );
              }
              if (
                settingsDialog.retentionDays !== undefined &&
                deletionRetentionDays !== undefined &&
                Number.isInteger(deletionRetentionDays) &&
                deletionRetentionDays !== settingsDialog.retentionDays
              ) {
                await props.onSaveWorkspaceArchiveRetention?.(
                  workspace.localId,
                  deletionRetentionDays,
                );
                if (generationRef.current !== generation) return;
                setSettingsDialog((current) =>
                  current?.workspace.localId === workspace.localId
                    ? { ...current, retentionDays: deletionRetentionDays }
                    : current,
                );
              }
              const normalizedScripts = scriptsForSave(
                settingsDialog.scripts,
                scripts,
              );
              if (normalizedScripts)
                await props.onSaveScripts?.(
                  workspace.localId,
                  normalizedScripts,
                );
            }}
            onClose={() => {
              props.onCancelProjectDeletionReview?.();
              setSettingsDialog(null);
            }}
            testIds={{
              dialog: 'remote-control-workspace-settings-dialog',
              nameInput: 'remote-control-workspace-name-input',
              colorSwatches: 'remote-control-workspace-color-swatches',
              claudeMdTextarea: 'remote-control-workspace-claude-md-textarea',
              scriptInput: (key) => `remote-control-workspace-script-${key}`,
              danger: 'remote-control-workspace-settings-danger',
              error: 'remote-control-workspace-settings-error',
              save: 'remote-control-workspace-settings-save',
            }}
          />
        )}
    </>
  );
}
