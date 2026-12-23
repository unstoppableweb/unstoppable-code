'use client';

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
import type { ArchiveScheduleImpact } from '@canopy/protocol/automations';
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
  NO_CHATS_YET_LABEL,
  NO_PROJECTS_YET_LABEL,
  SidebarNoneFoundRow,
  STICKY_WORKSPACE_SLOT_SELECTOR,
  SHARED_WITH_YOU_SECTION_LABEL,
  useBotFirstSectionLines,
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
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  isSidebarActivityAvailable,
  withSidebarActivitySpaceMute,
  type SidebarActivityHost,
} from './sidebar-activity-host';
import { SidebarActivityModeSwitch } from './SidebarActivityModeView';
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

/**
 * How many chats the hoisted Chats section lists before "Show all".
 *
 * THE cap, not a copy of desktop's: the desktop host imports this rather
 * than declaring its own, so the shared section and the host that caps its
 * own rows cannot drift apart. An earlier revision had two constants and
 * a comment claiming they were shared, which they were not — this file's
 * symbol was never exported from the package barrel, so the host could not
 * have imported it.
 */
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

/**
 * Minimal structural snapshot consumed by the consolidated sidebar. It
 * deliberately excludes unrelated session collections so browser-local
 * projections need not masquerade as the full protocol session model.
 */
export interface SidebarSurfaceSnapshot extends StandaloneChatsSidebarSnapshot {
  readonly workspaces: readonly SidebarWorkspace[];
  readonly worktrees: readonly SnapshotWorktree[];
  /** Per-chat attention rolled up onto worktree rows (waiting questions). */
  readonly chatSummaries?: WorkspaceSectionsSnapshot['chatSummaries'];
}

type WorktreeTestId =
  | string
  | ((workspaceLocalId: string, worktreeLocalId: string) => string);

export interface SidebarSurfaceTestIds {
  readonly root?: string;
  readonly scroll?: string;
  readonly loading?: string;
  readonly empty?: string;
  readonly workspaceList?: string;
  readonly workspaceSection?: string | ((workspaceLocalId: string) => string);
  /** The project header itself; pinned copies suffix their own ids. */
  readonly workspaceHeader?: (workspaceLocalId: string) => string;
  /**
   * The header's name button that toggles collapse; pinned copies suffix it.
   * Receives the workspace type so a host can keep per-kind legacy ids.
   */
  readonly workspaceToggle?: (
    workspaceLocalId: string,
    workspaceType: string,
  ) => string;
  /** The header's sortable wrapper, in flow and around each pinned copy. */
  readonly workspaceSortableHeader?: (workspaceLocalId: string) => string;
  /** The header's hover-revealed options button; pinned copies suffix it. */
  readonly workspaceOptionsButton?: string;
  /** The header's right-click / options menu; pinned copies suffix it. */
  readonly workspaceContextMenu?: string;
  /** The line an expanded project with no rows shows in their place. */
  readonly workspaceEmpty?: (workspaceLocalId: string) => string;
  /** The Projects section (header and list) inside the rail. */
  readonly workspacesSection?: string;
  /** The Projects section's collapse toggle. */
  readonly workspacesSectionToggle?: string;
  /** The Chats section and its header controls; hosts map their own ids. */
  readonly chatsSection?: string;
  readonly chatsSectionToggle?: string;
  readonly chatsSectionSettings?: string;
  readonly chatsSectionMenu?: string;
  readonly chatsSectionMenuContent?: string;
  readonly chatsSectionShowAll?: string;
  readonly chatsSectionCreateChat?: string;
  /** The `None found` row an empty Chats section lists. */
  readonly chatsSectionEmpty?: string;
  /** The Chats section's rows container. */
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
  /** "Collaborate live…", live share (CAN-10120, CAN-10741). */
  readonly worktreeActionShare?: WorktreeTestId;
  /** The branch-grouping item (group/ungroup with base or children). */
  readonly worktreeActionGrouping?: WorktreeTestId;
  readonly worktreeRemoval?: WorktreeTestId;
  /** The destructive (Delete) removal item, where a host tells it apart from Archive. */
  readonly worktreeDeletion?: WorktreeTestId;
  readonly worktreeDirectRemoval?: WorktreeTestId;
  /** The hover-revealed Show chip on a hidden row. */
  readonly worktreeDirectShow?: WorktreeTestId;
  /** Prefix for a row's notification choices and their status line. */
  readonly worktreeNotifications?: WorktreeTestId;
  readonly worktreeRemovalConfirm?: WorktreeTestId;
  readonly worktreeBatchRemovalDialog?: string;
  /** The Work Entry batch dialog; defaults to `work-entry-batch-removal-dialog`. */
  readonly workEntryBatchRemovalDialog?: string;
  readonly workspaceRemovalConfirm?: string;
  readonly coworkWorkspace?: (workspaceLocalId: string) => string;
  readonly standaloneChatList?: string;
  readonly standaloneChatFolderToggle?: string;
  readonly standaloneChatRow?: (chatLocalId: string) => string;
}

/**
 * Host wiring for the sidebar chat search (CAN-1990). The host builds the
 * flat candidate inventory (worktree chat summaries + standalone chats) via
 * `buildSidebarChatSearchCandidates` and handles result selection; the
 * surface owns the query state, filtering, and result presentation.
 */
export interface SidebarChatSearchHost {
  readonly candidates: readonly SidebarChatSearchResult[];
  /**
   * True while the batched chat-summary hydration is still in flight —
   * results may be incomplete, so the results view shows a syncing hint.
   */
  readonly hydrating?: boolean;
  readonly onSelectResult: (result: SidebarChatSearchResult) => void;
}

/** Host-provided action that enables one sidebar nav item. */
export interface SidebarNavItemAction {
  /**
   * Renders the item as a real link. The surface is router-agnostic (ui-app
   * must not import `next/link`), so this is a plain anchor; hosts that need
   * client-side routing supply `onSelect` instead of (or alongside) `href`.
   */
  readonly href?: string;
  /** Invoked when the item is activated (pointer or keyboard). */
  readonly onSelect?: () => void;
  /** Marks the item as the current destination. */
  readonly active?: boolean;
  /**
   * Invoked instead of `onSelect` when the current item is activated: it
   * returns the section to its root, the same as entering it fresh (see
   * `activateSidebarNavItem`). An `href` item routes to its href either way,
   * which for a URL host is already the section's root. `attention` is whether
   * the item's dot showed: the root must then show what it points at.
   */
  readonly onReturnToRoot?: (attention: boolean) => void;
}

export interface SidebarSurfaceProps {
  /**
   * Layout SHAPE. A `'rail'` is a fixed-width column; a `'drawer'` fills its
   * parent. This is deliberately not a statement about the input device — see
   * `pointer`.
   */
  readonly variant: 'rail' | 'drawer';
  /**
   * Hit-target sizing. Defaults to whatever `variant` implies — a drawer is a
   * phone surface, a rail is not — so hosts that never think about it are
   * unchanged.
   *
   * It is a separate axis because one real host needs the two to disagree: the
   * desktop rail nests this surface inside its own scroll area, which is
   * drawer-shaped, on a mouse-and-keyboard machine. Folded into `variant`, it
   * had to choose between the wrong layout and 44px touch rows under a mouse
   * pointer, and chose the latter.
   */
  readonly pointer?: 'fine' | 'coarse';
  readonly snapshot: SidebarSurfaceSnapshot;
  /**
   * Identity token for the host's authoritative workspace projection. Hosts
   * that derive the rendered snapshot (for example, by overlaying local
   * collapse state) pass the source workspace collection so presentation-only
   * rerenders do not look like a newly applied workspace snapshot.
   */
  readonly workspaceSnapshotVersion?: object;
  readonly selection: SidebarSelection;
  /** Host-owned targets, including newly added projects, archives, and flat chats. */
  readonly projectListRetainedWorkspaceIds?: readonly (
    | string
    | null
    | undefined
  )[];
  /**
   * Baseline for chrome that addresses no particular row, and the fallback for
   * `capabilitiesFor`.
   */
  readonly capabilities: CanopyCapabilities;
  /**
   * Per-row capability resolution, addressed by any workspace or worktree local
   * id. Supplied by hosts whose client fronts more than one backend; omitted
   * (the desktop host), every row falls back to `capabilities`.
   */
  readonly capabilitiesFor?: (localId: string) => CanopyCapabilities;
  /**
   * Identity of whatever currently supplies the command handlers, for hosts
   * that can swap it under a mounted rail.
   *
   * The web rail hands down a different set of mutation handlers depending on
   * whether `/chat` owns the live session, and it does that WITHOUT
   * remounting, so the user keeps their search and menus across the handoff.
   * The command-bound dialogs cannot come along: their handler may be gone on
   * the other side, and confirming one then silently does nothing. Change this
   * value whenever the handler set changes and those dialogs reset.
   *
   * Omit it on a host with one permanent owner (the desktop app).
   */
  readonly dataOwnerId?: string;
  readonly contentState: 'waiting' | 'loading' | 'empty' | 'ready';
  /** Reserve Chats while loading, before the host has rows or callbacks. */
  readonly loadingChatsSection?: boolean;
  /**
   * The rail is ready but its Chats section's own data has not arrived. Chats
   * shows its skeleton, holding the section's place, while Projects already
   * lists its rows: a project list the host has is never hidden behind a
   * skeleton while another section loads.
   */
  readonly chatsSectionRowsLoading?: boolean;
  /**
   * Header chrome presentation. `'full'` (the default) renders the command
   * entry points — the New Task button and the More menu — alongside the
   * navigation rows. `'navigation-only'` suppresses exactly those two
   * controls for read-only hosts (e.g. the web Plugins section's sidebar),
   * where a permanently disabled New Task button and a menu of dead entries
   * are phantom chrome: omitting the mutation handlers already blocks the
   * commands, but not the controls' presence. Rows, the Workspaces header,
   * and the main-nav items (plain navigation, and only ever rendered for keys
   * the host actually serves) are unaffected.
   */
  readonly chrome?: 'full' | 'navigation-only';
  readonly onSelect: (selection: SidebarSelection) => void;
  readonly onCreateTask?: () => void;
  readonly createTaskTooltip?: string;
  /**
   * Marks the New task row as the current destination, the way desktop selects
   * its New task row while the Home page is showing (web chat parity, slice 6).
   */
  readonly createTaskActive?: boolean;
  readonly onCreateWorkspace?: (
    payload: RemoteControlWorkspaceCreatePayload,
  ) => Promise<WorkspaceCreateResult>;
  /** Additional project types available through the host's create flow. */
  readonly renderProjectCreationMenuItems?: (close: () => void) => ReactNode;
  readonly onOpenCreateWorkspaceOverride?: (
    anchor: HTMLButtonElement,
  ) => boolean;
  /**
   * A creating host returns its result. `undefined`, returned or resolved,
   * means no create was started (a navigation-only rail hands off to another
   * page, or a repair must come first), so no pending row is kept.
   */
  readonly onCreateWorktree?: (
    workspaceLocalId: string,
    sidebarItemGroupId?: string,
    /** `worktreeId` is a client claim; the result's id is authoritative. */
    options?: WorktreeCreateOptions,
  ) => Promise<WorktreeCreateResult | undefined> | undefined;
  readonly itemGroupCommandsFor?: WorkspacesSidebarSectionsProps['itemGroupCommandsFor'];
  /** A paired computer's group commands (CAN-8093). */
  readonly pairedItemGroupCommandsFor?: WorkspacesSidebarSectionsProps['pairedItemGroupCommandsFor'];
  readonly onCreateStandaloneGroupItem?: (
    workspaceLocalId: string,
    groupId: string,
  ) => void;
  readonly onGroupError?: (workspaceLocalId: string, error: unknown) => void;
  /**
   * Archives a standalone chat's whole Work Entry, locked and restorable on
   * desktop (CAN-5461). Offered only for rows whose owning project's
   * capabilities include `standaloneChatArchive` and whose commands are
   * enabled; never in a read-only list or for a cloud project. Settle once
   * the removal is confirmed or failed; the host reports failures.
   */
  readonly onArchiveStandaloneChat?: (
    chat: StandaloneChatsSidebarChat & { readonly projectLocalId: string },
  ) => void | Promise<void>;
  readonly standaloneChatArchiveErrorFor?: StandaloneChatsSidebarSectionProps['archiveErrorFor'];
  readonly onCreateBranchWorktree?: (
    workspaceLocalId: string,
    baseWorktreeLocalId: string,
  ) => void;
  /** Read-only diagnostics, offered for cloud rows when the host supplies it. */
  readonly onShowWorktreeDebugInfo?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /**
   * A handler that returns a promise keeps the confirmation open, busy, until
   * it settles, and shows `removalFailedMessage` in it when it rejects
   * (CAN-6511); one that returns nothing closes it at once.
   */
  readonly onArchiveWorktree?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    mode?: 'archive' | 'delete',
  ) => void | Promise<void>;
  /** What the removal confirmation says when its removal rejects. */
  readonly removalFailedMessage?: string;
  /**
   * Bulk removal (CAN-3975): removes one worktree of a confirmed batch and
   * settles when that removal has finished, rejecting with the reason when
   * it failed. Omitted: rows offer no multi-select, the Select multiple item is
   * absent, and no selection bar renders.
   */
  readonly onRemoveWorktreeInBatch?: RemoveWorktreeInBatch;
  /**
   * The schedules a bulk removal would break, read before its confirm. Absent:
   * the surrounding client's read, if it has one (desktop).
   */
  readonly archiveScheduleImpact?: CanopyClient['archiveScheduleImpact'];
  /**
   * Host facts for a batch confirm row: local work to warn about and a
   * host-only reason the worktree can't be removed right now (desktop: the
   * delete action is disabled or an archive is in flight). Omitted or
   * `undefined`: the shared signals alone decide.
   */
  readonly getWorktreeBatchRemovalFacts?: GetWorktreeBatchRemovalFacts;
  /**
   * The batch confirm offers the keep-local-branch switch, applied to every
   * included worktree. Only hosts whose removal takes a branch choice set it.
   */
  readonly worktreeBatchBranchChoice?: boolean;
  /** The batch dialog opened, changed phase, or closed (`null`). */
  readonly onWorktreeBatchRemovalStateChange?: (
    state: WorktreeBatchRemovalUiState | null,
  ) => void;
  /**
   * Bulk removal of Work Entries (chats): removes one entry of a confirmed
   * batch and settles when that removal has finished, rejecting with the
   * reason when it failed. Omitted: Work Entry rows offer no multi-select.
   */
  readonly onRemoveWorkEntryInBatch?: RemoveWorkEntryInBatch;
  /**
   * Host facts for one Work Entry of a batch: `undefined` when the entry no
   * longer exists, a reason when it can't be removed right now. Hosts that
   * wire {@link onRemoveWorkEntryInBatch} wire this too.
   */
  readonly getWorkEntryBatchRemovalFacts?: GetWorkEntryBatchRemovalFacts;
  /**
   * A Work Entry's pin and done state for the selection's Pin and Mark
   * items. Hosts that wire {@link onSetWorkEntryPinned} or
   * {@link onSetWorkEntryStatus} wire this too.
   */
  readonly getWorkEntryBulkState?: GetWorkEntryBulkState;
  /** The Work Entry row's own Pin to top, for a selection; settles when saved. */
  readonly onSetWorkEntryPinned?: (
    workspaceLocalId: string,
    workEntryId: string,
    pinned: boolean,
  ) => Promise<void>;
  /** The Work Entry row's own Mark done / Mark active, for a selection. */
  readonly onSetWorkEntryStatus?: (
    workspaceLocalId: string,
    workEntryId: string,
    status: 'active' | 'done',
  ) => Promise<void>;
  /** A workspace's deletion-retention window for the Work Entry batch copy. */
  readonly workEntryRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  /** The Work Entry batch dialog opened, changed phase, or closed (`null`). */
  readonly onWorkEntryBatchRemovalStateChange?: (
    state: SidebarBatchRemovalUiState | null,
  ) => void;
  /**
   * The saved notification choice for a row's space, read synchronously from
   * host state on render. `undefined` means the host cannot identify the
   * space, and the row offers no notification choices.
   */
  readonly getWorktreeNotificationSettings?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => SpaceNotificationMenuState | undefined;
  /** A row's menu opened: the host refreshes that space's saved choice. */
  readonly onWorktreeNotificationSettingsRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /** Saves a space's notification choice; `null` clears the override. */
  readonly onSetWorktreeNotificationLevel?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    choice: SpaceNotificationMenuChoice,
  ) => void;
  readonly onDeleteWorkspace?: (
    workspaceLocalId: string,
    mode?: 'archive' | 'delete',
  ) => Promise<void>;
  /**
   * Renders the first-class "Advisor" sidebar item (CAN-2562), mirroring the
   * desktop sidebar. The host gates availability (capability + kill-switch)
   * and owns the overlay; omitted, the row is absent.
   */
  readonly onOpenAppAdvisor?: () => void;
  /** Marks the Advisor navigation row as the current destination. */
  readonly appAdvisorActive?: boolean;
  /**
   * Enables individual sidebar nav items, keyed by the canonical nav keys the
   * desktop sidebar uses (`@canopy/protocol/sidebar`), so both hosts render one
   * vocabulary instead of two hand-maintained lists.
   *
   * A host supplies an action only for the sections that actually exist there
   * (web wires Plugins and Pipelines to its portal routes and Remote Control to
   * its pairing flow; desktop navigates to its own pages). Keys without an
   * action are dropped from both regions —
   * main-nav rows and More entries alike — rather than rendered as dead rows or
   * disabled entries, and the More trigger itself is omitted once its list
   * comes out empty.
   */
  readonly navItemActions?: Partial<
    Record<SidebarNavItemKey, SidebarNavItemAction>
  >;
  /**
   * Client-side routing for the rail's anchors (nav rows, More entries, and
   * the current destination). An unmodified primary click is handed to the
   * host instead of loading a new document; modified and middle clicks keep
   * the browser's link behavior. Omitted (desktop), anchors navigate natively.
   */
  readonly onNavigateHref?: (href: string) => void;
  /**
   * One host-supplied row marking the destination the host is currently
   * showing, for destinations that have no permanent nav row. Rendered in the
   * nav block below the served nav items, always as the current page.
   *
   * Exists so a host whose right-hand pane is showing something the rail
   * cannot otherwise name (web's `/account`, `/organization`, `/admin`, a plan
   * or a run) still has exactly one row *in the rail* carrying
   * `aria-current="page"`, and that row describes what is on screen. The
   * guarantee is scoped to this nav block: a page is free to mark its own
   * current tab the same way in its own nav set (web's account and admin tabs
   * both do), which is conformant because they are distinct nav sets. Hosts
   * whose every destination has a real nav row (desktop, `/chat`) omit the
   * prop and are unchanged.
   */
  readonly currentDestination?: {
    readonly label: string;
    readonly icon?: ReactNode;
    /** Section root; omitted renders a non-interactive row. */
    readonly href?: string;
    readonly testId?: string;
  };
  /**
   * Ordering and the main-nav/More split. Defaults to the same layout a fresh
   * desktop install starts from; the desktop host passes the user's persisted
   * customization.
   */
  readonly navLayout?: SidebarNavLayout;
  /**
   * Host-owned routing for the settings dialog. `initialTab` lets an entry
   * point land directly on one tab — the sidebar's `Share template` opens
   * settings on `'share'` rather than on Details.
   */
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
  /**
   * Host-owned Branch Info: return `true` to take the request (desktop opens
   * its git-aware dialog), `false` to let the shared info dialog open.
   */
  readonly onBranchInfoRequestedOverride?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * Host-owned Set label: return `true` to take the request (desktop opens
   * Branch Info with the label field active), `false` for the shared sheet.
   */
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
      /** Pin the row to the top of its section (desktop sidebar parity). */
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
  /**
   * Stops every script running in a worktree: its menu's Stop running
   * scripts, and the bulk selection's, row by row.
   */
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
  /** Host-owned preflight/modal entry point; shared code owns no workflow UI. */
  readonly onSplitPrRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /** Host-owned availability; omitted/false keeps repository attachment hidden. */
  readonly isAddRepositoryAvailable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * The row holds a saved Add repository attempt to resume or cancel: the
   * item stays enabled through the active-work rule, which the attempt
   * itself may be what keeps busy.
   */
  readonly isAddRepositoryResumable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /** Runtime session state used by the desktop-compatible disabled rule. */
  readonly hasActiveWorktreeSession?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * Host verdict that a row which is not done may still show the hover
   * removal chip (desktop: a clean or freshly created worktree). The shared
   * rail has no local-git state to decide this itself.
   */
  readonly isDirectRemovalAvailable?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * Host-owned rows for a workspace header's right-click menu (also opened
   * by the header's options button). See `WorkspacesSidebarSectionsProps`.
   */
  readonly renderWorkspaceContextMenuItems?: (
    context: WorkspaceContextMenuSlotContext,
  ) => ReactNode;
  /**
   * Whether the host serves a context menu for this workspace. Headers it
   * declines get neither the hover "…" nor a right-click menu. Omitted: every
   * workspace is served when `renderWorkspaceContextMenuItems` is supplied.
   */
  readonly isWorkspaceContextMenuAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  /** Host-driven emphasis on a header's controls (onboarding tour). */
  readonly getWorkspaceHeaderEmphasis?: (
    workspaceLocalId: string,
  ) => WorkspaceHeaderEmphasis | undefined;
  /**
   * Host-owned: the project is pinned to the top of the Projects list (the
   * header's pin mark). The portable snapshot carries no workspace pin, so a
   * host without project pinning omits this and headers show no mark.
   */
  readonly isWorkspacePinned?: (workspaceLocalId: string) => boolean;
  /**
   * Host-owned rows for a worktree's actions menu, placed after Branch info.
   * Omitted hosts get the shared items only.
   */
  readonly getWorktreeExtraMenuItems?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => readonly WorktreeMenuItem[];
  /** Host-owned setup/teardown phase for a row (desktop tracks it live). */
  readonly getWorktreeSetupPhase?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => WorktreeSetupPhase | undefined;
  /**
   * Host-owned: the row's removal is in flight (desktop: teardown and archive
   * capture). The row is muted and inert and offers no removal meanwhile.
   */
  readonly isWorktreeRemovalInProgress?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /** Host veto on listing a snapshot row (desktop: an archive in flight). */
  readonly isWorktreeListed?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * Host-owned Move to organization dialog for a Personal project. Offered
   * only with the `workspaceMoveToOrganization` capability and when
   * `isWorkspaceMoveToOrganizationAvailable` returns `true` for the project.
   */
  readonly onMoveWorkspaceToOrganizationRequested?: (
    workspaceLocalId: string,
  ) => void;
  /**
   * Opens the live-share dialog for one worktree or Cowork entry (CAN-10120).
   * Offered only while `capabilities.liveShareOwner` is true.
   */
  readonly onShareWorktreeRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /** Host verdict that this project can move; absent means it cannot. */
  readonly isWorkspaceMoveToOrganizationAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  /** Host-owned modal entry point; shared code owns no repository picker UI. */
  readonly onAddRepositoryRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /**
   * Starts a workflow from the shared picker. A returned promise keeps the
   * picker open and busy until it settles; a rejection shows its error.
   */
  readonly onDispatchPipeline?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    pipelineLocalId: string,
  ) => void | Promise<void>;
  /**
   * Host-owned Dispatch Pipeline dialog. Desktop's lists the pipelines, the
   * working directory and the inputs itself, so a host that supplies this
   * offers Dispatch Pipeline on every row and opens its own dialog instead of
   * the shared picker; `getPipelineEntries`/`onDispatchPipeline` then do not
   * gate the item.
   */
  readonly onDispatchPipelineRequested?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly getPipelineEntries?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => readonly SidebarPipelineEntry[];
  /**
   * Set when the row's pipeline list holds synced entries from a computer
   * that has paused syncing, so the picker says the list may be out of date
   * (CAN-7262). A host without synced lists leaves it unset.
   */
  readonly getPipelineSyncPause?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => { readonly deviceName: string | null } | null;
  /**
   * Launch availability and progress for a row. The workspace id is passed
   * for hosts whose worktree ids are only unique within a workspace.
   */
  readonly isLaunchAvailable?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  /** A row's actions menu opened, so the host can refresh what it offers. */
  readonly onWorktreeMenuOpened?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly isLaunchRunning?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  /** Any of the row's scripts is running (the row's Scripts running badge). */
  readonly hasRunningScripts?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => boolean;
  /**
   * The runs behind a row's pipeline badge. `workspaceLocalId` disambiguates
   * hosts whose worktree ids are only unique within a workspace (desktop).
   */
  readonly getPipelinePopoverEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => PipelineStatusPopoverEntry[];
  /**
   * Keeps an open pipeline popover live. A run's job list or status can
   * change (or a new run start) while the row's own aggregate `pipelineStatus`
   * badge does not, so a host whose rows come from its own stores subscribes
   * here and the popover re-reads `getPipelinePopoverEntries` on each
   * notification, the same shape as `subscribeTerminalPopoverRows` below.
   * Without it, entries are read once when the popover opens.
   */
  readonly subscribePipelinePopoverEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
    onChange: () => void,
  ) => () => void;
  /**
   * A mouse click on a row's pipeline badge, after the row selects itself.
   * Desktop opens the activity panel, which marks the row's runs seen.
   */
  readonly onPipelineBadgeClick?: () => void;
  /**
   * Live per-row state the host layers over the snapshot. A hook run inside
   * each row; see `UseWorktreeRowOverrides`.
   */
  readonly useWorktreeRowOverrides?: UseWorktreeRowOverrides;
  readonly getTerminalPopoverRows?: (
    worktreeLocalId: string,
  ) => TerminalPopoverRow[];
  /**
   * Keeps an open terminal popover live. A row's terminals can change while
   * its `terminalStatus` does not (a second command starts, a terminal is
   * renamed), so a host whose rows come from its own stores subscribes here
   * and the popover re-reads `getTerminalPopoverRows` on each notification.
   * With this set, `getTerminalPopoverRows` must return the same array until
   * the rows change.
   */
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
  /** The settings dialog's removal copy for a row whose host words it. */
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
  /**
   * Saves a code project's deletion retention days (CAN-7438). The settings
   * dialog shows the field only for a row whose capabilities report
   * `workspaceArchiveRetention`, a project that is not cowork, and a value
   * `worktreeRetentionDaysFor` supplies; it never invents a default.
   */
  readonly onSaveWorkspaceArchiveRetention?: (
    workspaceLocalId: string,
    archiveRetentionDays: number,
  ) => Promise<void>;
  /** Host content for the organization workspace’s Repositories tab. */
  readonly renderWorkspaceRepositoriesAccessory?: (
    workspaceLocalId: string,
    onClose: () => void,
    onOpenDestination: (workspaceLocalId: string) => Promise<void>,
  ) => ReactNode;
  /** Host content for a workspace's settings Scripts tab. */
  readonly renderWorkspaceScriptsAccessory?: (
    workspaceLocalId: string,
  ) => ReactNode;
  /**
   * The rail's section state: collapse (sections and projects), the
   * Projects and Chats sort modes, hidden projects and project paging. The
   * host owns the store and how it persists (desktop preferences, the web
   * account's browser storage); the surface reads and writes it here and
   * nowhere else. Omitted, the surface keeps an in-memory store of its own.
   */
  readonly sections?: SidebarSectionsStore;
  /**
   * A project's activity watermark for the Projects `Last updated` sort,
   * when the host knows more than the snapshot (desktop's cowork activity).
   * `undefined` falls back to the newest of the project's rows.
   */
  readonly projectRecencyMs?: (workspaceLocalId: string) => number | undefined;
  /** Whether a project is pinned to the top of Projects. */
  readonly isProjectPinned?: (workspaceLocalId: string) => boolean;
  /**
   * Imports a session into a project, offered from the Chats menu and, while
   * Projects lists one project, from the Projects menu. Omitted: no entry.
   */
  readonly onImportSession?: (workspaceLocalId: string) => void;
  /** Opens the Chats project's template sharing. Omitted: no entry. */
  readonly onShareChatsTemplate?: (workspaceLocalId: string) => void;
  /**
   * Desktop's project headers. Tree workspace names toggle collapse on every
   * host; this also makes flat (chat) workspace names toggle instead of
   * selecting the workspace — desktop's legacy cowork row toggled on its name
   * and opened chats from its entries — and gives tree headers desktop's
   * icon-slot disclosure and name drag activator.
   */
  readonly workspaceNameTogglesCollapse?: boolean;
  /**
   * A host rail's sticky band, rendered around the Projects header in the
   * flow after the Chats section. Desktop's rail seats its workspace headers,
   * selected-row pins, and header slot relative to that band.
   */
  readonly renderProjectsBand?: (header: ReactNode) => ReactNode;
  /**
   * Told after a project's collapse changes in {@link sections}, for a host
   * that mirrors the choice elsewhere (the web tells the paired computer).
   * Persisting it is the sections store's job, not this callback's.
   */
  readonly onWorkspaceCollapsedChange?: (
    workspaceLocalId: string,
    collapsed: boolean,
  ) => void;
  /**
   * Per-workspace command gate. `true` ⇒ that workspace's host cannot accept
   * commands right now, so its mutation affordances (create/label/hide/launch/
   * dispatch/archive/delete/reorder) are withheld while read-only ones stay.
   *
   * Exists because a host can front MORE THAN ONE backend (the web Chat tab
   * fronts always-on cloud workspaces beside a possibly-disconnected desktop),
   * which a single global `commandsDisabled` cannot express. Omitted — the
   * desktop host — nothing is gated and every render path is unchanged.
   */
  readonly isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  /** Host-identified recipient placeholders rendered outside Projects. */
  readonly sharedWorkspaceIds?: ReadonlySet<string>;
  /**
   * Notices about shares that ended, at the top of Shared with you. Present
   * (not nullish) keeps the section even with nothing else in it, and before
   * the rows are ready: they do not depend on any workspace.
   */
  readonly sharedWithMeNotices?: ReactNode;
  /** Host-withheld rows that remain mounted elsewhere, such as an active revoked chat. */
  readonly hiddenWorktreeIds?: ReadonlySet<string>;
  /** Optional host policy for adding or suppressing row-menu entries. */
  readonly transformWorktreeMenuItems?: (
    context: WorktreeRowSlotContext,
    items: readonly WorktreeMenuItem[],
  ) => readonly WorktreeMenuItem[];
  /** Optional host-owned status rendered beside a row's action menu. */
  readonly renderWorktreeStatus?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  /**
   * Optional host-owned replacement for a row's worktree id (desktop: the
   * stop control while the launch script runs). Returning nothing keeps the
   * plain id.
   */
  readonly renderWorktreeIdSlot?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  /** Forwarded verbatim to {@link WorkspacesSidebarSections}. */
  readonly deriveWorktreeRowLabel?: WorkspacesSidebarSectionsProps['deriveWorktreeRowLabel'];
  /**
   * Rendered beneath the workspace list, in every content state INCLUDING
   * `empty` — the affordance a host hangs here is typically the one that
   * populates an empty sidebar, so the "No projects yet" row must not
   * replace it (REG-2814).
   */
  readonly listFooter?: ReactNode;
  /**
   * A host-owned "Shared with you" section (desktop's live share), rendered
   * in the `shared` section's place in the user's order, after any shared
   * projects the snapshot lists. Rendered in every content state and while
   * Projects is collapsed, because it does not depend on the project list.
   * The section owns its header, collapse, and rows.
   */
  readonly sharedWithYouSection?: ReactNode;
  /**
   * Pinned to the bottom of the sidebar: rendered OUTSIDE the scroll region,
   * directly above {@link footer}, so it stays on screen no matter how long the
   * workspace list grows.
   *
   * Distinct from {@link listFooter}, which scrolls away with the list, and
   * from {@link footer}, which is a single-row status strip. This slot is for a
   * persistent card-shaped notice — the web Chat tab's connect/reconnect CTA —
   * whose whole job is to explain the state of the list above it. Something
   * that has to be read to make sense of the tree cannot be allowed to scroll
   * out of view.
   *
   * Carries no divider, and suppresses {@link footer}'s: the content here is
   * expected to be a self-bounded card, which separates itself. Stacking rules
   * around it is the exact clutter the pinned card was meant to reduce.
   */
  readonly footerCallout?: ReactNode;
  readonly visibleWorkspaceIds?: ReadonlySet<string>;
  /** Selected Personal/organization context; see WorkspacesSidebarSectionsProps. */
  readonly context?: WorkspacesSidebarSectionsProps['context'];
  /**
   * The empty organization Projects list (see WorkspacesSidebarSectionsProps).
   * `chatsListed` is true when the organization's Chats section shows above
   * it (CAN-3537). The host still renders its empty Projects row; the flag
   * only lets it hold back copy that would call the organization empty.
   */
  readonly renderContextEmptyState?: (state: {
    readonly chatsListed: boolean;
  }) => ReactNode;
  /** Host-owned extra rows; see WorkspacesSidebarSectionsProps. */
  readonly additionalRows?: WorkspacesSidebarSectionsProps['additionalRows'];
  /**
   * Projects the host is still adding. Forwarded to the owned Projects list
   * directly, never through `additionalRows`, so the read-only and
   * collapsible-section rules for host rows cannot drop them.
   */
  readonly pendingProjects?: WorkspacesSidebarSectionsProps['pendingProjects'];
  /** Projects the host could not load; forwarded like `pendingProjects`. */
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
  /**
   * Rows for the hoisted Chats section, when the host's differ from the
   * portal's flat chats. The shared header, its controls, the sticky marks and
   * the scroll mask stay shared either way.
   *
   * Desktop supplies this because its Chats bucket holds multi-chat Work
   * Entries; the portal wire carries flat chats. That is a protocol
   * divergence with an open product decision behind it, not a UI gap, so the
   * seam is deliberately the ROWS only — see `StandaloneChatsSidebarSection`'s
   * `renderRows`.
   *
   * Supplying it also takes over the section's emptiness rule: the host knows
   * whether it has rows, and desktop deliberately keeps the header visible
   * while empty because it carries the only entry point to a first chat.
   *
   * Collapsed, the rows are asked for their collapsed form (the selected
   * chat only), and only while {@link chatsSectionHasSelectedRow} is set.
   */
  readonly renderChatsSectionRows?: (
    state: StandaloneChatsSidebarRowsState,
  ) => ReactNode;
  /**
   * Whether {@link renderChatsSectionRows}' rows hold the selected chat, so
   * a collapsed Chats section keeps that one row.
   */
  readonly chatsSectionHasSelectedRow?: boolean;
  /**
   * Whether {@link renderChatsSectionRows}' rows are empty, so the Chats "+"
   * stays on screen as the only way in rather than waiting for a hover.
   */
  readonly chatsSectionEmpty?: boolean;
  /** First-use placeholder: disable settings/overflow, but keep "+" active. */
  readonly chatsSectionPending?: boolean;

  /** Shows the Chats rows' last-activity age (`5m`, `3h`, `2d`). */
  readonly showChatActivityAge?: boolean;
  /** Where the Chats rows show their status (`WorkEntryRow`). */
  readonly chatsRowStatusPlacement?: 'trailing' | 'leading';
  /** Project headers drop their row counters. */
  readonly hideWorkspaceCounts?: boolean;
  /** `hairline`: 1px between every worktree row, stacks and groups included. */
  readonly worktreeRowGap?: 'hairline';
  /**
   * Worktree rows offer Pin and Archive on hover; the full menu opens by
   * right-click (and stays on ••• for touch, which has no right-click).
   */
  readonly compactWorktreeHoverActions?: boolean;
  /** A short hover on a worktree row opens its preview card. */
  readonly worktreeHoverPreview?: boolean;
  /** Worktree menu rows read in sentence case ("Dispatch pipeline"). */
  readonly sentenceCaseMenuLabels?: boolean;
  /**
   * Reports the `worktreeRowKey` values of task rows currently rendered in the
   * Projects section (empty when the section is collapsed or empty, and
   * reflecting project pagination, collapse, and Hidden tasks disclosures).
   */
  readonly onRenderedWorktreeKeysChange?: (
    worktreeKeys: ReadonlySet<string>,
  ) => void;
  /**
   * Keep the Projects "+" visible at rest (onboarding spotlight, filter on).
   * The surface also keeps it there while the Projects body lists no project.
   */
  readonly addWorkspaceRevealed?: boolean;
  /** Data attributes for the Projects "+" (an onboarding anchor, for one). */
  readonly addWorkspaceButtonDataAttrs?: Record<`data-${string}`, string>;
  /**
   * Creates a chat in the Chats bucket. Desktop's creates a Work Entry; the
   * portal has no equivalent action to bind, so it supplies nothing and the
   * "+" does not render rather than rendering dead.
   */
  readonly onCreateChatsSectionChat?: () => void;
  /**
   * One line an EMPTY Chats section lists under its header, for a host whose
   * rail would otherwise show a header over nothing (a web guest with no
   * chats yet, CAN-2989). Unset, an organization lists `None found` and any
   * other context `No chats yet`; while Bots is on, both list "Talk to any
   * model" (CAN-10441).
   * Hosts that pass `renderChatsSectionRows` own their empty state instead.
   * Whether the header renders at all still follows `onCreateChatsSectionChat`,
   * `renderChatsSectionRows`, and the list. Unrelated to `chatsSectionEmpty`
   * (the host-rendered-rows emptiness flag).
   */
  readonly chatsSectionEmptyLabel?: string;
  /**
   * Who owns the scrolling viewport the sections live in.
   *
   * `'surface'` (the default) makes the surface its own scroll container, as
   * the portal needs. `'host'` is for a surface nested inside a rail that
   * already has one — desktop's `AppSidebar`, which owns the custom
   * scrollbar, the sticky-rail sync and the selected-item pin.
   *
   * This is not cosmetic. Nesting a second `overflow-y-auto` makes it the
   * nearest scrolling ancestor, so the section headers inside stick to a box
   * that never scrolls instead of to the rail's real viewport — and its
   * padding lands on top of the host's, indenting every row.
   */
  readonly scrollOwner?: 'surface' | 'host';
  readonly worktreeRetentionDaysFor?: (
    workspaceLocalId: string,
  ) => number | undefined;
  readonly renderArchivedSection?: WorkspacesSidebarSectionsProps['renderArchivedSection'];
  readonly renderCoworkArchivedSection?: (workspaceId: string) => ReactNode;
  /**
   * Per workspace, `'more'` moves hidden worktrees out of the list and onto
   * the More page: the sidebar publishes them and serves the page's Open,
   * Unhide, Archive and Delete through `sidebar-more-bridge`. Omitted, every
   * workspace keeps its Hidden row.
   */
  readonly hiddenWorktreesPlacement?: WorkspacesSidebarSectionsProps['hiddenWorktreesPlacement'];
  readonly archivedCount?: WorkspacesSidebarSectionsProps['archivedCount'];
  readonly footer?: ReactNode;
  /**
   * Rendered in place of an empty Personal Projects list that sits under the
   * Chats catch-all. Not used for an organization, a non-empty list, or the
   * `'empty'` content state. Omitted ⇒ the shared "No projects yet" row, or
   * "Add a project" while Bots is on (CAN-10441).
   */
  readonly emptyProjectsSlot?: ReactNode;
  /**
   * The host could not read its project list (a failed cloud read), so an
   * empty list is unknown, not empty: no "No projects yet" row. The host
   * says why in its own row through `additionalRows`.
   */
  readonly projectsUnavailable?: boolean;
  /**
   * The shared Bots section (CAN-8318), rendered where the user's section
   * order puts it (first by default; above Activity while Activity shows).
   * Omitted while Bots are unavailable, so the slot renders nothing.
   */
  readonly botsSection?: ReactNode;
  /**
   * Opens Customize sidebar from the More menu's last item. Omitted: the
   * menu offers none (desktop's rail draws its own More menu).
   */
  readonly onCustomizeSidebar?: () => void;
  /** Omitted → no search affordance renders (host opts in). */
  readonly chatSearch?: SidebarChatSearchHost;
  /**
   * Activity mode wiring (CAN-390). With `capabilities.sidebarActivityMode`,
   * Activity replaces the workspace tree while it is on. Supplying a host does
   * not place a bell; see {@link activityToggleInHeader}.
   */
  readonly activity?: SidebarActivityHost;
  /**
   * Render the Activity bell in the surface header, or beside the context
   * switcher with activityToggleInContextRow. Desktop places its own bell
   * outside this surface and leaves this off.
   */
  readonly activityToggleInHeader?: boolean;
  /** Seat the header bell beside the context switcher, with a header fallback. */
  readonly activityToggleInContextRow?: boolean;
  /**
   * Rendered above the New Task / Advisor block, inside the sidebar's own
   * chrome. Chromeless hosts (web `/chat` and `/portal/plugins/*`) put the
   * brand row here, since the site header that used to carry it no longer
   * renders on those routes. Omitted ⇒ nothing renders (desktop).
   */
  readonly headerSlot?: ReactNode;
  /**
   * The Personal/organization switcher, directly below {@link headerSlot} and
   * above New task (CAN-4057). Hosts pass it only when the switcher is
   * available, decided before mounting: an element that later renders `null`
   * would still leave its wrapper. Omitted ⇒ nothing renders.
   */
  readonly contextRowSlot?: ReactNode;
  /**
   * How {@link chatSearch} is disclosed.
   *
   * - `'row'` (default) — a permanent search row between the nav block and the
   *   sections (above the Chats and Projects headers, where desktop keeps its
   *   Search row).
   * - `'header-icon'` — a magnifier at the right of {@link headerSlot} that
   *   toggles the SAME input in place. A disclosure change only, so the input,
   *   its testids, the query state, and the results overlay are identical
   *   either way.
   * - `'nav-row'` — a `Search` row directly under New task, where the desktop
   *   sidebar keeps its Search row, toggling that same input. The chromeless
   *   web chat shell picks this (web chat parity, slice 6).
   *
   * Disclosed search moves beside Activity when a context row is present.
   * Never more than one: two search affordances is worse than either one.
   */
  readonly chatSearchPresentation?: 'row' | 'header-icon' | 'nav-row';
  /**
   * Whether the Workspaces heading owns a section-wide disclosure.
   *
   * Defaults off so existing desktop and navigation-only hosts keep the
   * static heading they had before the web chat restyle. Chromeless `/chat`
   * opts in alongside its other sidebar-owned chrome.
   */
  readonly workspacesSectionCollapsible?: boolean;
  /** Forwarded verbatim to {@link WorkspacesSidebarSections}. */
  readonly rowPresentation?: WorkspacesSidebarSectionsProps['rowPresentation'];
  readonly worktreeDiffStatsStyle?: 'short' | 'complete';
  readonly testIds?: SidebarSurfaceTestIds;
}

/**
 * Apply grouping overrides in desktop-compatible sequence. Mutations stop at
 * the first failure and the rejected promise is returned to the caller.
 */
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

/**
 * Desktop's sidebar row icon size. The shared rail used to render 20px glyphs;
 * web chat parity (slice 6) pins it to the desktop reference.
 */
const NAV_ICON_SIZE = 16;

/** Built once: the defs are immutable label/icon pairs. */
const NAV_ITEM_DEFS = getSidebarNavItemDefs(NAV_ICON_SIZE);

/**
 * Look a def up by an untrusted key. Layout keys arrive as `string[]` from a
 * persisted, user-ordered list, so this narrows instead of indexing the
 * exhaustive record directly.
 */
/**
 * The removal confirmation of a worktree whose client asks for the
 * saved-changes wording (`worktreeRemovalCopy`): its removal saves the
 * worktree's changes first and asks the user when it cannot. Delete archives
 * first; no mode is the archive of a host without retention.
 */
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

/** The row a worktree or session removal confirmation was opened for. */
interface WorktreeRemovalConfirmTarget {
  readonly label: string;
  readonly subject: 'worktree' | 'session';
  readonly mode?: 'archive' | 'delete';
  readonly backend?: RemoteControlRowBackend;
  readonly presentation: 'archive' | 'delete';
  readonly copy?: 'saved-changes';
}

/**
 * Title, sentence and action for a row removal confirmation. The title is a
 * question naming the row, the action repeats its verb and noun, and the
 * sentence says what happens to the work. Cloud rows are chats to the user,
 * so they read as chats.
 */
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
  // A row's name is user-authored, so it is masked in session replay.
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
  let message: string;
  if (target.copy === 'saved-changes') {
    message = savedChangesRemovalMessage(target.mode, retentionDays);
  } else if (target.mode === 'archive') {
    message =
      target.backend === 'cloud'
        ? 'Archived chats are kept until you delete them.'
        : 'This removes the active checkout. Archived worktrees are kept until you delete them. Restore it from the desktop app.';
  } else if (target.mode === 'delete') {
    message =
      target.backend === 'cloud'
        ? `Deleted chats are kept for ${kept}, then removed. You can restore it from Archived and deleted.`
        : `This removes the active checkout. Deleted worktrees are kept for ${remoteRetentionWindow}, then removed. Restore it from the desktop app.`;
  } else if (removal === 'archive') {
    message =
      target.subject === 'session'
        ? 'This removes the session from the sidebar while keeping its chat history.'
        : 'This removes the worktree from disk while keeping its chats and eligible workflow history.';
  } else {
    message = 'This removes the worktree and its checkout and can’t be undone.';
  }
  return { title, message, confirmLabel: `${verb} ${noun}` };
}

/**
 * Split the canonical nav keys into the rows rendered inline and the entries
 * rendered inside the More menu. Both regions follow one policy: keys the host
 * cannot serve are dropped. A permanently dead row — or a More list of things
 * you cannot open — is phantom chrome, not a signpost.
 *
 * `slots` caps the inline destinations plus the More trigger. When every
 * served main-nav key and a needed More fit, nothing moves. Otherwise one slot
 * goes to More and the main-nav keys past the rest fold into the front of More,
 * in resolved order, so every served key stays reachable exactly once. The fold
 * runs after layout resolution and the served filter, on fresh arrays —
 * neither the layout nor the actions are mutated, and no different layout is
 * persisted.
 */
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
  // The current destination must stay visible. When no kept row is active,
  // the first active key in resolved order takes the last kept slot; an
  // already-kept active key wins over a folded one, so a malformed state with
  // several active flags stays deterministic without growing the row budget.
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

/**
 * Where the rail's scrolling nav rows end in the list's content: the height
 * that leaves the list when they move into the fixed block (CAN-10105).
 */
function scrollingNavEnd(nav: HTMLElement | null): number {
  return nav === null ? 0 : nav.offsetTop + nav.offsetHeight;
}

/**
 * How many 44px icon buttons the narrow-width strip holds: Search, the
 * destinations, a host current destination, and More. Five fit the narrowest
 * drawer, 85% of a 320px phone less the nav block's 8px sides (256px), with
 * the strip's 4px gaps. What does not fit folds into More, so the whole nav
 * block above Projects stays two rows tall: New task and the strip.
 */
const NARROW_NAV_STRIP_SLOTS = 5;

/**
 * The one served-ness policy, expressed over an action so every caller shares
 * it: a key is served only when its action can actually go somewhere. Both nav
 * regions filter on it and `MoreMenu` re-applies it, so the policy cannot drift
 * into two subtly different shapes.
 */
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

/**
 * Hands an unmodified primary anchor click to the host router. Anything the
 * browser gives a meaning of its own (new tab, new window, download, a
 * non-self target) stays a native link.
 */
function routeAnchorClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
  href: string,
  onNavigateHref: ((href: string) => void) | undefined,
): void {
  if (
    onNavigateHref === undefined ||
    event.defaultPrevented ||
    !opensAnchorInPlace(event)
  ) {
    return;
  }
  event.preventDefault();
  onNavigateHref(href);
}

/**
 * An unmodified primary click on a same-tab anchor. Anything else opens the
 * link elsewhere (new tab, new window, download), leaving this tab as it is.
 */
function opensAnchorInPlace(
  event: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  const target = event.currentTarget.getAttribute('target');
  return target === null || target === '' || target === '_self';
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

/**
 * One inline sidebar nav row. Anchors keep browser link affordances
 * (middle-click, new tab) for hosts that navigate by URL; hosts that route
 * client-side supply `onSelect`. `app-advisor` keeps its historical testid —
 * the Advisor row predates this shared model and E2E specs select it by name.
 */
interface SidebarNavItemRowProps {
  readonly navKey: string;
  readonly action: SidebarNavItemAction | undefined;
  readonly touch: boolean;
  /** Icon only, for the narrow-width strip; the label names it instead. */
  readonly compact?: boolean;
  readonly onNavigateHref?: (href: string) => void;
  /** Accessible name of an attention dot on the row, when it has one. */
  readonly attention?: string;
}

/**
 * The ONE active-state vocabulary for rows in the nav block. Shared by
 * `SidebarNavItemRow` and the host-supplied `currentDestination` anchor so the
 * anchor is visually indistinguishable from an active Plugins/Pipelines row —
 * two literals here would let the rail grow two ways of saying "current".
 */
function sidebarNavRowClassName(active: boolean, touch: boolean): string {
  return sidebarNavItemClassName(active, touch);
}

/**
 * A nav item's class list and content: a labelled row, or in the narrow
 * strip, a 44px icon button whose label becomes its accessible name and
 * tooltip. The current item's glyph takes the primary ink beside the selected
 * background, so the state reads from more than one cue.
 */
function sidebarNavItemPresentation(
  icon: ReactNode,
  label: string,
  active: boolean,
  touch: boolean,
  compact: boolean,
  /**
   * Something there waits on the member (CAN-8460: recommended tools): the
   * tooltip's text. The dot itself reads the generic label.
   */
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
    // The icon-only row's name carries the dot's meaning too: the dot's own
    // label sits inside a control whose aria-label replaces it.
    ariaLabel:
      attention === undefined
        ? label
        : `${label}, ${RECOMMENDED_CONNECTORS_DOT_LABEL}`,
  };
}

/**
 * Icon-only strip items name themselves in a tooltip; rows show the label.
 * An attention dot says why in the tooltip on both (CAN-9875); it can name
 * an organization, so it stays out of session replay.
 */
function NavItemTooltip({
  label,
  compact,
  attention,
  children,
}: {
  readonly label: string;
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

/**
 * The host's current destination, rendered with the active nav row's exact
 * presentation. Always current: the host only supplies it for the destination
 * it is showing right now.
 */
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
  // Without a glyph there is nothing to draw in an icon slot, so the strip
  // keeps the label as text rather than inventing an icon.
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

function SidebarNavItemRow({
  navKey,
  action,
  touch,
  compact = false,
  onNavigateHref,
  attention,
}: SidebarNavItemRowProps): JSX.Element | null {
  const def = navItemDef(navKey);
  if (!def || !action) return null;
  const testId =
    navKey === 'app-advisor'
      ? 'remote-control-sidebar-advisor'
      : `remote-control-sidebar-nav-${navKey}`;
  const { content, ariaLabel } = sidebarNavItemPresentation(
    def.icon,
    def.label,
    action.active === true,
    touch,
    compact,
    attention,
  );
  const href = action.href;
  if (href !== undefined) {
    return (
      <NavItemTooltip label={def.label} compact={compact} attention={attention}>
        <TextLink
          href={href}
          onClick={(event): void => {
            // Opening the current row in a new tab leaves this tab's section
            // where it is.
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
      <NavItemTooltip label={def.label} compact={false} attention={attention}>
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
          {def.label}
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
    <NavItemTooltip label={def.label} compact={compact} attention={attention}>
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

/**
 * A More destination that is a real anchor, so it keeps browser link
 * affordances (middle-click, new tab). `Menu` drives every
 * `[role="menuitem"]` element — roving arrow-key focus, Enter/Space
 * activation, and close-on-select — so the anchor only needs the role and the
 * canonical `MenuItem` presentation in the menu's row style (its
 * enabled default tone; anchors have no `:enabled` pseudo-class).
 */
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
  /** Icon only, as the last item of the narrow-width strip. */
  readonly compact?: boolean;
  readonly itemKeys: readonly string[];
  readonly itemActions?: SidebarSurfaceProps['navItemActions'];
  readonly onNavigateHref?: (href: string) => void;
  /** Customize sidebar, below the items, as desktop's More menu ends. */
  readonly onCustomize?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // The 44px floor for touch on the anchor variant; the button variant takes
  // it through `MenuItem`'s `touchTarget`. `h-8` stays: it does not
  // override a CSS minimum height, so the row grows with its content centered.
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
        // `sidebarNavRegions` already dropped the keys this host cannot
        // serve, so today every key reaching here is served. Re-applying the
        // same predicate — rather than a weaker bare `!action` check — is
        // what keeps that true if `itemKeys` ever gains a second caller: an
        // action carrying only presentational fields (`{ active: true }`) is
        // truthy, so `!action` alone would let it through as an enabled row
        // whose click does nothing.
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
                // Menu's close-on-select skips defaultPrevented
                // clicks, and a host router that intercepts the anchor
                // prevents its default — close here so the menu never
                // lingers over a client-side navigation, and return focus
                // to the trigger ourselves (the unmounting anchor would
                // otherwise drop focus to <body>). Ordinary clicks keep the
                // single focus from Menu's own close-and-focus.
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

/**
 * Mounted wherever the Projects body renders no project row, so the surface
 * learns the list is empty from the code that decides it, rather than from a
 * second copy of the list's own partitioning.
 */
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

/** Splices a host's rows in after Branch info, or at the end without one. */
function withHostMenuItems(
  items: readonly WorktreeMenuItem[],
  extra: readonly WorktreeMenuItem[] | undefined,
): readonly WorktreeMenuItem[] {
  if (!extra || extra.length === 0) return items;
  const anchor = items.findIndex((item) => item.key === 'branch-info');
  if (anchor === -1) return [...items, ...extra];
  return [...items.slice(0, anchor + 1), ...extra, ...items.slice(anchor + 1)];
}

/**
 * Extends a list's binding with Work Entry selectability. Built outside the
 * render on purpose: the cached binding outlives the render that created it,
 * and a closure made inside the render would keep that render's whole scope
 * (and the host data its props hold) alive for as long as the cache does.
 */
function withWorkEntrySelectability(
  base: SidebarRowMultiSelect,
  isSelectableRef: { readonly current: (workspaceLocalId: string) => boolean },
): WorkEntryMultiSelectBinding {
  return {
    ...base,
    isSelectable: (workspace) => isSelectableRef.current(workspace),
  };
}

/** A store for a host that keeps the section state for this mount only. */
const IN_MEMORY_SECTIONS_HOST: SidebarSectionsHost = {
  save: () => Promise.resolve(),
};

export function SidebarSurface(props: SidebarSurfaceProps): JSX.Element {
  const [ownSections] = useState(() =>
    createSidebarSectionsStore(IN_MEMORY_SECTIONS_HOST),
  );
  const sections = props.sections ?? ownSections;
  // A host's store keeps how far each list was opened ("Show more"), so it
  // outlives this mount (the web drawer unmounts on every navigation).
  // Without one, an enclosing list memory, if any, still applies.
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
  // CAN-10441: while Bots is on, an empty Chats or Projects section says
  // what it is for. A host that names its own line keeps it.
  const botFirstLines = useBotFirstSectionLines();
  const chatsSectionEmptyLabel =
    props.chatsSectionEmptyLabel ?? botFirstLines?.chats;
  const projectsEmptyLabel = botFirstLines?.projects ?? NO_PROJECTS_YET_LABEL;
  // Project collapse and visibility read the sections store first: the
  // user's choice, saving or saved, over the snapshot's own flags.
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
  // Shape and pointer are separate questions; `variant` only answers the first.
  const fillsParent = variant === 'drawer';
  const touch =
    (props.pointer ?? (fillsParent ? 'coarse' : 'fine')) === 'coarse';
  const commandChrome = (props.chrome ?? 'full') === 'full';
  const narrow = useIsMobile();
  // This surface scrolls itself only when no host rail owns the viewport; the
  // desktop rail carries its own stand-in and must not get a second.
  const ownsScroll = props.scrollOwner !== 'host';
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  // Keep the lifecycle gate mounted after a host disappears, while preserving
  // the provider-free tree contract for callers that never attach Activity.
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
  // Entering or leaving Activity scrolls the viewport back to its top (in a
  // scrolling drawer, that is the nav chrome above the list); the tree's own
  // position is deliberately not preserved across the swap.
  const resetActivityScroll = (): void => {
    const scroller = scrollViewportRef.current?.closest<HTMLElement>(
      SIDEBAR_VIEWPORT_SELECTOR,
    );
    if (scroller) scroller.scrollTop = 0;
  };
  const projectsPinRef = useRef<HTMLButtonElement | null>(null);
  // The rail's slot container. Its per-workspace rows are the portal targets
  // for pinned header copies, and the rail creates the container but not the
  // rows — whoever renders the workspace list owns those, because only it
  // knows which workspaces there are.
  const [slotContainer, setSlotContainer] = useState<HTMLElement | null>(null);
  const [chatsStuck, setChatsStuck] = useState(false);
  const [pendingCloudChat, setPendingCloudChat] = useState<{
    workspaceLocalId: string;
    baseline: ReadonlySet<string>;
    worktreeId?: string;
  } | null>(null);
  // The Projects body lists no project: its header "+" is then the only way
  // to add one, so it stays on screen instead of waiting for a hover.
  const [projectsListEmpty, setProjectsListEmpty] = useState(false);
  // A rail that owns scrolling seats the footer callout in its footer stack;
  // in flow here it would scroll away with the rows below the fold.
  const [footerCalloutHost, setFooterCalloutHost] =
    useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (props.scrollOwner !== 'host') {
      setSlotContainer(null);
      setFooterCalloutHost(null);
      return;
    }
    // Reached from the viewport rather than a root ref: `SidebarChrome`
    // forwards none, and this element is inside the rail either way.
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
    // Reads only, and only two rects: the decision is a pure predicate shared
    // with the desktop rail, so the two platforms cannot drift on when the
    // stand-in appears.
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
          // At rest the measurement and the decision share a frame.
          scrollDelta: 0,
        });
      if (pin.hidden !== nextHidden) pin.hidden = nextHidden;
    };
    sync();
    viewport.addEventListener('scroll', sync, { passive: true });
    // Expanding the chat list pushes Projects below the fold WITHOUT moving
    // the scroll position, so a scroll listener alone never re-measures.
    // Optional because jsdom has no `ResizeObserver`; without it the stand-in
    // simply waits for the next scroll rather than crashing the whole surface.
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    observer?.observe(viewport);
    // Every child present now, not just the first: a scrolling drawer puts
    // its nav chrome first, ahead of the list whose growth this watches. A
    // child that mounts later is not observed; the next scroll re-measures.
    for (const content of viewport.children) observer?.observe(content);
    return (): void => {
      viewport.removeEventListener('scroll', sync);
      observer?.disconnect();
    };
    // `ownsScroll` only. With no dependency array this re-ran on every commit
    // — a forced synchronous layout plus an observer teardown and rebuild per
    // keystroke in the search box, on the PORTAL's default path, in the
    // component whose `getBoundingClientRect` cost CLAUDE.md already calls
    // out. The refs are stable for the component's lifetime, and content
    // growth reaches `sync` through the observer rather than a re-subscribe.
  }, [ownsScroll]);

  // `onOpenAppAdvisor`/`appAdvisorActive` predate the shared nav model and stay
  // the Advisor row's contract, so hosts did not have to be rewritten; folding
  // them in here keeps Advisor ordered by the canonical layout like every other
  // key rather than pinned to a hand-placed slot.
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
  // Below 1024px, New task stays a row and everything else in the nav block
  // becomes one strip of icon buttons; what does not fit folds into More. The
  // gate is WIDTH alone, not "coarse pointer or narrow": a touch laptop keeps
  // the full rail. It also requires `commandChrome` because More is command
  // chrome — a `navigation-only` surface has no trigger, so folding there
  // would make the folded keys unreachable.
  const navStrip = narrow && commandChrome;
  // On a rail whose scroll viewport this surface owns, the nav rows scroll
  // away with the list as desktop's do (CAN-10098). A scrolling drawer already
  // scrolls all of its chrome, the narrow strip stays put, and a host-owned
  // viewport (desktop) lays its own nav out.
  const navScrolls = ownsScroll && !fillsParent && !navStrip;
  // The member's recommendations: Customize gets an attention dot while one
  // still needs a connection (CAN-8460 phase 05a).
  // Only where this surface renders a Customize row (desktop's own rail
  // reads for its row; its nested surface has none).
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
  // The nav rows that scroll with the list on a rail (CAN-10098), apart from
  // the fixed New task block above.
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
  // The two disclosed presentations share one reveal state; `'row'` is always
  // open.
  const chatSearchDisclosed =
    chatSearchInHeader || chatSearchInNav || chatSearchInContextRow;
  const [chatSearchRevealed, setChatSearchRevealed] = useState(false);
  const chatSearchInputRef = useRef<HTMLInputElement | null>(null);
  // The disclosure's trigger (header magnifier or Search row). Collapsing
  // from the keyboard unmounts the focused input, so focus is handed back
  // here rather than dropped on `<body>`.
  const chatSearchToggleRef = useRef<HTMLButtonElement | null>(null);
  const chatSearchInputId = useId();
  const chatSearchVisible = !chatSearchDisclosed || chatSearchRevealed;
  // Revealing the nav-row search moves the rail's scrolling nav rows into the
  // fixed block above the field (CAN-10105), and collapsing moves them back.
  // The list keeps its place: the scroll offset and the nav's height are read
  // here, before the move, and applied once the move commits.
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
  // Collapsing must not strand a query the user can no longer see or clear.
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
  // The Projects order: pins first, then the section's sort mode. In
  // `Last updated` an unpinned project has no manual slot to drag to.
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
          // The sortable list raises reorder on its own when no per-row
          // resolver is given; this resolver keeps that default for the rows
          // it does not withhold.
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
  // Desktop's nav rows are never covered by search results (its search opens
  // the command palette). While the rail's disclosed search field is revealed
  // (its context-row, header or nav-row trigger), the rows wait in the fixed
  // block above the field, so the results overlay covers only the list
  // (CAN-10105).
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
      // A move no click captured (the host dropped search, or the rail
      // crossed the breakpoint) leaves the browser's offset and forgets the
      // pin's, so a later collapse cannot restore an unrelated offset.
      navPinOffsetsRef.current = null;
      return;
    }
    // Absolute values from the click, so any scroll anchoring the browser
    // applied to the same move is overridden rather than doubled. A list left
    // where the pin put it returns to its exact offset, including one that
    // still showed some nav rows; a list scrolled meanwhile keeps its rows.
    if (searchPinsNav) {
      viewport.scrollTop = Math.max(0, pending.scrollTop - pending.navEnd);
      // What the browser applied (zoom rounding, clamping), not the request.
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
    // A resize (or availability update) can remove the focused menu item or
    // row. Follow its destination into the new partition instead of leaving
    // keyboard focus on body; portal focus events bubble through this block.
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
    // Crossing the breakpoint remounts controls that stay visible (a row
    // becomes a strip icon), so the same control, found by its own id, wins.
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
    // `navRowsScroll` moves the nav rows and More between containers
    // without changing the regions.
  }, [navRegions.mainNav, navRegions.more, navRowsScroll]);
  // The scroll fade under New task, from the same stops desktop's rail uses.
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
    /** The row's client asks for its own removal wording. */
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
  // The schedules removing it would break, read from the computer that runs
  // them, as the bulk removal reads them. Confirm waits for the read.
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
  // A Work Entry's row Archive has no confirmation of its own: when an
  // enabled schedule depends on one of its chats, it asks first. A failed
  // read archives as before.
  const [standaloneScheduleWarning, setStandaloneScheduleWarning] = useState<
    readonly ArchiveScheduleImpact[] | null
  >(null);
  // The open warning's answer: a second row's warning replaces it, which
  // cancels the first archive rather than leaving it waiting.
  const standaloneScheduleSettleRef = useRef<
    ((confirmed: boolean) => void) | null
  >(null);
  const settleStandaloneScheduleWarning = (confirmed: boolean): void => {
    standaloneScheduleSettleRef.current?.(confirmed);
    standaloneScheduleSettleRef.current = null;
    setStandaloneScheduleWarning(null);
  };
  const [pendingWorkspaceRemoval, setPendingWorkspaceRemoval] = useState<{
    workspaceId: string;
    name: string;
    presentation: 'archive' | 'delete';
    busy: boolean;
    error: string | null;
  } | null>(null);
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
    /** The row's `workspaceSettings` is `'details'`: name, colour, removal. */
    detailsOnly?: true;
    /** The saved deletion retention days, when the dialog offers the field. */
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
  // Interaction state divides in two, and the data owner is the line.
  //
  // A search disclosure, an open menu, and the section collapse belong to the
  // USER and survive an owner change — that is the whole point of dropping the
  // host's `key`. These dialogs belong to a COMMAND, and the handler that
  // command needs can disappear with the owner: the web rail only mounts the
  // mutation session on `/chat`, so navigating away leaves `onArchiveWorktree`
  // undefined. The confirm path calls it optionally and then closes
  // regardless, so a stale removal dialog would report a destructive action as
  // done having done nothing. Reset them when the owner changes.
  //
  // Adjusted during render for the same reason as the collapse above: an
  // effect would let the stale dialog paint once, and that frame is clickable.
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
  // Cleared on unmount: a settings load that rejects afterwards is discarded.
  const sidebarMountedRef = useRef(false);
  useEffect(() => {
    sidebarMountedRef.current = true;
    return (): void => {
      sidebarMountedRef.current = false;
    };
  }, []);
  // How many times the owner has changed, readable from an async continuation.
  //
  // Clearing the dialogs when the owner changes is not enough on its own: a
  // command already in flight resolves later and writes state back. Removing a
  // project and then leaving `/chat` and returning used to be covered by the
  // host's `key` — the continuation landed on an unmounted instance and did
  // nothing — and dropping that key makes these writes live again. A rejected
  // removal would otherwise reopen its confirmation against a session that
  // never issued it.
  //
  // A COUNTER rather than the owner id, because the id comes back: away and
  // back is `live:live -> live:navigation-only -> live:live`, and comparing
  // identity finds those equal and lets the stale write through. Mirrored into
  // a ref so callbacks read the latest value; written in an effect and never
  // during render.
  //
  // LAYOUT effect, not a passive one. A passive effect is scheduled, so a
  // promise settling in the gap between the owner-change commit and that
  // callback would still read the old generation and write through the guard —
  // the exact interleaving the guard exists to stop. Layout effects run inside
  // the commit, which closes it.
  const generationRef = useRef(ownerGeneration);
  useLayoutEffect(() => {
    generationRef.current = ownerGeneration;
  }, [ownerGeneration]);
  // A confirmation the owner change closed answers no, so its row stops
  // waiting on it.
  useLayoutEffect(() => {
    standaloneScheduleSettleRef.current?.(false);
    standaloneScheduleSettleRef.current = null;
  }, [ownerGeneration]);
  const archiveStandaloneChat = props.onArchiveStandaloneChat;
  const archiveStandaloneChatChecked: SidebarSurfaceProps['onArchiveStandaloneChat'] =
    archiveStandaloneChat === undefined
      ? undefined
      : async (chat): Promise<void> => {
          // Tied to the owner it started under: a change of owner, or the
          // sidebar going away, drops the read and its confirmation.
          const generation = ownerGeneration;
          const current = (): boolean =>
            sidebarMountedRef.current && generationRef.current === generation;
          const entryId = chat.workEntryId;
          if (
            archiveImpact !== undefined &&
            entryId !== undefined &&
            archiveImpact.supports(chat.projectLocalId)
          ) {
            const schedules = await archiveImpact
              .list({ projectId: chat.projectLocalId, worktreeId: entryId })
              .catch((): ArchiveScheduleImpact[] => []);
            if (!current()) return;
            if (schedules.length > 0) {
              const confirmed = await new Promise<boolean>((settle) => {
                standaloneScheduleSettleRef.current?.(false);
                standaloneScheduleSettleRef.current = settle;
                setStandaloneScheduleWarning(schedules);
              });
              if (!confirmed || !current()) return;
            }
          }
          await archiveStandaloneChat(chat);
        };
  // CAN-5337: a discard confirmation's Retry runs the current owner's
  // deletion, and only for the owner that offered it.
  const deleteWorkspaceRef = useRef(props.onDeleteWorkspace);
  useLayoutEffect(() => {
    deleteWorkspaceRef.current = props.onDeleteWorkspace;
  });
  /**
   * CAN-5337: offers the discards a refused project deletion can take. The
   * host opens the confirmation only when discardable items are all that
   * block it (`onOpen` then hands over from this surface's own dialog);
   * otherwise the refusal shown here stands. A retry that is refused again
   * shows its refusal and offers again. A refusal that settles after the
   * owner changed offers nothing: the new owner did not issue it.
   */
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
  // The workspace the open settings dialog describes, re-read from the live
  // snapshot every render. Renaming or recoloring from Details persists through
  // the host and comes back on the next overview refresh, so holding the object
  // captured at open time would leave the dialog subtitle naming the pre-rename
  // workspace and would keep Save diffing against a stale baseline — re-sending
  // an update that changes nothing on every later save. Falls back to the
  // captured workspace so a snapshot that momentarily drops the row (a refresh
  // in flight) does not blank out an open dialog.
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
  // Bulk selection and removal (CAN-3975): offered only where the host wired
  // an awaitable batch removal.
  // Normalize both classification axes once, so the list below and the
  // placement branches inside it read concrete values (REG-2819).
  const defaultChatsWorkspaceId = defaultCoworkWorkspaceIdForContext(
    props.context,
  );
  // The Chats sort choice lives in the sections store; the catch-all's own
  // mode is the fallback until the user picks one.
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
  // CAN-3898: with no flat catch-all in this context, the automatic default
  // cloud workspace owns Chats, keeping its tree rows. The server's marker
  // elects it, never its name; more than one candidate hoists none rather
  // than choosing by order. `sections` is already context-scoped, so an
  // out-of-context default never reaches this.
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
    isWorktreeRemovalInProgress: props.isWorktreeRemovalInProgress,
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
    // The same commands the rows' own Pin to top, Hide, and notification
    // choices run, with the same gates (see the row's callbacks below).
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
  // Work Entry rows (chats) select with the same gestures and confirm. The
  // open row is read when a batch starts: `rows` can hold a stale one.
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
    // A Work Entry keys its notification choice like a worktree does, as the
    // row's own menu does below.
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
  // A row queued for bulk removal is muted and inert like one the host is
  // already removing; the binding itself keeps reading the host's own signal
  // so the queue never skips its own items.
  const hostRemovalInProgress = props.isWorktreeRemovalInProgress;
  const isQueuedForRemoval = bulk.isQueuedForRemoval;
  const isRowRemovalInProgress = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): boolean =>
      hostRemovalInProgress?.(workspaceLocalId, worktreeLocalId) === true ||
      isQueuedForRemoval(worktreeRowKey(workspaceLocalId, worktreeLocalId)),
    [hostRemovalInProgress, isQueuedForRemoval],
  );
  const queuedRemovalFor = bulk.queuedRemovalFor;
  // Archive all and Delete all on a project's Hidden worktrees row: the same
  // confirm and background queue as a selection, over every hidden row.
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
  // Kept per list binding, so a Work Entry list's binding is as stable as
  // the core's; selectability reads the latest host facts.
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

  // Mirrors the two escape hatches inside `openSettings` below: a host either
  // handles the request itself, or supplies the loaders the built-in dialog
  // needs. Without one of those the call is a no-op, and any control bound to
  // it would be phantom chrome.
  // A Cowork Work Entry occupies its workspace's worktree slot, so its
  // notification choices use the same host lookups as a worktree row's.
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
  // A muted space hides its rows' blue dots (CAN-4378). Without a host lookup
  // nothing is muted, so the rows keep every dot.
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
  // Activity follows the same mute: its builds and dots read this lookup.
  const activityHost = useMemo(
    () => withSidebarActivitySpaceMute(props.activity, isWorktreeSpaceMuted),
    [props.activity, isWorktreeSpaceMuted],
  );
  const canOpenWorkspaceSettings =
    props.onOpenWorkspaceSettingsOverride !== undefined ||
    (props.onLoadClaudeMd !== undefined && props.onLoadScripts !== undefined);

  // A code project's deletion retention, offered only where the host saves
  // it and reads the computer's value (CAN-7438). Cowork projects save
  // retention through their own project update, on desktop only.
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
          // A load the previous owner started must not open a dialog the
          // owner change just closed.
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
        // The dialog stays closed and shows nothing, so this records with no
        // surface. A load a newer one or an owner change superseded counts as
        // cancelled, and so does an unmounted sidebar.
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

  // Shared creation can finish after this render's destination snapshot.
  const openSettingsRef = useRef({ snapshot, open: openSettings });
  useLayoutEffect(() => {
    openSettingsRef.current = { snapshot, open: openSettings };
  });

  // Hidden worktrees behind More (sidebar-more-bridge): what this sidebar
  // can do for each, by the same gates as the row menu.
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
    // The row menu's removal locks: a running session, a split PR, or a
    // removal already under way.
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
    // The row's own client answers: a cloud repository worktree grants it
    // per row while the composite's instance-wide set does not.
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
    // A pinned copy's controls carry the surface suffix, like the row itself,
    // so `getByTestId('…-menu-button')` still resolves to the in-flow row
    // alone while a copy is mounted (CAN-3127).
    const worktreeTestId = (
      value: WorktreeTestId | undefined,
      fallback: string,
    ): string =>
      `${baseWorktreeTestId(value, fallback)}${pinnedSurface ? `-${pinnedSurface}` : ''}`;
    let trigger: HTMLButtonElement | null = null;
    // Row-level command gate (REG-2785). A workspace whose host cannot accept
    // commands right now keeps its read-only affordances (branch info) and
    // loses every mutation, instead of offering actions guaranteed to fail.
    // Absent predicate ⇒ nothing is gated, so the desktop path is unchanged.
    const rowCommandsDisabled =
      props.isWorkspaceCommandDisabled?.(workspace.localId) === true;
    const gate = <THandler,>(
      handler: THandler | undefined,
    ): THandler | undefined => (rowCommandsDisabled ? undefined : handler);
    // Removal is offered only where THIS row's client implements it. The host
    // handler addresses every row, so without this a row whose own client
    // reports `worktreeRemoval: false` would still advertise archive.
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
    // "Branch from" creates a worktree like the project `+` AND forks an
    // existing one, so THIS row's client must report both `worktreeCreation`
    // and `worktreeBranching` (default-deny): a client can create worktrees
    // without being able to branch from one (every cloud target).
    const branchCapabilities = capabilitiesOf(worktree.localId);
    const createBranchWorktree =
      rowSubject === 'worktree' &&
      branchCapabilities.worktreeCreation === true &&
      branchCapabilities.worktreeBranching === true
        ? gate(props.onCreateBranchWorktree)
        : undefined;
    // The host's own dispatch dialog targets a code worktree (its working
    // directory picker lists that checkout's repositories); session rows keep
    // the shared picker, if the host serves one.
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
        // Main's snapshot covers every worktree; the host's live read sees a
        // run that started since the snapshot was built.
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
        // Early access (compact rows): "Rename" with a pencil.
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
                focus: { current: trigger },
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
                  focus: { current: trigger },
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
                  focus: { current: trigger },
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
        // Live share (CAN-10120): the host owns the dialog and reports the
        // capability only on the entry's own computer with sharing on.
        onShareRequested:
          props.capabilities.liveShareOwner === true &&
          gate(props.onShareWorktreeRequested)
            ? (): void =>
                props.onShareWorktreeRequested?.(
                  workspace.localId,
                  worktree.localId,
                )
            : undefined,
        // The surface only emits the request: the dialog and the move belong
        // to the host, which reports the capability where it has a backend.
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
        // Pinning is a desktop affordance: offered only where the host reports
        // it, so the portal — whose snapshot never carries `pinned` — shows no
        // dead item.
        onTogglePinnedRequested:
          capabilitiesOf(worktree.localId).worktreePinning === true &&
          gate(props.onUpdateWorktree)
            ? (): void =>
                props.onUpdateWorktree?.(workspace.localId, worktree.localId, {
                  pinned: worktree.pinned !== true,
                })
            : undefined,
        // Not behind `gate`: the choice is the viewer's own server-stored
        // preference, not a command against the row's host session.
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
    // A selection's menu is the selection's actions alone, with its group
    // moves after its Pin row as on the row's menu; host rows address one
    // worktree and stay out of it.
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
    // A hover shortcut copies a menu row, so a row the host withholds takes
    // its shortcut with it: Show rides on Hide/Show, and the removal chip on
    // the row it runs (Delete where Archive and Delete both exist, otherwise
    // either). Otherwise the row keeps offering what the host took away.
    const removalSourceKeys: readonly string[] =
      capabilitiesOf(worktree.localId).worktreeRetention === 'archive-or-delete'
        ? ['delete']
        : ['archive', 'delete'];
    const directActions = props.transformWorktreeMenuItems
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
    const allMenuItems = bulkMenu
      ? transformedItems
      : withHostMenuItems(
          transformedItems,
          props.getWorktreeExtraMenuItems?.(
            workspace.localId,
            worktree.localId,
          ),
        );
    // Notifications use one submenu in every sidebar style. Compact rows
    // additionally fold their rarer actions into More.
    const notificationMenuItems =
      foldWorktreeNotificationsIntoSubmenu(allMenuItems);
    const menuItems =
      props.compactWorktreeHoverActions === true
        ? foldWorktreeMenuIntoMore(notificationMenuItems)
        : notificationMenuItems;
    // Compact hover: Pin and Archive, copied from this row's own menu items
    // so a withheld or unavailable action stays out of the hover too.
    const pinItem = menuItems.find(
      (item) => item.key === 'toggle-pin' && !item.disabled && item.onSelect,
    );
    const archiveItem = menuItems.find(
      (item) => item.key === 'archive' && !item.disabled && item.onSelect,
    );
    const pinSelect = pinItem?.onSelect;
    const archiveSelect = archiveItem?.onSelect;
    // An Archive that can't run stays in the hover, greyed out, saying why:
    // one the menu offers but blocks right now, and one this row's client
    // doesn't offer at all, so the hover always ends on Archive. A
    // selection's menu archives through its own Archive item, so the row
    // claims nothing about archiving then.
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
            // An armed auto-archive or auto-delete badge already holds the
            // row's end with the removal; a second Archive beside it would
            // repeat it (Archive now stays in the right-click menu).
            ...(isAutoDeleteArmed(workspace.localId, worktree.localId)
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
          trigger = node;
        }}
        items={menuItems}
        directActions={hoverActions}
        hideTriggerForFinePointer={props.compactWorktreeHoverActions === true}
        // The menu portals outside the masked row, and its label is an
        // attribute replay keeps: a paired computer's task (CAN-8093) is
        // never named in it.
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
      // Compact hover: the ••• trigger is hidden for fine pointers, so the
      // title reserves room for the hover buttons alone.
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
  // Placement only; the frame paints itself on `--bg-sidebar` like desktop's
  // rail (web chat parity, slice 6) and owns the responsive `split`.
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
  // Archive is judged per chat by its owning project, so a fallback row never
  // borrows another project's capability (CAN-5461).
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
  // Live collaboration on a Work Entry (CAN-10742), judged by its owning
  // project as Archive is: a local Cowork project of this computer, with the
  // host's live share owner capability (CAN-10120). Bots aren't shared live
  // yet.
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
    // The rows of a tree-shaped Chats owner, under the Chats header rather
    // than their own project header (CAN-3898).
    headerless = false,
  ): JSX.Element => {
    // Pending projects belong to the viewer's own list, not Shared with me.
    const listPendingProjects = readOnly ? [] : (props.pendingProjects ?? []);
    const listUnavailableProjects = readOnly
      ? []
      : (props.unavailableProjects ?? []);
    // An organization's empty Projects list still reaches the host's empty
    // state below its Chats section (CAN-3537). An empty Personal list under
    // Chats lists the same "No projects yet" row as anywhere else: a header
    // with nothing under it reads as still loading.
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
          {/* The host's rows, unless the collapsible section already lists
              them once for the whole section. */}
          {props.workspacesSectionCollapsible ? null : props.additionalRows}
          {/* A list the host could not read is not an empty one: its own
              row (cloud offline) says why, so no "No projects yet". */}
          {props.projectsUnavailable === true
            ? null
            : (props.emptyProjectsSlot ?? (
                <SidebarNoneFoundRow
                  data-testid={props.testIds?.empty}
                  label={projectsEmptyLabel}
                />
              ))}
        </>
      );
    }
    const renderContextEmptyState = props.renderContextEmptyState;
    // The transient host-state gate is resolved PER ROW inside
    // `WorkspacesSidebarSections`, not here. It used to be list-level — "withhold
    // creation and reorder while ANY member's host cannot accept commands" —
    // which was exact only while sections kept the backends in separate lists.
    // In one mixed list it is lossy in the worst direction: a single
    // disconnected desktop row would withdraw create and reorder from every
    // cloud row, whose backend is reachable and which the host deliberately
    // keeps always-eligible. Handlers are therefore passed unconditionally and
    // each row decides for itself, mirroring `capabilitiesFor`'s per-row split.
    return (
      <SortableWorkspacesSidebar
        // Chats lists its one owner's rows; project pagination has nothing
        // to bound there.
        paginateProjects={!headerless}
        projectPaginationKey={readOnly ? 'shared' : 'projects'}
        // The Show choice belongs to the owned Projects list only: Chats is
        // headerless, and the read-only Shared with you list must not filter
        // to its own hidden rows.
        projectOrdering={headerless ? undefined : projectOrdering}
        headerless={headerless}
        hideWorkspaceCounts={props.hideWorkspaceCounts}
        // Early access (compact rows): project menus open by right-click
        // too, so their hover `•••` goes the way of the worktree rows'.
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
          // A flat project's live content, for the `alwaysShow: false` rule.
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
                setPendingWorkspaceRemoval({
                  workspaceId: workspaceLocalId,
                  name:
                    listWorkspaces.find(
                      (workspace) => workspace.localId === workspaceLocalId,
                    )?.name ?? workspaceLocalId,
                  presentation:
                    workspaceRemovalOf(workspaceLocalId) === 'delete'
                      ? 'delete'
                      : 'archive',
                  busy: false,
                  error: null,
                })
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
                // A queued row is inert until the queue finishes or stops.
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
          headerless || readOnly
            ? undefined
            : props.context?.kind === 'organization'
              ? renderContextEmptyState === undefined
                ? undefined
                : (): ReactNode =>
                    renderContextEmptyState({
                      chatsListed: suppressContextEmptyState,
                    })
              : // Never a bare header outside an organization either, and
                // never "No projects yet" over a list the host couldn't read.
                (): ReactNode =>
                  props.projectsUnavailable === true ? null : (
                    <SidebarNoneFoundRow
                      data-testid={props.testIds?.empty}
                      label={projectsEmptyLabel}
                    />
                  )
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
          // The glyph is the whole icon, as on cowork rows: a tinted tile
          // behind it would ring the 16px badge and avatar with project color.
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
          // The hover chevron is desktop's disclosure; other hosts keep the
          // header's trailing chevron beside the name.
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
        // Served only where a host actually owns the settings dialog. The
        // read-only rail (every protected route outside /chat) omits the
        // override, so the item — and with it the whole menu — is dropped
        // rather than rendered dead. Same policy as `isServed` for nav rows.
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

  // Web chat parity, slice 6: desktop renders the catch-all Cowork workspace
  // as a `Chats` section ABOVE the Projects header, not as a folder inside the
  // project list. Elected by its stable id, never by name: workspace names are
  // user-editable and non-unique, so a user project called "Personal" or
  // "Chats" must keep its place in the list. Only the FLAT catch-all
  // qualifies; a cloud workspace (cowork-typed but tree-shaped) never leaves
  // the list (REG-2819). Each context has its own catch-all: Personal's
  // `cowork-default`, or the organization's `cowork-org-<id>` in org scope.
  const cloudChatsWorkspaceId = cloudChatsWorkspace?.localId;
  useEffect(() => {
    if (!pendingCloudChat) return;
    if (pendingCloudChat.workspaceLocalId !== cloudChatsWorkspaceId) {
      setPendingCloudChat(null);
      return;
    }
    // Live /chat returns `pending`: select the row when the authoritative
    // snapshot publishes it, just as the former project-header action did.
    const newIds = pendingCloudChat.worktreeId
      ? [pendingCloudChat.worktreeId]
      : newWorktreeIdsAfterSnapshot(
          pendingCloudChat.baseline,
          pendingCloudChat.workspaceLocalId,
          snapshot.worktrees,
        );
    if (newIds.length === 0) return;
    setPendingCloudChat(null);
    // Multiple additions are ambiguous without a request correlation id.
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
  // The Projects menu's one hidden-projects control lists every owned
  // project in scope, hidden or not, from the snapshot itself: a collapsed
  // Projects section unmounts the list, and the control must not depend on
  // it. Keyed on the snapshot and id sets, not on the per-render arrays.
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
            // The same badge as the project's row, so a project without a
            // stored colour (a cloud one) shows its rail colour here too.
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
  // A collapsed body unmounts its empty-state reporter. The canonical
  // partition still proves there is no owned project, so keep creation visible
  // even before the body first mounts; pending project rows make it nonempty.
  const projectsPartitionEmpty =
    contentState === 'ready' &&
    ownedSections.length === 0 &&
    (props.pendingProjects?.length ?? 0) === 0 &&
    (props.unavailableProjects?.length ?? 0) === 0;
  // No headline for nothing: an empty Chats section renders nothing at all
  // (Daniil, 2026-09-16). Emptiness follows the section's own ownership rule
  // (unparented chats count only when the catch-all is the primary flat
  // workspace), so the gate and the list can never disagree.
  const defaultChatsCount = defaultChatsWorkspace
    ? standaloneChatsForWorkspace(scopedSnapshot, defaultChatsWorkspace).length
    : 0;
  // A host that supplies its own rows also owns the emptiness rule, and the
  // header stays while empty whenever its "+" can start a chat: that "+" is
  // the only route to a first chat, on desktop and portal alike (CAN-3537).
  // An elected cloud owner keeps its header while empty, creatable or not:
  // the server elected it as this account's home for chats.
  const hostKeepsChatsSection =
    props.renderChatsSectionRows !== undefined ||
    props.onCreateChatsSectionChat !== undefined;
  // `'waiting'` is the first moment of a load, before the delayed skeleton
  // shows: the skeleton already holds its place, invisible, so the Projects
  // header below never moves down when it appears.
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
  // The tree owner's "+" creates in THAT workspace, exactly as its project
  // header's did; a host's flat-owner chat callback never applies to it.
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
            .then(
              async (): Promise<WorktreeCreateResult | undefined> =>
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
  const chatsSection =
    chatsOwner && chatsSectionVisible ? (
      <div
        data-testid={testIds?.chatsSection ?? 'remote-control-chats-section'}
        data-workspace-id={chatsOwner.localId}
        // The rail advertises the state that changes what the header's click
        // means (stuck: back to the rows), as desktop's section did.
        data-sidebar-chats-stuck={chatsStuck ? 'true' : undefined}
        // `contents`: this wrapper must NOT generate a box. A sticky element
        // cannot leave its containing block, so a wrapper that ends where the
        // section ends would drag the Chats header off screen the moment its
        // own rows scrolled past — and the header's whole job in that state is
        // to still be there, as the way back to them. Desktop renders the
        // header and its rows as flat siblings for exactly this reason.
        //
        // The gap above the header therefore belongs to the spacer below
        // rather than to padding here; a host that owns the scroll viewport
        // also owns the sticky group directly above (desktop's pinned More row
        // and its literal 12px gap), so it needs no gap at all.
        // `contents` on both: a wrapper that ends with this section would
        // bound the sticky header inside it, so the header would scroll away
        // exactly when Projects arrives — and the stack would break.
        className="contents"
      >
        {props.scrollOwner === 'host' ? null : (
          // The 4px the boxless wrapper can no longer carry as padding.
          <div aria-hidden="true" className="h-1" />
        )}
        <StandaloneChatsSidebarSection
          key={chatsOwner.localId}
          // `scopedSnapshot`, not `snapshot`: develop narrowed every other
          // consumer to the scoped view while this branch was open, and the
          // Chats section must not be the one place that still lists chats
          // from outside the active scope.
          snapshot={scopedSnapshot}
          workspace={chatsOwner}
          // A tree owner's rows carry their own item groups (below).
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
          // Desktop's Chats header carries a settings control; wiring it
          // here gives both hosts the same one. Passed only when the action
          // can actually run — the host either overrides it or supplies the
          // dialog's own data loaders — so a host that cannot open settings
          // renders no control rather than a dead one.
          onOpenSettings={
            chatsOwnerSettings
              ? (): void => openSettings(chatsOwner.localId)
              : undefined
          }
          // A tree owner collapses as its project header did; the flat
          // catch-all is the Chats section's own key in the sections store.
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
          showActivityAge={props.showChatActivityAge}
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
            // Host-rendered rows carry the cowork workspace's own id (desktop's
            // legacy row does); giving the section the same id would double it.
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
            sectionEmpty:
              testIds?.chatsSectionEmpty ??
              'remote-control-chats-section-empty',
            sectionContent: testIds?.chatsSectionContent,
            chatRow: testIds?.standaloneChatRow,
          }}
          // A tree owner reuses the project worktree rows, headerless, so its
          // menus, groups, status, and reveal behave as they did in Projects.
          renderRows={
            cloudChatsWorkspace
              ? ({ collapsed }): ReactNode =>
                  // The tree owner's headerless list draws nothing while it
                  // has no chats; the section still says so.
                  cloudChatsRows.length === 0 ? (
                    collapsed ? null : (
                      <SidebarNoneFoundRow
                        data-testid={
                          testIds?.chatsSectionEmpty ??
                          'remote-control-chats-section-empty'
                        }
                        label={
                          chatsSectionEmptyLabel ??
                          (props.context?.kind === 'organization'
                            ? undefined
                            : NO_CHATS_YET_LABEL)
                        }
                      />
                    )
                  ) : (
                    renderWorkspaceList(
                      [{ ...cloudChatsWorkspace, collapsed }],
                      {
                        hiddenWorkspacesToggle: `${hiddenWorkspacesToggleId}-chats`,
                      },
                      false,
                      false,
                      true,
                    )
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
          // No overflow actions for a tree owner (CAN-3108 owns those); the
          // host's menu and pending flag belong to the flat catch-all.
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
          // Desktop's cap. Chats sits above the project list, so an uncapped
          // list pushes every project below the fold.
          maxEntries={CHATS_SECTION_VISIBLE_ENTRIES}
          // Never a bare header: an organization's empty Chats reads like its
          // empty Projects list, anywhere else it has no chats yet, and a host
          // that names its own line lists that instead (CAN-2989).
          listsNoneFoundWhenEmpty
          emptyLabel={
            chatsSectionEmptyLabel ??
            (props.context?.kind === 'organization'
              ? undefined
              : NO_CHATS_YET_LABEL)
          }
          // No fallback to `onCreateWorktree`. Creating a chat in this bucket
          // is NOT creating a worktree: the Chats workspace is cowork, and
          // both the desktop adapter and the portal's relay of it reject a
          // worktree create there outright. A host with no chat-creation
          // action supplies nothing and the control does not render — the rule
          // the settings gear already follows.
          onCreateChat={
            cloudChatsWorkspace
              ? createCloudChatsChat
              : props.onCreateChatsSectionChat
          }
        />
      </div>
    ) : null;

  // Desktop's section header vocabulary (slice 6): 32px, product `text-s`,
  // quaternary at rest and secondary on hover, chevron and add-project "+"
  // revealed on hover, no rules. Sticky inside the scroll region so it stays
  // put while the list scrolls beneath it, as desktop's does.
  const canAddWorkspace =
    props.onCreateWorkspace !== undefined ||
    props.onOpenCreateWorkspaceOverride !== undefined;
  // A header below a sticky Chats header seats under it, as Projects does.
  const belowChatsHeader =
    props.scrollOwner !== 'host' && chatsSection !== null;
  // Only a section after Chats in the user's order seats under its header.
  const sectionFollowsChats = (section: SidebarSectionId): boolean =>
    shownSections.indexOf('chats') !== -1 &&
    shownSections.indexOf('chats') < shownSections.indexOf(section);
  // Import session belongs to the Projects header only while one project is
  // listed; with more, each project's own menu carries it.
  const listedProjectIds = projectVisibilityOptions
    .map((option) => option.id)
    .filter((id) => !hiddenProjectIds.includes(id));
  const onImportSession = props.onImportSession;
  const projectsImportTarget =
    onImportSession !== undefined && listedProjectIds.length === 1
      ? listedProjectIds[0]
      : undefined;
  // After optional creation actions, every host shows sort, session import and
  // the one hidden-projects control. Picking a sort mode is a command and
  // closes the menu; the visibility rows are multi-select and leave it open.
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
  const workspacesHeader = (
    <RailSectionHeader
      kind="projects"
      label={WORKSPACE_LABEL_PLURAL}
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
      createRevealed={
        props.addWorkspaceRevealed === true ||
        projectsListEmpty ||
        projectsPartitionEmpty ||
        contentState === 'empty'
      }
    />
  );

  // Without a context header, Search keeps its navigation row or narrow strip
  // seat. Every placement uses the same disclosure, input and results overlay.
  const searchPresentation = sidebarNavItemPresentation(
    <SearchIcon size={16} />,
    'Search',
    chatSearchRevealed,
    touch,
    navStrip,
  );
  // Search opens the field right below the fixed block, so on a rail whose
  // nav rows scroll it stays up there with New task (CAN-10098).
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

  // Everything Activity replaces: the Chats section, shared and owned
  // projects, standalone chats, and host trailing rows. Fixed navigation and
  // the search overlay sit outside it.
  // Each section's rows, rendered in the user's order (the sections store's
  // layout). A section the host cannot show renders nothing.
  const chatsNode = (
    <>
      {chatsSectionLoading && (
        // Reserve the section before the snapshot supplies its rows and actions.
        <div
          className={
            contentState === 'waiting' ? 'contents invisible' : 'contents'
          }
          aria-hidden={contentState === 'waiting' ? true : undefined}
        >
          {props.scrollOwner === 'host' ? null : (
            <div aria-hidden="true" className="h-1" />
          )}
          <SidebarChatsSkeleton
            rowStatusPlacement={props.chatsRowStatusPlacement}
          />
          {!props.renderProjectsBand && (
            <div aria-hidden="true" className="h-3" />
          )}
        </div>
      )}
      {contentState === 'ready' && !chatsSectionLoading && chatsSection}
      {contentState === 'ready' &&
        !chatsSectionLoading &&
        chatsSection &&
        !props.renderProjectsBand && (
          // Desktop leaves 12px between the Chats section and the
          // Projects header; a spacer rather than header padding, so the
          // sticky header keeps its 32px band. A host band carries its
          // own gap.
          <div aria-hidden="true" className="h-3" />
        )}
    </>
  );
  const sharedNode = (
    <>
      {((contentState === 'ready' && sharedSections.length > 0) ||
        props.sharedWithMeNotices) && (
        // Boxless, as the Chats and Bots sections are (CAN-10105): its header
        // sticks like theirs, and a sticky header only sticks inside its
        // parent box. Boxed, it left with the last shared row and showed the
        // stuck header beneath for the gap before Projects covered it.
        <section
          data-testid="remote-control-shared-with-me-section"
          aria-labelledby="portal-shared-with-me-heading"
          className="contents"
          data-sidebar-flow-section=""
        >
          {/* The shared rail header, as Bots and Projects use: it sticks,
              under a sticky Chats header when one is up, and names the
              section. */}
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
          <div aria-hidden="true" className="h-3" />
        </section>
      )}
      {props.sharedWithYouSection}
    </>
  );
  const projectsNode = (
    <>
      {/* A host rail seats the header inside its own sticky band, HERE
          in the flow after the Chats section — the legacy section's
          shape, which the rail's seat geometry (the band's height, the
          workspace-header seat it publishes, the row clip) assumes. A
          header left below the band read as "external" and seated one
          header-height under the line every consumer measures against. */}
      {props.renderProjectsBand
        ? props.renderProjectsBand(workspacesHeader)
        : workspacesHeader}
      {/* The Projects list, addressable apart from the rail (desktop:
            `sidebar-section-code`). `contents`: no box, so the sticky header
            above keeps the scroller as its parent. */}
      <div className="contents" data-testid={testIds?.workspacesSection}>
        {props.workspacesSectionCollapsible &&
        workspacesSectionCollapsed ? null : railLoading ? (
          // Invisible while `'waiting'`: the skeleton's place is held from
          // the first render, so nothing shifts when it shows.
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
          // A list the host could not read is unknown, not empty: the list
          // below lists the host's own row (cloud offline) instead.
          props.projectsUnavailable !== true &&
          (props.pendingProjects?.length ?? 0) === 0 &&
          (props.unavailableProjects?.length ?? 0) === 0 ? (
          // The same row every empty sidebar section lists (CAN-3550): row
          // height, and the label where a project name starts. The header's
          // "+" is revealed while the list is empty, so it is the next step.
          <SidebarNoneFoundRow
            data-testid={testIds?.empty}
            label={projectsEmptyLabel}
          />
        ) : (
          <div
            // The host rail's sticky band is TRANSPARENT (the macOS
            // translucent sidebar has no opaque surface to hide behind),
            // so rows are occluded by a scroll-driven `clip-path` rather
            // than by paint order. Without this the band's z-index is
            // irrelevant and every row shows straight through it.
            //
            // The mark is how the rail finds this container to write the
            // clip geometry onto; the class is the animation that consumes
            // it. Host-only because both live in the desktop renderer's
            // stylesheet — the portal has an opaque sidebar and needs
            // neither.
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
            {/* The global standalone block is the fallback for hosts with
              no flat-layout project to own those chats. A cloud
              project is repoless but tree-shaped and owns none of
              them, so it must not suppress this block (REG-2819). */}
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
  // A section the order can put ahead of Projects carries
  // `data-sidebar-flow-section` (or, for the Chats rows,
  // `data-sidebar-chats-mask`): the desktop rail sums their heights to know
  // when the project rows reach its sticky band (SIDEBAR_FLOW_SECTION_SELECTOR).
  const sectionNodes: Readonly<Record<SidebarSectionId, ReactNode>> = {
    bots: props.botsSection,
    chats: chatsNode,
    shared: sharedNode,
    projects: projectsNode,
  };
  // Activity replaces every section but Bots, which stays above it.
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
  // A drawer that scrolls itself is a phone's navigation sheet: there, the
  // header, context row and nav block pinned above the list left only a
  // sliver of the screen for projects. They scroll away with the list
  // instead, and only the footer stays put. A rail keeps them fixed, and a
  // host-owned viewport (desktop) lays this surface out itself.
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
      {/*
          With unserved nav keys dropped from both regions, this wrapper can
          come out completely empty (no rows, no More) under navigation-only
          chrome — `commandChrome` always renders New Task, if only disabled.
          Skip it rather than render bare padding.
        */}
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
          // Desktop's fixed nav block: 1px between rows, 8px sides and top.
          // When the nav rows scroll, only New task stays here, 1px above
          // them, as desktop's does. While the rail's search is revealed the
          // rows wait here instead, above the field (CAN-10105).
          className={`relative flex shrink-0 flex-col gap-px px-2 pt-2 ${navRowsScroll ? 'pb-px' : 'pb-1'}`}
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
                // Desktop's `SidebarNavRow`: the same row vocabulary as every
                // nav row beneath it, selected while the Home page shows.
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
              // Below the breakpoint: one row of 44px icon buttons under New
              // task, so the nav block stays two rows tall in a phone drawer.
              // Above it the wrapper draws no box and the rows stack as
              // before. Within the fixed block it stays mounted across the
              // breakpoint; a rail whose nav scrolls (CAN-10098) moves the
              // rows, so crossing there remounts More and focus follows it.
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
          // Escape is handled below: clear first, then collapse.
          clearOnEscape={false}
          ref={chatSearchInputRef}
          // Revealing a disclosure that the user cannot then type into is
          // a dead click; focus follows the reveal, never the row default.
          autoFocus={chatSearchDisclosed}
          value={chatSearchQuery}
          onValueChange={setChatSearchQuery}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            // Clear first, collapse second: Escape on a typed query means
            // "undo the query", and only an already-empty one means
            // "put the affordance away".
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
      // In a scrolling drawer the results take the list's place in
      // the flow, under the field, instead of covering a viewport
      // that now also holds the field and the nav above it.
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
        // While chats are still syncing an empty result is not an answer
        // yet: the syncing line above says so on its own.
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
        // Desktop's top menu (CAN-10098): the nav rows lead the scrolling
        // list under the fixed New task, and fade out under it as they go.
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
      {activityAttached && shownSections.includes('bots') && props.botsSection}
      {activityAttached ? (
        <SidebarActivityModeSwitch
          host={activityHost}
          capabilities={capabilities}
          touch={touch}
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
        // Nested in a host rail, this frame must not clip: `overflow: hidden`
        // would become the sticky scrollport for the section headers inside.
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
            // Marks the scrolling viewport when this surface owns it, so the
            // shared geometry helpers can find it without the desktop rail's
            // test id. Omitted under a host rail, whose own viewport is the
            // real scroller — marking this non-scrolling box would shadow it.
            {...(props.scrollOwner === 'host'
              ? {}
              : { [SIDEBAR_VIEWPORT_ATTR]: '' })}
            // On a rail the grouped tree stays mounted under the results
            // overlay so scroll position survives a search, but its visually
            // covered controls must not stay reachable by keyboard or
            // assistive tech while the overlay is up. A scrolling drawer has
            // no overlay: it hides the list below instead, which keeps its
            // sections and paging but not its scroll offset.
            inert={!chromeScrolls && chatSearchActive}
            aria-hidden={(!chromeScrolls && chatSearchActive) || undefined}
            // `isolate`: the sticky Projects header inside carries `z-10`,
            // and so does the sibling search-results overlay above. Without
            // its own stacking context the header (later in DOM order) would
            // paint over the overlay's first rows.
            className={
              props.scrollOwner === 'host'
                ? // Deliberately bare. `isolate` would make this whole subtree
                  // one stacking context painted in DOM order — after the host
                  // rail's sticky More/Projects band, which is a sibling BEFORE
                  // it — so every scrolling row would paint straight over that
                  // band no matter what z-index the band carried. `relative`
                  // would likewise re-base `offsetTop` for anything measuring
                  // against the viewport.
                  undefined
                : 'relative isolate h-full overflow-y-auto overflow-x-hidden overscroll-contain px-2 pb-2'
            }
          >
            {chromeScrolls ? (
              <>
                {/* Cancels the viewport's side padding: the chrome carries its own. */}
                <div
                  data-testid="remote-control-sidebar-scrolling-chrome"
                  className="-mx-2 flex flex-col"
                >
                  {topChrome}
                  {chatSearchField}
                  {chatSearchResultsPanel}
                </div>
                {/* Hidden, not unmounted, while results show: the tree keeps
                    its expanded sections and paged lists across a search. */}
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
            // One seat per listed workspace, marked with its id. The rail's
            // band creates the container; only the list knows which
            // workspaces exist, so the rows belong here. Empty and hidden
            // until a section portals its header copy in.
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
          // Projects, pinned to the foot of the rail while the real header is
          // below the fold — which an expanded chat list makes the normal case.
          // Sticky cannot do this: it never lifts an element above its own
          // place in the flow, and Chats is a top-level sibling of Projects.
          //
          // OUTSIDE the scroll viewport on purpose, as the desktop rail does
          // it. Floating it over the viewport means masking the rows passing
          // underneath, and that mask is re-rasterised over a multi-thousand
          // pixel layer every scroll frame. Out here nothing renders behind it.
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
          // The status strip's rule separates it from the SCROLLING list. A
          // callout already stands between the two as its own bounded object,
          // so the rule would be a second divider inside one small block of
          // chrome — three lines in as many rows, which is what the card was
          // supposed to make the sidebar quieter than.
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
      {/* Same guard, same reason as the worktree confirm below: this one
       * awaits `onDeleteWorkspace` optionally and then clears itself, so an
       * absent handler reads as a completed removal. */}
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
              : 'Its work is removed. This can’t be undone.'
          }
          errorMessage={pendingWorkspaceRemoval.error}
          // The removal error reaches here as message text only, so typed
          // refusals and failures a paired desktop already recorded can't be
          // told apart; recording it here would double-count or log expected
          // refusals.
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
          // A rejected removal keeps the dialog open and shows why, so a
          // failure is distinguishable from a slow success and can be retried.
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
                // The owner that issued this is gone; the dialog went with it
                // and must not be revived from here.
                if (generationRef.current !== generation) return;
                setPendingWorkspaceRemoval(null);
              } catch (error) {
                offerLifecycleJournalQuarantine(error);
                if (generationRef.current !== generation) return;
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
      {/* Handler presence is re-checked at render, not only when the owner
       * changes: a confirm that calls an absent `onArchiveWorktree` closes
       * the dialog anyway, so it would report a removal that never ran. The
       * settings dialog below has always been guarded this way. */}
      {standaloneScheduleWarning && (
        <ArchiveScheduleConfirmDialog
          schedules={standaloneScheduleWarning}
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
            onDelete={
              props.onDeleteWorkspace &&
              // The danger tab now asks the capability rather than inferring
              // removal from handler presence alone.
              workspaceRemovalOf(settingsWorkspace.localId) !== false &&
              props.isWorkspaceCommandDisabled?.(settingsWorkspace.localId) !==
                true
                ? async (): Promise<void> => {
                    const generation = ownerGeneration;
                    try {
                      await props.onDeleteWorkspace?.(
                        settingsWorkspace.localId,
                      );
                    } catch (error) {
                      offerLifecycleJournalQuarantine(error);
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
              // Same generation guard as the removal below: the owner-change
              // reset drops the optimistic metadata, and a save that was
              // already awaiting its command would otherwise write it back
              // under an owner that never issued it.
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
                        // Capture after the command returns. A workspace
                        // snapshot applied while the request was in flight is
                        // already reflected above and must not be mistaken for
                        // a later acknowledgement.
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
              // Only a changed, whole-day value is sent; the dialog refuses an
              // empty or out-of-range one before this runs. A retry after a
              // later failure does not resend it.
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
            onClose={() => setSettingsDialog(null)}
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
