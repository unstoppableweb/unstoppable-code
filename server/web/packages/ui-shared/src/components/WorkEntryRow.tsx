'use client';

import { CompositeListRow } from '../primitives/ListRow';
import type { WorkEntryAutoDeleteRowState } from '@canopy/protocol';
import { SidebarAutoDeleteBadge } from './SidebarAutoDeleteBadge';

import { Dot } from '../primitives/Badge';
import {
  memo,
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type HTMLAttributes,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import {
  MenuDivider,
  DEFAULT_MENU_ROW_STYLE,
  MenuItem,
  MenuItemIcon,
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
} from '../primitives/MenuItem';
import {
  SpaceNotificationMenuItems,
  spaceNotificationMenuUnavailable,
  type SpaceNotificationMenuChoice,
  type SpaceNotificationMenuState,
} from './SpaceNotificationMenu';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { Menu, MenuPointAnchor } from '../primitives/Menu';
import { RailIconButton } from './RailIconButton';
import { SharedWithTeammatesBadge } from './SharedWithTeammatesBadge';
import {
  CONTEXT_MENU_POINTER_OFFSET,
  useContextMenuPlacement,
} from '../primitives/context-menu-placement';
import { SidebarRowAge } from './SidebarRowAge';
import {
  AgentStateGlyph,
  HELD_TASK_GLYPH_LABEL,
  backgroundTasksLabel,
} from './AgentStateGlyph';
import { ChoiceMark } from '../primitives/Choice';
import { SidebarPinMenuItem } from './SidebarPinMenuItem';
import { SidebarPinnedBadge } from './SidebarPinnedBadge';
import { Tooltip } from '../primitives/Tooltip';
import { StatusGlyph } from '../primitives/StatusGlyph';
import {
  ArchiveBoxIcon,
  ArchiveIcon,
  CheckIcon,
  MoreHorizontalIcon,
  ListChecks,
  PencilIcon,
  PinFilledIcon,
  PinIcon,
  SettingsIcon,
  TrashIcon,
  UserGroupIcon,
  type AppIcon,
} from '../icons/AppIcons';
import { LIVE_COLLABORATION_ACTION_LABEL } from '../lib/live-collaboration-label';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import {
  resolveSelectionClick,
  focusSelectionRow,
  resolveSelectionKey,
  shiftMouseDownSuppressesTextSelection,
} from '../lib/sidebar-row-selection-gestures';

/** Surfaces that mount a visual copy of a selected row (CAN-3127). */
export type WorkEntryRowPinnedSurface = 'pin-top' | 'pin-bottom';

/** A Work Entry's user-driven completion state. */
export type WorkEntryRowStatus = 'active' | 'done';

/**
 * Marks a row that handles its own clicks for the bulk selection. Same value
 * as `@canopy/ui-app`'s `SIDEBAR_SELECTION_ROW_ATTR`, which this package
 * cannot import.
 */
export const WORK_ENTRY_SELECTION_ROW_ATTR = 'data-worktree-selection-row';

/**
 * The row's part in the rail's bulk selection (CAN-3975), with macOS Finder
 * rules. Command-click (Ctrl-click off macOS) toggles, Shift-click ranges
 * from the anchor, Shift+Up/Down extend the range, `x` toggles the focused
 * row, Cmd/Ctrl+A selects the list, and Esc clears. A plain click opens the
 * entry, ends an active selection, and anchors Shift ranges on this row.
 */
export interface WorkEntryRowMultiSelect {
  readonly selectMode?: boolean;
  readonly onSelectItem?: () => void;
  /** This row is in the selection: the open row's fill and an sr-only label. */
  readonly selected: boolean;
  /** The row can join the selection. */
  readonly selectable: boolean;
  /** The row's selection key, which Shift+Up/Down focus finds rows by. */
  readonly rowKey: string;
  /** Any row in the rail is selected: a plain click opens and clears. */
  readonly active: boolean;
  /** Esc clears the selection; off while a batch runs. */
  readonly escapeClears: boolean;
  readonly onToggle: () => void;
  readonly onSelectRange: () => void;
  readonly onSelectAll: () => void;
  /** A plain click: clears the selection and anchors Shift ranges here. */
  readonly onAnchor: () => void;
  /** Shift+Up/Down: moves the range's far end; the key of the row to focus. */
  readonly onExtend: (step: 1 | -1) => string | undefined;
  readonly onClear: () => void;
}

/** A viewport point, such as the position of a right-click. */
export interface WorkEntryRowPoint {
  x: number;
  y: number;
}

/**
 * The host's drag-and-drop binding for a sortable row. Supplying it makes the
 * row a drag source: the row takes the ref, style, and attributes, and
 * forwards pointer-downs that do not start on one of its controls.
 */
export interface WorkEntryRowDragBinding {
  /** The sortable node ref (dnd-kit's `setNodeRef`). */
  ref?: Ref<HTMLDivElement>;
  /** The drag transform and transition. */
  style?: CSSProperties;
  /** Sortable ARIA attributes; the row keeps its own role and tab stop. */
  attributes?: HTMLAttributes<HTMLDivElement>;
  /** Drag activator, called only for pointer-downs outside the controls. */
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  /** Dims the row while it is being dragged. */
  isDragging?: boolean;
}

/** What a host needs to build the rows of a Work Entry's menu. */
export interface WorkEntryRowMenuContext {
  readonly onSelectItem?: () => void;
  /** Closes the menu. Call it before running the chosen command. */
  close: () => void;
  /**
   * The automation id for a menu row, e.g. `testIdFor('-rename')`. Carries
   * the row's base id and, on a pinned copy, its surface suffix.
   */
  testIdFor: (suffix: string) => string;
}

/** Everything a host needs to render the menu surface itself. */
export interface WorkEntryRowMenuRenderProps extends WorkEntryRowMenuContext {
  open: boolean;
  /** The ••• button: the anchor, and the element that toggles the menu. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  /**
   * The right-click position or, opened from the keyboard, the row's
   * bottom-left corner; `null` anchors under the ••• button.
   */
  anchorPoint: WorkEntryRowPoint | null;
  /** Where the menu returns focus: the row or button that opened it. */
  returnFocusRef: RefObject<HTMLElement | null>;
  /** The automation id for the menu surface (`-menu-popover`). */
  popoverTestId: string;
  /**
   * Opened with the Context Menu key or Shift+F10: the menu should take focus
   * so arrow keys and Enter operate it. Pointer opens keep focus in place.
   */
  openedFromKeyboard: boolean;
}

export interface WorkEntryRowProps {
  /** The Work Entry title. */
  title: string;
  /**
   * Base automation id, e.g. `sidebar-work-entry-${id}`. The row appends its
   * part suffixes (`-menu`, `-status-slot`, …) and, on a pinned copy, the
   * surface suffix after them.
   */
  testId: string;
  /** The Work Entry id, forwarded as `data-standalone-chat-id`. */
  entryId: string;
  /** Identity glyph shown in place of the leading status or done mark. */
  leadingGlyph?: ReactNode;
  /**
   * `false`: a selected row stays selected (`aria-current`) but is not the
   * sticky selected-item pin's flow row. For rows outside the workspace
   * lists, such as the Bots section, so the active chat keeps its pin.
   */
  stickySelection?: boolean;
  /** `'done'` shows the leading checkmark and suppresses trailing status. */
  status?: WorkEntryRowStatus;
  /**
   * Where the row's status shows. `trailing` (default): the Working spinner
   * and one attention dot on the right, the done check on the left.
   * `leading` (desktop early access): one indicator in the leading slot,
   * orange for a waiting question, a loader while a turn runs, blue for
   * unread, grey otherwise, so the right side is left to the age.
   */
  statusPlacement?: 'trailing' | 'leading';
  /** Whether the row is the open Work Entry. */
  selected?: boolean;
  /** A chat in the entry has a turn in flight: shows the Working spinner. */
  working?: boolean;
  /**
   * A Bot's task waiting for a free slot (CAN-10389): the hourglass takes the
   * spinner's place, and the row never shows both.
   */
  held?: boolean;
  /**
   * Live background tasks in the entry's chats: the neutral background
   * spinner while no turn runs (turn-state D15). Hosts without the data omit
   * it.
   */
  backgroundTasks?: number;
  /** An agent question waits for an answer: the orange dot. Beats unread. */
  hasPendingQuestion?: boolean;
  /** A chat in the entry has output the user has not viewed: the blue dot. */
  hasUnread?: boolean;
  /** Shows the shared-with-teammates badge. */
  sharedWithTeammates?: boolean;
  /**
   * The user pinned the entry to the top of its list: shows the quiet pin
   * left of the shared badge and any status. Unrelated to
   * {@link pinnedSurface}, which marks a sticky copy of the selected row.
   */
  pinnedToTop?: boolean;
  /**
   * The creator mark of an entry a Bot created (BOTS-21), right after the
   * title, left of the pin and status. It stays left of the hover actions,
   * inside the title's action reserve. Absent, the row renders as before.
   */
  creatorSlot?: ReactNode;
  /** Agent-armed removal intent, outside the live-status priority chain. */
  autoDelete?: WorkEntryAutoDeleteRowState;
  onAutoDeleteActivate?: () => void;
  autoDeleteReadOnly?: boolean;
  /**
   * When the entry last had activity (epoch ms or ISO string). Set, an idle
   * row shows its compact age (`5m`, `3h`, `2d`) on the right. A live status
   * takes that spot instead, and the hover actions replace it.
   */
  lastActivityAt?: string | number;
  /**
   * Renders the row as a pinned copy of the selected item. The copy suffixes
   * its automation ids and never carries the entry id or the selected-item
   * measurement mark, and ignores any drag binding.
   */
  pinnedSurface?: WorkEntryRowPinnedSurface;
  /**
   * Keeps the row's selection but opts it out of the sticky selected-item
   * pin, for a row whose owning header is not a workspace header (CAN-2363).
   */
  disableSelectedPin?: boolean;
  /**
   * Where the sticky selected-item pin seats this row's copy, forwarded as
   * `data-sidebar-selected-pin-seat`. Omit for a row under a workspace
   * header; the header-less Chats rows seat under the Chats header.
   */
  selectedPinSeat?: string;
  /** A removal is in flight: the row fades and stops taking input. */
  removing?: boolean;
  /**
   * Raises the row to the 44px touch minimum, for a host that renders it in a
   * touch drawer. The desktop rail leaves it off and keeps its 32px rows.
   */
  touchTarget?: boolean;
  /** Makes the row a drag source. Omit for a static row. */
  drag?: WorkEntryRowDragBinding;
  /**
   * The bulk selection (CAN-3975). Omit where the host offers none; a pinned
   * copy ignores it.
   */
  multiSelect?: WorkEntryRowMultiSelect;
  /** Opens the Work Entry. Runs on click, Enter, and Space. */
  onOpen?: () => void;
  /** Host-neutral intent to open this row; does not select or move focus. */
  onIntent?: (phase: 'start' | 'end', source: 'pointer' | 'focus') => void;
  /**
   * Shows the hover Delete button. The host confirms and removes; omit it on
   * a surface that cannot delete.
   */
  onDelete?: (event: MouseEvent<HTMLButtonElement>) => void;
  /**
   * Why the entry cannot be deleted right now. Set, it keeps the hover Delete
   * button visible but disabled, with this reason as its tooltip.
   */
  deleteDisabledReason?: string;
  /**
   * `classic` (default): hover shows Delete and •••. `compact` (desktop early
   * access, as on focused worktree rows): hover shows Pin and Archive, the
   * full menu opens on right-click (••• stays for touch only), and a pinned
   * row shows a pin icon beside its age, exactly where the hover Pin lands.
   */
  hoverActions?: 'classic' | 'compact';
  /**
   * The title's own tooltip. Off where a hover card beside the row already
   * shows the full title, so the two never stack (CAN-10633).
   */
  titleTooltip?: boolean;
  /** Compact hover Pin / Unpin, called with the next pin state. */
  onTogglePin?: (pinned: boolean) => void;
  /** Compact hover Archive. The host confirms and archives. */
  onArchive?: () => void;
  /**
   * Compact hover Settings cog, left of Pin, as a project row's header has.
   * Pin and Archive keep their places; the title reserves a third slot.
   */
  onOpenSettings?: () => void;
  /** The cog's accessible name and tooltip. Defaults to Settings. */
  openSettingsLabel?: string;
  /**
   * Why the entry cannot be archived right now. Set, the compact Archive
   * button stays in place, disabled, with this reason as its tooltip.
   */
  archiveDisabledReason?: string;
  /**
   * Names the compact `onArchive` button for a row whose second hover action
   * is not an archive, such as a Bot's Hide from sidebar, which hides the row
   * only. Unset, the button is Archive with the archive box.
   */
  archiveAction?: WorkEntryRowCompactAction;
  /**
   * Compact rows only: an action in the Pin slot of a row that has no Pin,
   * such as a legacy Orchestrator task's Migrate into a Bot (CAN-9530).
   * Ignored beside `onTogglePin`.
   */
  leadingAction?: WorkEntryRowLeadingAction;
  /**
   * Compact rows only: with no `onArchive`, show ••• in the empty Archive
   * slot on a mouse too, not only on touch, so a row whose menu holds its
   * other actions (a Bot row) shows its menu button on hover.
   */
  menuButtonOnHover?: boolean;
  /**
   * The rows of the entry's menu, shown in the shared menu surface under the
   * ••• button or at a right-click. Supplying this (or `renderMenu`) shows
   * the ••• button and enables the context menu.
   */
  renderMenuItems?: (menu: WorkEntryRowMenuContext) => ReactNode;
  /**
   * Renders the whole menu surface instead of the shared one, for a host
   * that owns its own anchored menu. Takes precedence over
   * `renderMenuItems`, and is called whether or not the menu is open.
   */
  renderMenu?: (menu: WorkEntryRowMenuRenderProps) => ReactNode;
  /** Accessible name for the shared menu surface. */
  menuLabel?: string;
  /**
   * The unread-chats preview, shown while the attention dot is hovered or
   * focused and the entry has unread chats. `anchorRect` is the row's rect.
   */
  renderUnreadPreview?: (anchorRect: DOMRect) => ReactNode;
}

/** Controls whose pointer-downs and key presses belong to them, not the row. */
const INTERACTIVE_TARGET_SELECTOR =
  'button, input, textarea, select, a, [contenteditable="true"]';

/**
 * Whether an event started in the row's own DOM subtree. React bubbles
 * synthetic events through the component tree, so events from a portaled
 * descendant (the menu surface, the unread preview) reach the row's handlers
 * even though their targets sit under `document.body`; those are not the
 * row's to handle.
 */
function isOwnTarget(target: EventTarget, row: HTMLDivElement): boolean {
  return target instanceof Node && row.contains(target);
}

/** Whether an event started on one of the row's own controls. */
function isInteractiveTarget(
  target: EventTarget,
  row: HTMLDivElement,
): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest(INTERACTIVE_TARGET_SELECTOR);
  return control !== null && control !== row && row.contains(control);
}

/**
 * The automation id for a part of a Work Entry row: the base id, the part
 * suffix, then the pinned-copy surface suffix (CAN-3127's convention).
 */
export function workEntryRowTestId(
  testId: string,
  suffix = '',
  pinnedSurface?: WorkEntryRowPinnedSurface,
): string {
  return `${testId}${suffix}${pinnedSurface ? `-${pinnedSurface}` : ''}`;
}

/**
 * One Work Entry row in a sidebar list: a leading done slot, the title, the
 * pin and shared badges, the trailing status (Working spinner plus one attention dot),
 * and hover Delete and ••• actions.
 *
 * Pure display, shared by the desktop rail and the web portal's Chats
 * section (CAN-3053). The host owns every command, dialog, store, and menu
 * row: it passes state in and callbacks and slots out. Actions the host
 * cannot perform are omitted by leaving their callback out, and the title
 * reserves room for exactly the actions that render.
 */
function WorkEntryRowImpl({
  title,
  testId,
  entryId,
  leadingGlyph,
  stickySelection = true,
  status = 'active',
  statusPlacement = 'trailing',
  selected = false,
  working = false,
  held = false,
  backgroundTasks = 0,
  hasPendingQuestion = false,
  hasUnread = false,
  sharedWithTeammates = false,
  pinnedToTop = false,
  creatorSlot,
  autoDelete,
  onAutoDeleteActivate,
  autoDeleteReadOnly = false,
  lastActivityAt,
  pinnedSurface,
  disableSelectedPin = false,
  selectedPinSeat,
  removing = false,
  touchTarget = false,
  drag,
  multiSelect: multiSelectProp,
  onOpen,
  onIntent,
  onDelete,
  deleteDisabledReason,
  hoverActions = 'classic',
  titleTooltip = true,
  onTogglePin,
  onArchive,
  onOpenSettings,
  openSettingsLabel,
  archiveDisabledReason,
  archiveAction,
  leadingAction,
  renderMenuItems,
  menuButtonOnHover = false,
  renderMenu,
  menuLabel,
  renderUnreadPreview,
}: WorkEntryRowProps): JSX.Element {
  const isPinnedCopy = pinnedSurface !== undefined;
  const dragBinding = isPinnedCopy ? undefined : drag;
  const multiSelect = isPinnedCopy || removing ? undefined : multiSelectProp;
  const multiSelected = multiSelectProp?.selected === true && !isPinnedCopy;
  const testIdFor = useCallback(
    (suffix: string): string =>
      workEntryRowTestId(testId, suffix, pinnedSurface),
    [testId, pinnedSurface],
  );
  const isDone = status === 'done';
  const attentionDot = workEntryAttentionDot({
    done: isDone,
    hasPendingQuestion,
    hasUnread,
  });
  // A chat waiting on the person is blocked, not working: the orange dot
  // replaces the spinner so a parked agent never reads as progress.
  // A held task waits for a slot: its hourglass takes the spinner's place.
  // A live turn wins, since a held read can be a moment behind it.
  const showWorking = !isDone && working && !hasPendingQuestion;
  const showHeld = !isDone && held && !hasPendingQuestion && !working;
  const shownBackgroundTasks =
    isDone || working || showHeld ? 0 : backgroundTasks;
  const statusLeads =
    leadingGlyph === undefined && statusPlacement === 'leading';
  // The leading placement shows live state on finished entries too, as
  // focused worktree rows do: question > running turn > unread > background
  // > idle. Background ranks below unread: a long-running server would
  // otherwise hide it for good.
  const leadingStatus: WorkEntryRowLeadingStatus | null = !statusLeads
    ? null
    : hasPendingQuestion
      ? 'needs-input'
      : working
        ? 'working'
        : held
          ? 'held'
          : hasUnread
            ? 'unread'
            : backgroundTasks > 0
              ? 'background'
              : 'idle';
  const hasTrailingStatus =
    !statusLeads &&
    (showWorking ||
      showHeld ||
      shownBackgroundTasks > 0 ||
      attentionDot !== null);

  const hasMenu = renderMenu !== undefined || renderMenuItems !== undefined;
  const archiveYieldsToBadge =
    autoDelete !== undefined && archiveAction === undefined;
  const compactActions =
    hoverActions === 'compact' &&
    (onTogglePin !== undefined ||
      leadingAction !== undefined ||
      onArchive !== undefined ||
      onOpenSettings !== undefined);
  // Compact rows hold both Pin and Archive slots (an absent one stays empty)
  // so Pin never moves, and Settings adds a slot left of Pin; ••• is
  // touch-only there. The Archive slot leaves with an Archive that yields to
  // the badge, unless ••• moves into it, so the title reserves only the
  // slots the hover draws.
  const archiveSlotDrawn =
    !archiveYieldsToBadge || (menuButtonOnHover && hasMenu);
  const actionCount = compactActions
    ? (onOpenSettings !== undefined ? 1 : 0) + 1 + (archiveSlotDrawn ? 1 : 0)
    : (onDelete ? 1 : 0) + (hasMenu ? 1 : 0);
  const coarseActionCount = compactActions ? (hasMenu ? 1 : 0) : actionCount;
  // A status that opens no preview is not actionable, so on a fine pointer
  // it yields the row's end to the revealed actions (CAN-10096). A spinner
  // or hourglass with no dot beside it opens nothing either (CAN-10389).
  const trailingStatusYields =
    hasTrailingStatus &&
    actionCount > 0 &&
    (renderUnreadPreview === undefined || attentionDot === null);

  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Early access (pointer-placed menus): the row stays lit while its menu is
  // open, so it is clear which row the menu acts on.
  const marksRowWhileMenuOpen = useContextMenuPlacement() === 'cursor';
  /**
   * Right-click or keyboard origin; null anchors the menu to the ••• button
   * instead.
   */
  const [menuAnchorPoint, setMenuAnchorPoint] =
    useState<WorkEntryRowPoint | null>(null);
  const [menuOpenedFromKeyboard, setMenuOpenedFromKeyboard] = useState(false);
  /** The document body the right-click anchor portals into. */
  const [menuRemoteControlBody, setMenuPortalBody] =
    useState<HTMLElement | null>(null);
  // Opened from the row, the menu cannot rely on the ••• button: on a compact
  // row with a fine pointer it is display:none, so it has an all-zero rect and
  // cannot take focus.
  const menuReturnFocusRef = useRef<HTMLElement | null>(null);
  const openMenuFromRow = (
    row: HTMLElement,
    anchorPoint: WorkEntryRowPoint,
    fromKeyboard = false,
  ): void => {
    menuReturnFocusRef.current = row;
    setMenuPortalBody(row.ownerDocument.body);
    setMenuAnchorPoint(anchorPoint);
    setMenuOpenedFromKeyboard(fromKeyboard);
    setMenuOpen(true);
  };
  const closeMenu = useCallback((): void => {
    setMenuOpen(false);
    setMenuAnchorPoint(null);
    setMenuOpenedFromKeyboard(false);
  }, []);

  const [unreadAnchorRect, setUnreadAnchorRect] = useState<DOMRect | null>(
    null,
  );
  const showUnreadPreview = useCallback((element: HTMLElement): void => {
    const anchor =
      element.closest<HTMLElement>('[data-entry-status]') ?? element;
    setUnreadAnchorRect(anchor.getBoundingClientRect());
  }, []);
  const hideUnreadPreview = useCallback((): void => {
    setUnreadAnchorRect(null);
  }, []);
  const toggleMenuFromButton = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      menuReturnFocusRef.current = event.currentTarget;
      setMenuPortalBody(event.currentTarget.ownerDocument.body);
      setMenuAnchorPoint(null);
      setMenuOpenedFromKeyboard(false);
      setMenuOpen((open) => !open);
    },
    [],
  );

  const dragPointerDown = dragBinding?.onPointerDown;
  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>): void => {
      if (!dragPointerDown || multiSelect?.selectMode) return;
      if (!isOwnTarget(event.target, event.currentTarget)) return;
      if (isInteractiveTarget(event.target, event.currentTarget)) return;
      dragPointerDown(event);
    },
    [dragPointerDown, multiSelect?.selectMode],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!isOwnTarget(event.target, event.currentTarget)) return;
    // Enter on the ••• or Delete button activates that button, not the row.
    if (isInteractiveTarget(event.target, event.currentTarget)) return;
    if (
      hasMenu &&
      (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
    ) {
      event.preventDefault();
      const bounds = event.currentTarget.getBoundingClientRect();
      openMenuFromRow(
        event.currentTarget,
        { x: bounds.left, y: bounds.bottom },
        true,
      );
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (multiSelect?.selectMode && multiSelect.selectable) {
        multiSelect.onToggle();
        return;
      }
      // Opening from the keyboard moves the anchor like a plain click, so a
      // later Cmd-click never seeds a row that is no longer open.
      if (multiSelect !== undefined && !multiSelect.active) {
        if (multiSelect.selectable) multiSelect.onAnchor();
        else multiSelect.onClear();
      }
      onOpen?.();
      return;
    }
    // While the row's menu is open, Esc closes the menu, not the selection.
    if (multiSelect === undefined || menuOpen) return;
    const intent = resolveSelectionKey(event, multiSelect);
    if (intent === null) return;
    event.preventDefault();
    if (intent === 'toggle') multiSelect.onToggle();
    else if (intent === 'extend-up' || intent === 'extend-down') {
      const target = multiSelect.onExtend(intent === 'extend-up' ? -1 : 1);
      if (target !== undefined) {
        focusSelectionRow(
          event.currentTarget,
          WORK_ENTRY_SELECTION_ROW_ATTR,
          target,
        );
      }
    } else if (intent === 'select-all') multiSelect.onSelectAll();
    else multiSelect.onClear();
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (!isOwnTarget(event.target, event.currentTarget)) return;
    if (multiSelect === undefined) {
      onOpen?.();
      return;
    }
    // A modified click on the row's own controls keeps their behavior.
    if (isInteractiveTarget(event.target, event.currentTarget)) {
      onOpen?.();
      return;
    }
    const intent =
      multiSelect.selectMode && multiSelect.selectable
        ? event.shiftKey
          ? 'range'
          : 'toggle'
        : resolveSelectionClick(event, multiSelect);
    if (intent === 'toggle' || intent === 'range') {
      event.preventDefault();
      if (intent === 'toggle') multiSelect.onToggle();
      else multiSelect.onSelectRange();
      return;
    }
    if (multiSelect.selectable) multiSelect.onAnchor();
    else multiSelect.onClear();
    onOpen?.();
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
    if (!hasMenu) return;
    if (!isOwnTarget(event.target, event.currentTarget)) return;
    // Right-click opens the same menu the ••• button opens, anchored at the
    // pointer position.
    event.preventDefault();
    openMenuFromRow(event.currentTarget, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  const pinnedSuffix = isPinnedCopy ? `-${pinnedSurface}` : '';
  // Persistent metadata badges, in title-line order. The last one before the
  // status (or the actions) carries the coarse-pointer action reserve.
  // Compact rows draw the pin beside the age instead of as a badge.
  const pinnedBadge = pinnedToTop && !compactActions;
  const hasMetadataBadge = sharedWithTeammates || pinnedBadge;
  const titleReserve = compactActions
    ? compactTitleReserveClassName(
        actionCount,
        coarseActionCount,
        hasTrailingStatus,
        hasMetadataBadge,
        trailingStatusYields,
      )
    : titleReserveClassName(
        actionCount,
        hasTrailingStatus,
        hasMetadataBadge,
        trailingStatusYields,
      );
  const coarseReserveClassName = hasTrailingStatus
    ? ''
    : coarseActionCount === 2
      ? 'pointer-coarse:pr-11.5'
      : coarseActionCount === 1
        ? 'pointer-coarse:pr-5.5'
        : '';
  const menuContext: WorkEntryRowMenuContext = {
    close: closeMenu,
    testIdFor,
    onSelectItem: multiSelect?.selectable
      ? multiSelect.onSelectItem
      : undefined,
  };
  const intentHandlers = onIntent
    ? {
        onPointerEnter: (): void => onIntent('start', 'pointer'),
        onPointerLeave: (): void => onIntent('end', 'pointer'),
        onFocus: (event: FocusEvent<HTMLDivElement>): void => {
          if (event.target === event.currentTarget) onIntent('start', 'focus');
        },
        onBlur: (event: FocusEvent<HTMLDivElement>): void => {
          if (event.target === event.currentTarget) onIntent('end', 'focus');
        },
      }
    : undefined;

  return (
    <CompositeListRow
      ref={dragBinding?.ref}
      style={dragBinding?.style}
      {...dragBinding?.attributes}
      aria-pressed={multiSelect?.selectMode ? multiSelected : undefined}
      data-testid={testIdFor('')}
      data-standalone-chat-id={isPinnedCopy ? undefined : entryId}
      data-sidebar-selected-item={
        selected && !isPinnedCopy && stickySelection ? '' : undefined
      }
      aria-current={selected && !isPinnedCopy ? 'page' : undefined}
      data-sidebar-selected-pin-disabled={disableSelectedPin ? '' : undefined}
      data-sidebar-selected-pin-seat={selectedPinSeat}
      data-entry-status={isDone ? 'done' : 'active'}
      {...intentHandlers}
      {...(multiSelect !== undefined
        ? { [WORK_ENTRY_SELECTION_ROW_ATTR]: multiSelect.rowKey }
        : {})}
      data-multiselected={multiSelected || undefined}
      onClick={handleClick}
      onDoubleClick={(event): void => {
        if (
          isOwnTarget(event.target, event.currentTarget) &&
          !isInteractiveTarget(event.target, event.currentTarget) &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          multiSelect?.selectable
        )
          multiSelect.onSelectItem?.();
      }}
      onMouseDown={
        multiSelect === undefined
          ? undefined
          : (event): void => {
              // The browser selects text on a Shift-click's mousedown,
              // before the click that extends the selection.
              if (
                shiftMouseDownSuppressesTextSelection(
                  event,
                  multiSelect.selectable,
                )
              ) {
                event.preventDefault();
              }
            }
      }
      onMouseLeave={hideUnreadPreview}
      onContextMenu={hasMenu ? handleContextMenu : undefined}
      onPointerDown={dragBinding ? handlePointerDown : undefined}
      onKeyDown={handleKeyDown}
      presentation="work-entry"
      appearance={{
        touchTarget: !!touchTarget,
        draggable: !!dragBinding,
        dragging: dragBinding?.isDragging === true,
        selected: multiSelected || (selected && !multiSelect?.active),
        menuMarked: menuOpen && marksRowWhileMenuOpen,
        removing: !!removing,
      }}
    >
      {multiSelected && <span className="sr-only">Selected</span>}
      {multiSelect?.selectMode ? (
        <span className="flex size-5 shrink-0 items-center justify-center">
          <ChoiceMark
            kind="checkbox"
            checked={multiSelected}
            disabled={!multiSelect.selectable}
          />
        </span>
      ) : (
        <WorkEntryRowLeadingSlot
          done={isDone && !statusLeads}
          status={leadingStatus}
          backgroundTasks={backgroundTasks}
          leadingGlyph={leadingGlyph}
          testIdFor={testIdFor}
          onDotActivate={showUnreadPreview}
          onDotBlur={hideUnreadPreview}
        />
      )}
      {/* Done titles keep full text color: the state lives in the leading
          checkmark, matching code-worktree rows. */}
      {creatorSlot == null ? (
        <Tooltip
          label={title}
          clamp
          replayBlock
          disabled={!title || !titleTooltip}
          className="min-w-0 max-w-full flex-1"
          allowShrink
        >
          <span
            className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate-fade text-s font-normal leading-snug ${titleReserve}`}
          >
            {title}
          </span>
        </Tooltip>
      ) : (
        // The mark sits inside the title's action reserve, so the hover
        // actions never cover it.
        <span
          className={`flex min-w-0 flex-1 items-center gap-1 ${titleReserve}`}
        >
          <Tooltip
            label={title}
            clamp
            replayBlock
            disabled={!title || !titleTooltip}
            className="min-w-0 max-w-full flex-1"
            allowShrink
          >
            <span
              className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate-fade text-s font-normal leading-snug`}
            >
              {title}
            </span>
          </Tooltip>
          <span
            className="inline-flex shrink-0"
            data-testid={testIdFor('-creator')}
          >
            {creatorSlot}
          </span>
        </span>
      )}
      {/* Persistent metadata, outside the leading slot's priority contest:
          neither pinning nor shared-ness may hide the live status glyph. */}
      {pinnedBadge && (
        <span
          className={
            sharedWithTeammates
              ? 'contents'
              : `inline-flex ${coarseReserveClassName}`
          }
        >
          <SidebarPinnedBadge
            testId={`worktree-row-pinned-badge${pinnedSuffix}`}
            footprint="status"
          />
        </span>
      )}
      {sharedWithTeammates && (
        <span className={`inline-flex ${coarseReserveClassName}`}>
          <SharedWithTeammatesBadge
            fadeOnRowHover
            testIdSuffix={pinnedSuffix}
          />
        </span>
      )}
      {/* Beside the age or status, 7px off its 24px cell, so its center lands
          on the hover Pin button's icon while Archive's takes that spot. A row
          with neither (a Bot row) centers the pin in a 24px cell at the row's
          end, under the section headers' "+" buttons. */}
      {compactActions && pinnedToTop && (
        <span
          className={`ml-auto mr-0.25 ${
            !hasTrailingStatus && lastActivityAt === undefined
              ? 'w-6 justify-center '
              : ''
          }inline-flex shrink-0 fg-secondary group-hover/sidebar-item:hidden group-focus-within/sidebar-item:hidden pointer-coarse:hidden`}
          role="img"
          aria-label="Pinned"
          data-testid={testIdFor('-pinned')}
        >
          <PinFilledIcon size={16} />
        </span>
      )}
      {!hasTrailingStatus && lastActivityAt !== undefined && (
        <SidebarRowAge
          lastActivityAt={lastActivityAt}
          hidesForActions={actionCount > 0}
          testId={testIdFor('-age')}
        />
      )}
      {hasTrailingStatus && (
        <WorkEntryRowTrailingStatus
          working={showWorking}
          held={showHeld}
          backgroundTasks={shownBackgroundTasks}
          attentionDot={attentionDot}
          actionCount={actionCount}
          yieldsToActions={trailingStatusYields}
          testIdFor={testIdFor}
          {...(renderUnreadPreview === undefined
            ? {}
            : {
                onDotActivate: showUnreadPreview,
                onDotBlur: hideUnreadPreview,
              })}
        />
      )}
      {/* The auto-delete badge sits at the row's end, where the last action
          usually does; this shifts the row's content, reserves included, one
          badge-width in (the 6px gap makes up the rest of its 28px, or 44px
          on touch). */}
      {autoDelete && (
        <span
          aria-hidden="true"
          className="w-5.5 shrink-0 pointer-coarse:w-9.5"
        />
      )}
      {compactActions && (
        <WorkEntryRowCompactActions
          besideBadge={autoDelete !== undefined}
          pinned={pinnedToTop}
          onTogglePin={onTogglePin}
          // An armed auto-archive or auto-delete badge already holds the
          // row's end with the removal, so the hover drops its own Archive
          // (and that slot) instead of repeating it; the menu keeps it. A
          // custom second action, such as Hide from sidebar, stays.
          onArchive={archiveYieldsToBadge ? undefined : onArchive}
          archiveSlot={!archiveYieldsToBadge}
          onOpenSettings={onOpenSettings}
          openSettingsLabel={openSettingsLabel}
          archiveDisabledReason={archiveDisabledReason}
          archiveAction={archiveAction}
          leadingAction={leadingAction}
          menuButtonOnHover={menuButtonOnHover}
          menuButtonRef={hasMenu ? menuButtonRef : undefined}
          menuOpen={menuOpen}
          onToggleMenu={toggleMenuFromButton}
          testIdFor={testIdFor}
        />
      )}
      {!compactActions && actionCount > 0 && (
        <WorkEntryRowActions
          besideBadge={autoDelete !== undefined}
          onDelete={onDelete}
          deleteDisabledReason={deleteDisabledReason}
          menuButtonRef={hasMenu ? menuButtonRef : undefined}
          menuOpen={menuOpen}
          onToggleMenu={toggleMenuFromButton}
          testIdFor={testIdFor}
        />
      )}
      {/* Persistent removal intent at the row's end, at the actions' inset;
          the actions sit left of it. It never moves between rest and hover,
          so a click or tap aimed at it never lands on another action. */}
      {autoDelete && (
        <span className="absolute inset-y-0 right-0.5 flex items-center">
          <SidebarAutoDeleteBadge
            autoDelete={autoDelete}
            onActivate={onAutoDeleteActivate}
            readOnly={autoDeleteReadOnly}
          />
        </span>
      )}
      {renderMenu
        ? renderMenu({
            ...menuContext,
            open: menuOpen,
            anchorRef: menuButtonRef,
            anchorPoint: menuAnchorPoint,
            returnFocusRef: menuReturnFocusRef,
            popoverTestId: testIdFor('-menu-popover'),
            openedFromKeyboard: menuOpenedFromKeyboard,
          })
        : renderMenuItems !== undefined &&
          menuOpen &&
          menuRemoteControlBody !== null && (
            <WorkEntryRowMenu
              anchorPoint={menuAnchorPoint}
              menuButtonRef={menuButtonRef}
              returnFocusRef={menuReturnFocusRef}
              portalBody={menuRemoteControlBody}
              onClose={closeMenu}
              label={menuLabel}
              testId={testIdFor('-menu-popover')}
            >
              {renderMenuItems(menuContext)}
            </WorkEntryRowMenu>
          )}
      {unreadAnchorRect !== null &&
        hasUnread &&
        renderUnreadPreview?.(unreadAnchorRect)}
    </CompositeListRow>
  );
}

/**
 * The title's share of the action reserve, 28px per revealed rail button.
 * The title carries it only while no status renders; otherwise the status
 * slot's padding does, so the status slides left beside the revealed buttons.
 * On a coarse pointer a metadata badge (pin or shared) keeps its footprint
 * and carries the coarse reserve instead, so the title drops its own (two
 * would stack). A status that yields to the actions leaves the flow on a
 * fine pointer's hover, so the title carries the hover reserve there; the
 * slot keeps the coarse one.
 */
function titleReserveClassName(
  actionCount: number,
  hasTrailingStatus: boolean,
  hasMetadataBadge: boolean,
  statusYields: boolean,
): string {
  if (statusYields) {
    return actionCount === 1
      ? 'pointer-fine:group-hover/sidebar-item:pr-7 pointer-fine:group-focus-within/sidebar-item:pr-7'
      : 'pointer-fine:group-hover/sidebar-item:pr-14 pointer-fine:group-focus-within/sidebar-item:pr-14';
  }
  if (hasTrailingStatus || actionCount === 0) return '';
  if (actionCount === 1) {
    return hasMetadataBadge
      ? 'group-hover/sidebar-item:pr-7 group-focus-within/sidebar-item:pr-7'
      : 'group-hover/sidebar-item:pr-7 group-focus-within/sidebar-item:pr-7 pointer-coarse:pr-6';
  }
  return hasMetadataBadge
    ? 'group-hover/sidebar-item:pr-14 group-focus-within/sidebar-item:pr-14'
    : 'group-hover/sidebar-item:pr-14 group-focus-within/sidebar-item:pr-14 pointer-coarse:pr-12';
}

/**
 * The compact title reserve: the two 28px hover buttons, side by side, and
 * their 2px inset (58px) on hover, three with the Settings cog (86px), or
 * Pin alone (30px) where Archive yields to the auto-delete badge, and the
 * touch-only ••• on a coarse pointer. As on regular rows, the title
 * carries it only while no status renders; otherwise the status slot's
 * padding does, and a second reserve here would clip the title (CAN-8922).
 * A status that yields to the actions leaves the flow on a fine pointer's
 * hover, so the title carries the hover reserve there.
 */
function compactTitleReserveClassName(
  actionCount: number,
  coarseActionCount: number,
  hasTrailingStatus: boolean,
  hasMetadataBadge: boolean,
  statusYields: boolean,
): string {
  if (statusYields) {
    return actionCount === 3
      ? 'pointer-fine:group-hover/sidebar-item:pr-21.5 pointer-fine:group-focus-within/sidebar-item:pr-21.5'
      : actionCount === 1
        ? 'pointer-fine:group-hover/sidebar-item:pr-7.5 pointer-fine:group-focus-within/sidebar-item:pr-7.5'
        : 'pointer-fine:group-hover/sidebar-item:pr-14.5 pointer-fine:group-focus-within/sidebar-item:pr-14.5';
  }
  if (hasTrailingStatus) return '';
  const hover =
    actionCount === 3
      ? 'group-hover/sidebar-item:pr-21.5 group-focus-within/sidebar-item:pr-21.5'
      : actionCount === 1
        ? 'group-hover/sidebar-item:pr-7.5 group-focus-within/sidebar-item:pr-7.5'
        : 'group-hover/sidebar-item:pr-14.5 group-focus-within/sidebar-item:pr-14.5';
  return coarseActionCount > 0 && !hasMetadataBadge
    ? `${hover} pointer-coarse:pr-6`
    : hover;
}

type WorkEntryRowLeadingStatus =
  | 'needs-input'
  | 'held'
  | 'working'
  | 'unread'
  | 'background'
  | 'idle';

interface WorkEntryRowLeadingSlotProps {
  done: boolean;
  leadingGlyph?: ReactNode;
  /** The leading status indicator, or null for the trailing placement. */
  status: WorkEntryRowLeadingStatus | null;
  backgroundTasks: number;
  testIdFor: (suffix: string) => string;
  /** Opens the unread preview from a hovered or focused dot. */
  onDotActivate: (element: HTMLElement) => void;
  onDotBlur: () => void;
}

const LEADING_STATUS_LABELS: Record<WorkEntryRowLeadingStatus, string | null> =
  {
    'needs-input': 'Waiting for you',
    held: HELD_TASK_GLYPH_LABEL,
    working: 'Working',
    unread: 'Unread messages',
    background: null,
    idle: null,
  };

/**
 * The same w-5 leading column code-worktree rows reserve. It holds the done
 * checkmark (the shared Done status glyph); done titles keep full ink.
 */
function WorkEntryRowLeadingSlot({
  done,
  status,
  backgroundTasks,
  leadingGlyph,
  testIdFor,
  onDotActivate,
  onDotBlur,
}: WorkEntryRowLeadingSlotProps): JSX.Element {
  const label =
    status === 'background'
      ? backgroundTasksLabel(backgroundTasks)
      : status === null
        ? null
        : LEADING_STATUS_LABELS[status];
  const opensPreview = status === 'needs-input' || status === 'unread';
  const indicator =
    status === null ? null : (
      <span
        className="focus-ring pointer-events-auto relative inline-flex h-5 w-5 items-center justify-center rounded-sm outline-none"
        role={label === null ? undefined : 'img'}
        aria-label={label ?? undefined}
        tabIndex={opensPreview ? 0 : undefined}
        onMouseEnter={
          opensPreview
            ? (event: MouseEvent<HTMLSpanElement>): void =>
                onDotActivate(event.currentTarget)
            : undefined
        }
        onFocus={
          opensPreview
            ? (event: FocusEvent<HTMLSpanElement>): void =>
                onDotActivate(event.currentTarget)
            : undefined
        }
        onBlur={opensPreview ? onDotBlur : undefined}
        data-testid={testIdFor('-status')}
        data-row-status={status}
      >
        {status === 'working' ||
        status === 'background' ||
        status === 'held' ? (
          // The span around it names the state. The working ring keeps the
          // status slot's 12px.
          <AgentStateGlyph
            state={status}
            backgroundTasks={backgroundTasks}
            sizePx={12}
            tooltip={false}
          />
        ) : (
          <Dot
            tone={
              status === 'needs-input'
                ? 'attention'
                : status === 'unread'
                  ? 'unread'
                  : 'filter'
            }
          />
        )}
      </span>
    );
  return (
    <span
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center"
      aria-hidden={done || label !== null ? undefined : 'true'}
      data-testid={testIdFor('-leading-slot')}
    >
      {leadingGlyph !== undefined ? (
        <span
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center"
          data-testid={testIdFor('-leading-glyph')}
        >
          {leadingGlyph}
        </span>
      ) : (
        <>
          {/* Background work has no preview, so a tooltip names its count. */}
          {status === 'background' && label !== null ? (
            <Tooltip label={label}>{indicator}</Tooltip>
          ) : (
            indicator
          )}
          {done && (
            <Tooltip label="Done">
              <span
                className="inline-flex h-4 w-4 items-center justify-center"
                role="img"
                aria-label="Done"
                data-testid={testIdFor('-done')}
              >
                <StatusGlyph state="done" />
              </span>
            </Tooltip>
          )}
        </>
      )}
    </span>
  );
}

/**
 * Done outranks every other state, as it does on code-worktree rows: a
 * finished entry shows only its leading checkmark. Otherwise the Working
 * spinner coexists with ONE attention dot, question (orange) over unread
 * (blue).
 */
export function workEntryAttentionDot(state: {
  done: boolean;
  hasPendingQuestion?: boolean;
  hasUnread?: boolean;
}): 'question' | 'unread' | null {
  if (state.done) return null;
  if (state.hasPendingQuestion) return 'question';
  return state.hasUnread ? 'unread' : null;
}

export interface WorkEntryRowTrailingStatusProps {
  working: boolean;
  /** A held Bot task: the hourglass in the spinner's place (CAN-10389). */
  held?: boolean;
  /** Live background tasks: the neutral spinner when nothing is working. */
  backgroundTasks?: number;
  attentionDot: 'question' | 'unread' | null;
  /** Hover-revealed action buttons the cluster yields to or parks beside (0–3). */
  actionCount: number;
  /** On a fine pointer, step aside (sr-only) while the row shows its actions. */
  yieldsToActions?: boolean;
  testIdFor: (suffix: string) => string;
  /** Opens the unread preview from a hovered or focused dot. */
  onDotActivate?: (element: HTMLElement) => void;
  onDotBlur?: () => void;
}

/**
 * The status slot: the Working spinner beside at most one attention dot, in
 * action-button-sized w-6 slots whose last center sits under the right-most
 * 24px button (-mr-0.5). While a fine-pointer row is hovered or holds focus,
 * the cluster yields to the revealed buttons so only actions show (CAN-10096);
 * sr-only keeps its labels in the accessibility tree. A dot that opens a
 * preview is itself actionable, so that cluster parks beside the buttons
 * instead. Touch always shows the buttons, so the cluster parks there too.
 */
export function WorkEntryRowTrailingStatus({
  working,
  held = false,
  backgroundTasks = 0,
  attentionDot,
  actionCount,
  yieldsToActions = false,
  testIdFor,
  onDotActivate,
  onDotBlur,
}: WorkEntryRowTrailingStatusProps): JSX.Element {
  // A dot opens a preview only for a host that renders one.
  const dotProps = {
    className:
      'focus-ring pointer-events-auto relative inline-flex h-5 w-6 shrink-0 items-center justify-center rounded-sm outline-none',
    role: 'img',
    ...(onDotActivate
      ? {
          tabIndex: 0,
          onMouseEnter: (event: MouseEvent<HTMLSpanElement>): void =>
            onDotActivate(event.currentTarget),
          onFocus: (event: FocusEvent<HTMLSpanElement>): void =>
            onDotActivate(event.currentTarget),
          onBlur: onDotBlur,
        }
      : {}),
  };
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center justify-end -mr-0.5 ${
        actionCount === 0
          ? ''
          : yieldsToActions
            ? `pointer-fine:group-hover/sidebar-item:sr-only pointer-fine:group-focus-within/sidebar-item:sr-only ${
                actionCount === 1
                  ? 'pointer-coarse:pr-6'
                  : 'pointer-coarse:pr-12'
              }`
            : actionCount === 3
              ? 'pointer-fine:group-hover:pr-21 pointer-fine:group-focus-within:pr-21 pointer-coarse:pr-12'
              : actionCount === 2
                ? 'pointer-fine:group-hover:pr-14 pointer-fine:group-focus-within:pr-14 pointer-coarse:pr-12'
                : 'pointer-fine:group-hover:pr-7 pointer-fine:group-focus-within:pr-7 pointer-coarse:pr-6'
      }`}
      data-testid={testIdFor('-status-slot')}
    >
      {/* The dots need no tooltip; they open the unread preview. While the
          row shows its actions, the glyph steps aside (sr-only) even where a
          dot parks beside the buttons, so only actions and dots show
          (CAN-10389). */}
      {(held || working || backgroundTasks > 0) && (
        <span
          className={
            yieldsToActions || actionCount === 0
              ? 'inline-flex'
              : 'inline-flex pointer-fine:group-hover/sidebar-item:sr-only pointer-fine:group-focus-within/sidebar-item:sr-only'
          }
        >
          {held ? (
            <AgentStateGlyph
              state="held"
              slot="row"
              testId={testIdFor('-held')}
            />
          ) : working ? (
            <AgentStateGlyph
              state="working"
              slot="row"
              testId={testIdFor('-thinking')}
            />
          ) : (
            <AgentStateGlyph
              state="background"
              backgroundTasks={backgroundTasks}
              slot="row"
              testId={testIdFor('-background')}
            />
          )}
        </span>
      )}
      {attentionDot === 'question' && (
        <span
          {...dotProps}
          aria-label="Waiting for you"
          data-testid={testIdFor('-question')}
        >
          <Dot tone="attention" />
        </span>
      )}
      {attentionDot === 'unread' && (
        <span
          {...dotProps}
          aria-label="Unread messages"
          data-testid={testIdFor('-unread')}
        >
          <Dot tone="unread" />
        </span>
      )}
    </span>
  );
}

interface WorkEntryRowActionsProps {
  /** The auto-delete badge holds the row's end; sit left of it. */
  besideBadge?: boolean;
  onDelete?: (event: MouseEvent<HTMLButtonElement>) => void;
  deleteDisabledReason?: string;
  /** The ••• button's ref; omitted when the row has no menu. */
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onToggleMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  testIdFor: (suffix: string) => string;
}

/** The hover-revealed Delete and ••• rail buttons at the row's end. */
function WorkEntryRowActions({
  besideBadge = false,
  onDelete,
  deleteDisabledReason,
  menuButtonRef,
  menuOpen,
  onToggleMenu,
  testIdFor,
}: WorkEntryRowActionsProps): JSX.Element {
  return (
    <span
      className={`pointer-events-none absolute inset-y-0 flex items-center ${
        besideBadge ? 'right-7.5 pointer-coarse:right-11.5' : 'right-0.5'
      }`}
    >
      {onDelete && (
        <RailIconButton
          icon={TrashIcon}
          revealOnItemHover
          coarsePointerTarget
          onClick={(event): void => {
            event.stopPropagation();
            onDelete(event);
          }}
          disabled={deleteDisabledReason !== undefined}
          aria-label="Delete"
          tooltipLabel={deleteDisabledReason ?? 'Delete'}
          data-testid={testIdFor('-delete-button')}
        />
      )}
      {menuButtonRef && (
        <RailIconButton
          ref={menuButtonRef}
          icon={MoreHorizontalIcon}
          revealOnItemHover
          coarsePointerTarget
          onClick={onToggleMenu}
          aria-label="More actions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-testid={testIdFor('-menu')}
        />
      )}
    </span>
  );
}

/** The label, icon and automation suffix of a compact hover action. */
export interface WorkEntryRowCompactAction {
  readonly label: string;
  readonly icon: AppIcon;
  /** Appended to the row's automation id, as `-archive-button` is. */
  readonly testIdSuffix: string;
}

/** A compact hover action and what choosing it does. */
export interface WorkEntryRowLeadingAction extends WorkEntryRowCompactAction {
  readonly onSelect: () => void;
  /** Why it can't run now; the button stays, disabled, with this tooltip. */
  readonly disabledReason?: string;
}

const ARCHIVE_ACTION: WorkEntryRowCompactAction = {
  label: 'Archive',
  icon: ArchiveBoxIcon,
  testIdSuffix: '-archive-button',
};

interface WorkEntryRowCompactActionsProps {
  /** The auto-delete badge holds the row's end; sit left of it. */
  besideBadge?: boolean;
  pinned: boolean;
  onTogglePin?: (pinned: boolean) => void;
  onArchive?: () => void;
  onOpenSettings?: () => void;
  openSettingsLabel?: string;
  archiveDisabledReason?: string;
  archiveAction?: WorkEntryRowCompactAction;
  /** Off, a row with no Archive holds no empty slot for it. */
  archiveSlot?: boolean;
  /** Takes the Pin slot when there is no Pin. */
  leadingAction?: WorkEntryRowLeadingAction;
  /** Show ••• in the empty Archive slot on a mouse too. */
  menuButtonOnHover?: boolean;
  /** The ••• button's ref; omitted when the row has no menu. */
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onToggleMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  testIdFor: (suffix: string) => string;
}

/**
 * The compact hover Pin and Archive buttons. They sit 2px from the row's
 * edges (`right-0.5`), as every sidebar row's controls do, so Archive's icon
 * lands on the resting status and age, and Pin's on the resting pin icon. A
 * missing action keeps its slot empty so the other never moves. Settings,
 * when set, sits left of Pin, so Pin and Archive stay put. ••• stays for
 * touch, which has no right-click.
 */
function WorkEntryRowCompactActions({
  besideBadge = false,
  pinned,
  onTogglePin,
  onArchive,
  onOpenSettings,
  openSettingsLabel = 'Settings',
  archiveDisabledReason,
  archiveAction = ARCHIVE_ACTION,
  archiveSlot = true,
  leadingAction,
  menuButtonOnHover = false,
  menuButtonRef,
  menuOpen,
  onToggleMenu,
  testIdFor,
}: WorkEntryRowCompactActionsProps): JSX.Element {
  const slot = (
    <span aria-hidden="true" className="w-7 shrink-0 pointer-coarse:hidden" />
  );
  // A pinned row whose host offers no Pin here keeps its pin mark on hover,
  // read-only, in the Pin slot, so the pin never disappears while the
  // other actions show (CAN-10099). The resting pin hides on hover, as it
  // does under a Pin button.
  const pinSlot = pinned ? (
    <span
      className="invisible inline-flex w-7 shrink-0 items-center justify-center fg-secondary group-hover/sidebar-item:visible group-focus-within/sidebar-item:visible pointer-coarse:hidden"
      role="img"
      aria-label="Pinned"
      data-testid={testIdFor('-pinned-slot')}
    >
      <PinFilledIcon size={16} />
    </span>
  ) : (
    slot
  );
  const menuInArchiveSlot =
    menuButtonOnHover && onArchive === undefined && menuButtonRef !== undefined;
  return (
    <span
      className={`pointer-events-none absolute inset-y-0 flex items-center ${
        besideBadge ? 'right-7.5 pointer-coarse:right-11.5' : 'right-0.5'
      }`}
    >
      {onOpenSettings && (
        <RailIconButton
          icon={SettingsIcon}
          revealOnItemHover
          visibility="fine-pointer"
          onClick={(event): void => {
            event.stopPropagation();
            onOpenSettings();
          }}
          aria-label={openSettingsLabel}
          tooltipLabel={openSettingsLabel}
          data-testid={testIdFor('-settings-button')}
        />
      )}
      {onTogglePin ? (
        <RailIconButton
          icon={pinned ? PinFilledIcon : PinIcon}
          revealOnItemHover
          visibility="fine-pointer"
          onClick={(event): void => {
            event.stopPropagation();
            onTogglePin(!pinned);
          }}
          // The filled pin and the Unpin label carry the state; a pressed
          // fill would make Pin read heavier than Archive beside it.
          aria-label={pinned ? 'Unpin' : 'Pin'}
          tooltipLabel={pinned ? 'Unpin' : 'Pin'}
          data-testid={testIdFor('-pin-button')}
        />
      ) : leadingAction ? (
        <RailIconButton
          icon={leadingAction.icon}
          revealOnItemHover
          visibility="fine-pointer"
          onClick={(event): void => {
            event.stopPropagation();
            leadingAction.onSelect();
          }}
          disabled={leadingAction.disabledReason !== undefined}
          aria-label={leadingAction.label}
          tooltipLabel={leadingAction.disabledReason ?? leadingAction.label}
          data-testid={testIdFor(leadingAction.testIdSuffix)}
        />
      ) : (
        pinSlot
      )}
      {onArchive ? (
        <RailIconButton
          icon={archiveAction.icon}
          revealOnItemHover
          visibility="fine-pointer"
          onClick={(event): void => {
            event.stopPropagation();
            onArchive();
          }}
          disabled={archiveDisabledReason !== undefined}
          aria-label={archiveAction.label}
          tooltipLabel={archiveDisabledReason ?? archiveAction.label}
          data-testid={testIdFor(archiveAction.testIdSuffix)}
        />
      ) : menuInArchiveSlot || !archiveSlot ? null : (
        slot
      )}
      {/* RailIconButton sits in a tooltip wrapper, so the wrapper is what
          leaves fine pointers, and no empty item stays in the cluster. With
          menuButtonOnHover and no Archive, ••• takes the Archive slot for
          every pointer instead, so one button carries the menu's anchor. */}
      {menuButtonRef && (
        <span
          className={menuInArchiveSlot ? 'flex' : 'flex pointer-fine:hidden'}
        >
          <RailIconButton
            ref={menuButtonRef}
            icon={MoreHorizontalIcon}
            revealOnItemHover
            coarsePointerTarget
            onClick={onToggleMenu}
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            {...(menuInArchiveSlot
              ? { tone: 'neutral' as const, tooltipLabel: 'More actions' }
              : {})}
            data-testid={testIdFor('-menu')}
          />
        </span>
      )}
    </span>
  );
}

interface WorkEntryRowMenuProps {
  anchorPoint: WorkEntryRowPoint | null;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  returnFocusRef: RefObject<HTMLElement | null>;
  portalBody: HTMLElement;
  onClose: () => void;
  label?: string;
  testId: string;
  children: ReactNode;
}

/**
 * The shared menu surface, anchored under the ••• button or, opened from the
 * row, at a zero-size point portaled to the body (so a transformed
 * or clipped row cannot displace it). No entry motion: this is a
 * high-frequency context menu.
 */
function WorkEntryRowMenu({
  anchorPoint,
  menuButtonRef,
  returnFocusRef,
  portalBody,
  onClose,
  label,
  testId,
  children,
}: WorkEntryRowMenuProps): JSX.Element {
  const pointAnchorRef = useRef<HTMLSpanElement>(null);
  // Early access: a right-click menu sits 2px off the pointer on both axes,
  // the cursor placement's offset, rather than the button menu's 4px gap.
  const contextMenuPlacement = useContextMenuPlacement();
  const atCursor = anchorPoint !== null && contextMenuPlacement === 'cursor';
  const menu = (
    <Menu
      open
      onOpenChange={(open): void => {
        if (!open) onClose();
      }}
      {...(atCursor
        ? {
            gap: CONTEXT_MENU_POINTER_OFFSET,
            alignOffset: CONTEXT_MENU_POINTER_OFFSET,
          }
        : {})}
      anchorRef={anchorPoint ? pointAnchorRef : menuButtonRef}
      returnFocusRef={returnFocusRef}
      placement="bottom-left"
      motion="none"
      className="sidebar-instant-interactions w-45"
      aria-label={label}
      data-testid={testId}
      onContextMenu={(event): void => event.preventDefault()}
    >
      {/* Early access: quieter rows (small text, tertiary icons). */}
      <MenuRowStyleProvider
        value={
          contextMenuPlacement === 'cursor'
            ? QUIET_MENU_ROW_STYLE
            : DEFAULT_MENU_ROW_STYLE
        }
      >
        {children}
      </MenuRowStyleProvider>
    </Menu>
  );
  if (!anchorPoint) return menu;
  return (
    <>
      <MenuPointAnchor
        ref={pointAnchorRef}
        x={anchorPoint.x}
        y={anchorPoint.y}
        ownerDocument={portalBody.ownerDocument}
      />
      {menu}
    </>
  );
}

/** Shared Work Entry row. Memoized: sidebars render many of them. */
export const WorkEntryRow = memo(WorkEntryRowImpl);

export interface WorkEntryRowMenuItemsProps {
  /** The row's menu context, from `renderMenuItems` or `renderMenu`. */
  menu: WorkEntryRowMenuContext;
  /** Whether the entry is pinned; drives Pin to top / Unpin. */
  pinned?: boolean;
  /** Shows Pin to top / Unpin, called with the next pin state. */
  onTogglePin?: (pinned: boolean) => void;
  /** Shows Rename. */
  onRename?: () => void;
  /** Whether the entry is done; drives Mark done / Mark active. */
  done?: boolean;
  /** Shows Mark done / Mark active, called with the next status. */
  onToggleDone?: (status: WorkEntryRowStatus) => void;
  /**
   * Shows "Collaborate live…", which opens the host's live collaboration
   * dialog for the entry (CAN-10742), as a worktree's menu does.
   */
  onCollaborateLive?: () => void;
  /**
   * This entry's saved notification choice. Shows the Notifications choices
   * when supplied together with `onNotificationChoice`.
   */
  notifications?: SpaceNotificationMenuState;
  /** Saves a notification choice; `null` clears the override. Keeps the menu open. */
  onNotificationChoice?: (choice: SpaceNotificationMenuChoice) => void;
  /** The mode of an agent-armed removal. */
  autoDelete?: WorkEntryAutoDeleteRowState;
  onAutoDeleteDisarm?: () => void;
  /** Shows Archive. */
  onArchive?: () => void;
  /** Hover explanation for Archive. */
  archiveTitle?: string;
  /** Shows Delete. */
  onDelete?: () => void;
  /** Hover explanation for Delete, such as its retention window. */
  deleteTitle?: string;
  /**
   * Why the entry cannot be archived or deleted right now. Set, Archive and
   * Delete stay listed but disabled, with this reason as their explanation.
   */
  removalDisabledReason?: string;
  /** Organizing actions inserted directly after Pin. */
  afterPin?: ReactNode;
  /**
   * Rows inserted after the notifications and before the Archive and Delete
   * group, such as the bulk selection's Select.
   */
  beforeRemoval?: ReactNode;
}

/**
 * The standard rows of a Work Entry menu, in the order every sidebar item
 * menu uses: Pin first, then Rename, Mark done, Collaborate live…,
 * Notifications, and Archive and Delete in their own last group. Each row
 * renders only when its callback is supplied, so a
 * host lists exactly the commands it can run. Every row closes the menu
 * before its command, except a notification choice, which stays open to show
 * whether it saved.
 */
export function WorkEntryRowMenuItems({
  menu,
  pinned = false,
  onTogglePin,
  onRename,
  done = false,
  onToggleDone,
  onCollaborateLive,
  notifications,
  onNotificationChoice,
  autoDelete,
  onAutoDeleteDisarm,
  onArchive,
  archiveTitle,
  onDelete,
  deleteTitle,
  removalDisabledReason,
  afterPin,
  beforeRemoval,
}: WorkEntryRowMenuItemsProps): JSX.Element {
  const removalDisabled = removalDisabledReason !== undefined;
  const hasActionRows = Boolean(
    onTogglePin || afterPin || onRename || onToggleDone || onCollaborateLive,
  );
  const notificationsShown =
    notifications !== undefined &&
    onNotificationChoice !== undefined &&
    !spaceNotificationMenuUnavailable(notifications);
  const run =
    (command: () => void): ((event: MouseEvent<HTMLButtonElement>) => void) =>
    (event): void => {
      event.stopPropagation();
      menu.close();
      command();
    };
  return (
    // The worktree menu's row style: quiet rows, tertiary icon ink.
    <ActionMenuRowStyle>
      {onTogglePin && (
        <SidebarPinMenuItem
          testId={menu.testIdFor('-toggle-pin')}
          pinned={pinned}
          onToggle={(next): void => {
            menu.close();
            onTogglePin(next);
          }}
        />
      )}
      {afterPin}
      {onRename && (
        <MenuItem
          onClick={run(onRename)}
          data-testid={menu.testIdFor('-rename')}
        >
          <MenuItemIcon>
            <PencilIcon />
          </MenuItemIcon>
          Rename
        </MenuItem>
      )}
      {onToggleDone && (
        <MenuItem
          onClick={run((): void => onToggleDone(done ? 'active' : 'done'))}
          data-testid={menu.testIdFor('-toggle-done')}
        >
          <MenuItemIcon>
            <CheckIcon />
          </MenuItemIcon>
          {done ? 'Mark active' : 'Mark done'}
        </MenuItem>
      )}
      {onCollaborateLive && (
        <MenuItem
          onClick={run(onCollaborateLive)}
          data-testid={menu.testIdFor('-collaborate-live')}
        >
          <MenuItemIcon>
            <UserGroupIcon />
          </MenuItemIcon>
          {LIVE_COLLABORATION_ACTION_LABEL}
        </MenuItem>
      )}
      {notifications && onNotificationChoice && (
        <SpaceNotificationMenuItems
          state={notifications}
          onSelect={onNotificationChoice}
          testIdFor={menu.testIdFor}
        />
      )}
      {menu.onSelectItem && (
        <MenuItem
          onClick={run(menu.onSelectItem)}
          data-testid={menu.testIdFor('-select-item')}
        >
          <MenuItemIcon>
            <ListChecks />
          </MenuItemIcon>
          Select multiple
        </MenuItem>
      )}
      {beforeRemoval}
      {/* Archive and Delete end the menu in their own group. */}
      {(hasActionRows || notificationsShown || beforeRemoval !== undefined) &&
        (onArchive || onDelete) && <MenuDivider />}
      {autoDelete && onAutoDeleteDisarm && (
        <MenuItem
          onClick={run(onAutoDeleteDisarm)}
          data-testid={menu.testIdFor('-auto-delete-disarm')}
        >
          {autoDelete.mode === 'archive'
            ? 'Turn off auto-archive'
            : 'Turn off auto-delete'}
        </MenuItem>
      )}
      {onArchive && (
        <Tooltip
          label={removalDisabledReason ?? archiveTitle}
          clamp={false}
          replayBlock
          disabled={!(removalDisabledReason ?? archiveTitle)}
          className="w-full"
          allowShrink
        >
          <span
            className="w-full"
            tabIndex={removalDisabledReason ? 0 : undefined}
          >
            <MenuItem
              onClick={run(onArchive)}
              disabled={removalDisabled}
              data-testid={menu.testIdFor('-archive')}
            >
              <MenuItemIcon>
                <ArchiveIcon />
              </MenuItemIcon>
              Archive
            </MenuItem>
          </span>
        </Tooltip>
      )}
      {onDelete && (
        <Tooltip
          label={removalDisabledReason ?? deleteTitle}
          clamp={false}
          replayBlock
          disabled={!(removalDisabledReason ?? deleteTitle)}
          className="w-full"
          allowShrink
        >
          <span
            className="w-full"
            tabIndex={removalDisabledReason ? 0 : undefined}
          >
            <MenuItem
              onClick={run(onDelete)}
              disabled={removalDisabled}
              data-testid={menu.testIdFor('-delete')}
            >
              <MenuItemIcon>
                <TrashIcon />
              </MenuItemIcon>
              Delete
            </MenuItem>
          </span>
        </Tooltip>
      )}
    </ActionMenuRowStyle>
  );
}
