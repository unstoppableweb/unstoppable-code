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
import {
  AgentStateGlyph,
  HELD_TASK_GLYPH_LABEL,
  backgroundTasksLabel,
} from './AgentStateGlyph';
import { ChoiceMark } from '../primitives/Choice';
import { SidebarPinMenuItem } from './SidebarPinMenuItem';
import { SidebarPinnedBadge } from './SidebarPinnedBadge';
import { Tooltip } from '../primitives/Tooltip';
import { StatusLabel } from '../primitives/StatusLabel';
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

export type WorkEntryRowPinnedSurface = 'pin-top' | 'pin-bottom';

export type WorkEntryRowStatus = 'active' | 'done';

export const WORK_ENTRY_SELECTION_ROW_ATTR = 'data-worktree-selection-row';

export interface WorkEntryRowMultiSelect {
  readonly selectMode?: boolean;
  readonly onSelectItem?: () => void;
  readonly selected: boolean;
  readonly selectable: boolean;
  readonly rowKey: string;
  readonly active: boolean;
  readonly escapeClears: boolean;
  readonly onToggle: () => void;
  readonly onSelectRange: () => void;
  readonly onSelectAll: () => void;
  readonly onAnchor: () => void;
  readonly onExtend: (step: 1 | -1) => string | undefined;
  readonly onClear: () => void;
}

export interface WorkEntryRowPoint {
  x: number;
  y: number;
}

export interface WorkEntryRowDragBinding {
  ref?: Ref<HTMLDivElement>;
  style?: CSSProperties;
  attributes?: HTMLAttributes<HTMLDivElement>;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  isDragging?: boolean;
}

export interface WorkEntryRowMenuContext {
  readonly onSelectItem?: () => void;
  close: () => void;
  testIdFor: (suffix: string) => string;
}

export interface WorkEntryRowMenuRenderProps extends WorkEntryRowMenuContext {
  open: boolean;
  anchorRef: RefObject<HTMLButtonElement | null>;
  anchorPoint: WorkEntryRowPoint | null;
  returnFocusRef: RefObject<HTMLElement | null>;
  popoverTestId: string;
  openedFromKeyboard: boolean;
}

export interface WorkEntryRowStatusDot {
  readonly tone: 'attention' | 'unread';
  readonly label: string;
  readonly testIdSuffix: string;
}

export const WORK_ENTRY_QUESTION_DOT: WorkEntryRowStatusDot = {
  tone: 'attention',
  label: 'Waiting for you',
  testIdSuffix: '-question',
};

export const WORK_ENTRY_UNREAD_DOT: WorkEntryRowStatusDot = {
  tone: 'unread',
  label: 'Unread messages',
  testIdSuffix: '-unread',
};

export interface WorkEntryRowProps {
  title: string;
  testId: string;
  entryId: string;
  leadingGlyph?: ReactNode;
  botTile?: boolean;
  stickySelection?: boolean;
  status?: WorkEntryRowStatus;
  statusPlacement?: 'trailing' | 'leading';
  selected?: boolean;
  working?: boolean;
  held?: boolean;
  backgroundTasks?: number;
  hasPendingQuestion?: boolean;
  attentionStatus?: 'failed' | 'approval' | 'plan';
  hasUnread?: boolean;
  statusDot?: WorkEntryRowStatusDot;
  sharedWithTeammates?: boolean;
  pinnedToTop?: boolean;
  creatorSlot?: ReactNode;
  autoDelete?: WorkEntryAutoDeleteRowState;
  onAutoDeleteActivate?: () => void;
  autoDeleteReadOnly?: boolean;
  pinnedSurface?: WorkEntryRowPinnedSurface;
  disableSelectedPin?: boolean;
  selectedPinSeat?: string;
  removing?: boolean;
  touchTarget?: boolean;
  drag?: WorkEntryRowDragBinding;
  multiSelect?: WorkEntryRowMultiSelect;
  onOpen?: () => void;
  onIntent?: (phase: 'start' | 'end', source: 'pointer' | 'focus') => void;
  onDelete?: (event: MouseEvent<HTMLButtonElement>) => void;
  deleteDisabledReason?: string;
  hoverActions?: 'classic' | 'compact';
  titleTooltip?: boolean;
  onTogglePin?: (pinned: boolean) => void;
  onArchive?: () => void;
  onOpenSettings?: () => void;
  openSettingsLabel?: string;
  archiveDisabledReason?: string;
  archiveAction?: WorkEntryRowCompactAction;
  leadingAction?: WorkEntryRowLeadingAction;
  menuButtonOnHover?: boolean;
  renderMenuItems?: (menu: WorkEntryRowMenuContext) => ReactNode;
  renderMenu?: (menu: WorkEntryRowMenuRenderProps) => ReactNode;
  menuLabel?: string;
  renderUnreadPreview?: (anchorRect: DOMRect) => ReactNode;
}

const INTERACTIVE_TARGET_SELECTOR =
  'button, input, textarea, select, a, [contenteditable="true"]';

function isOwnTarget(target: EventTarget, row: HTMLDivElement): boolean {
  return target instanceof Node && row.contains(target);
}

function isInteractiveTarget(
  target: EventTarget,
  row: HTMLDivElement,
): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest(INTERACTIVE_TARGET_SELECTOR);
  return control !== null && control !== row && row.contains(control);
}

export function workEntryRowTestId(
  testId: string,
  suffix = '',
  pinnedSurface?: WorkEntryRowPinnedSurface,
): string {
  return `${testId}${suffix}${pinnedSurface ? `-${pinnedSurface}` : ''}`;
}

function WorkEntryRowImpl({
  title,
  testId,
  entryId,
  leadingGlyph,
  botTile = false,
  stickySelection = true,
  status = 'active',
  statusPlacement = 'trailing',
  selected = false,
  working = false,
  held = false,
  backgroundTasks = 0,
  hasPendingQuestion = false,
  attentionStatus,
  hasUnread = false,
  statusDot,
  sharedWithTeammates = false,
  pinnedToTop = false,
  creatorSlot,
  autoDelete,
  onAutoDeleteActivate,
  autoDeleteReadOnly = false,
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
    statusDot,
  });
  const showWorking = !isDone && working && !hasPendingQuestion;
  const showHeld = !isDone && held && !hasPendingQuestion && !working;
  const shownBackgroundTasks =
    isDone || working || showHeld ? 0 : backgroundTasks;
  const statusLeads =
    leadingGlyph === undefined && statusPlacement === 'leading';
  const leadingStatus: WorkEntryRowLeadingStatus | null =
    !statusLeads || attentionStatus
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
  const hoverDelete = autoDelete && hasMenu ? undefined : onDelete;
  const archiveYieldsToBadge =
    autoDelete !== undefined && archiveAction === undefined;
  const compactActions =
    hoverActions === 'compact' &&
    (onTogglePin !== undefined ||
      leadingAction !== undefined ||
      onArchive !== undefined ||
      onOpenSettings !== undefined);
  const archiveSlotDrawn =
    !archiveYieldsToBadge || (menuButtonOnHover && hasMenu);
  const actionCount = compactActions
    ? (onOpenSettings !== undefined ? 1 : 0) + 1 + (archiveSlotDrawn ? 1 : 0)
    : (hoverDelete ? 1 : 0) + (hasMenu ? 1 : 0);
  const coarseActionCount = compactActions ? (hasMenu ? 1 : 0) : actionCount;
  const trailingStatusYields =
    hasTrailingStatus &&
    actionCount > 0 &&
    (renderUnreadPreview === undefined || attentionDot === null);

  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const marksRowWhileMenuOpen = useContextMenuPlacement() === 'cursor';
  const [menuAnchorPoint, setMenuAnchorPoint] =
    useState<WorkEntryRowPoint | null>(null);
  const [menuOpenedFromKeyboard, setMenuOpenedFromKeyboard] = useState(false);
  const [menuRemoteControlBody, setMenuPortalBody] =
    useState<HTMLElement | null>(null);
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
      if (multiSelect !== undefined && !multiSelect.active) {
        if (multiSelect.selectable) multiSelect.onAnchor();
        else multiSelect.onClear();
      }
      onOpen?.();
      return;
    }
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
    event.preventDefault();
    openMenuFromRow(event.currentTarget, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  const pinnedSuffix = isPinnedCopy ? `-${pinnedSurface}` : '';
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

  const menu = renderMenu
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
      );

  if (botTile) {
    return (
      <CompositeListRow
        presentation="work-entry"
        appearance={{
          tile: true,
          touchTarget: !!touchTarget,
          draggable: !!dragBinding,
          dragging: dragBinding?.isDragging === true,
          selected,
          menuMarked: menuOpen,
          removing: false,
        }}
        ref={dragBinding?.ref}
        style={dragBinding?.style}
        {...dragBinding?.attributes}
        aria-current={selected ? 'page' : undefined}
        data-testid={testIdFor('')}
        data-standalone-chat-id={entryId}
        data-entry-status="active"
        onClick={handleClick}
        onContextMenu={hasMenu ? handleContextMenu : undefined}
        onPointerDown={dragBinding ? handlePointerDown : undefined}
        onKeyDown={handleKeyDown}
      >
        <span className="relative inline-flex size-8 shrink-0 items-center justify-center">
          {leadingGlyph}
          {showWorking && (
            <span className="sr-only" data-testid={testIdFor('-thinking')}>
              Working
            </span>
          )}
        </span>
        <span className="canopy-bot-caption flex w-full min-w-0 items-center justify-center gap-1">
          <span
            className={`${REPLAY_MASK_CLASS} canopy-bot-label min-w-0 truncate-fade tracking-tight`}
            data-length={title.length}
          >
            <span className="block w-max min-w-full">{title}</span>
          </span>
          {attentionDot && (
            <Dot
              size="small"
              tone={attentionDot.tone}
              label={attentionDot.label}
              data-testid={testIdFor(attentionDot.testIdSuffix)}
            />
          )}
        </span>
        {creatorSlot}
        {pinnedToTop && (
          <span
            className="absolute left-0.5 top-1 inline-flex"
            role="img"
            aria-label="Pinned"
            data-testid={testIdFor('-pinned')}
          >
            <PinFilledIcon size={12} />
          </span>
        )}
        {menu}
      </CompositeListRow>
    );
  }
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
      {compactActions && pinnedToTop && (
        <span
          className={`ml-auto ${
            hasTrailingStatus
              ? 'mr-0.25 '
              : archiveSlotDrawn
                ? 'box-content w-5 justify-center pr-7 '
                : 'w-6 justify-center mr-0.25 '
          }inline-flex shrink-0 fg-secondary group-hover/sidebar-item:hidden group-focus-within/sidebar-item:hidden pointer-coarse:hidden`}
          role="img"
          aria-label="Pinned"
          data-testid={testIdFor('-pinned')}
        >
          <PinFilledIcon size={16} />
        </span>
      )}
      {attentionStatus ? (
        <StatusLabel
          tone={attentionStatus === 'failed' ? 'destructive' : 'attention'}
          className="shrink-0"
          data-testid={testIdFor('-attention')}
        >
          {attentionStatus === 'failed'
            ? 'Failed'
            : attentionStatus === 'plan'
              ? 'Plan review'
              : 'Approval needed'}
        </StatusLabel>
      ) : (
        hasTrailingStatus && (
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
        )
      )}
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
          onDelete={hoverDelete}
          deleteDisabledReason={deleteDisabledReason}
          menuButtonRef={hasMenu ? menuButtonRef : undefined}
          menuOpen={menuOpen}
          onToggleMenu={toggleMenuFromButton}
          testIdFor={testIdFor}
        />
      )}
      {autoDelete && (
        <span className="absolute inset-y-0 right-0.5 flex items-center">
          <SidebarAutoDeleteBadge
            autoDelete={autoDelete}
            onActivate={onAutoDeleteActivate}
            readOnly={autoDeleteReadOnly}
          />
        </span>
      )}
      {menu}
      {unreadAnchorRect !== null &&
        hasUnread &&
        renderUnreadPreview?.(unreadAnchorRect)}
    </CompositeListRow>
  );
}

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
  status: WorkEntryRowLeadingStatus | null;
  backgroundTasks: number;
  testIdFor: (suffix: string) => string;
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

export function workEntryAttentionDot(state: {
  done: boolean;
  hasPendingQuestion?: boolean;
  hasUnread?: boolean;
  statusDot?: WorkEntryRowStatusDot;
}): WorkEntryRowStatusDot | null {
  if (state.done) return null;
  if (state.statusDot) return state.statusDot;
  if (state.hasPendingQuestion) return WORK_ENTRY_QUESTION_DOT;
  return state.hasUnread ? WORK_ENTRY_UNREAD_DOT : null;
}

export interface WorkEntryRowTrailingStatusProps {
  working: boolean;
  held?: boolean;
  backgroundTasks?: number;
  attentionDot: WorkEntryRowStatusDot | null;
  actionCount: number;
  yieldsToActions?: boolean;
  testIdFor: (suffix: string) => string;
  onDotActivate?: (element: HTMLElement) => void;
  onDotBlur?: () => void;
}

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
      {attentionDot && (
        <span
          {...dotProps}
          aria-label={attentionDot.label}
          data-testid={testIdFor(attentionDot.testIdSuffix)}
        >
          <Dot tone={attentionDot.tone} />
        </span>
      )}
    </span>
  );
}

interface WorkEntryRowActionsProps {
  besideBadge?: boolean;
  onDelete?: (event: MouseEvent<HTMLButtonElement>) => void;
  deleteDisabledReason?: string;
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onToggleMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  testIdFor: (suffix: string) => string;
}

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

export interface WorkEntryRowCompactAction {
  readonly label: string;
  readonly icon: AppIcon;
  readonly testIdSuffix: string;
}

export interface WorkEntryRowLeadingAction extends WorkEntryRowCompactAction {
  readonly onSelect: () => void;
  readonly disabledReason?: string;
}

const ARCHIVE_ACTION: WorkEntryRowCompactAction = {
  label: 'Archive',
  icon: ArchiveBoxIcon,
  testIdSuffix: '-archive-button',
};

interface WorkEntryRowCompactActionsProps {
  besideBadge?: boolean;
  pinned: boolean;
  onTogglePin?: (pinned: boolean) => void;
  onArchive?: () => void;
  onOpenSettings?: () => void;
  openSettingsLabel?: string;
  archiveDisabledReason?: string;
  archiveAction?: WorkEntryRowCompactAction;
  archiveSlot?: boolean;
  leadingAction?: WorkEntryRowLeadingAction;
  menuButtonOnHover?: boolean;
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onToggleMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  testIdFor: (suffix: string) => string;
}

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

export const WorkEntryRow = memo(WorkEntryRowImpl);

export interface WorkEntryRowMenuItemsProps {
  menu: WorkEntryRowMenuContext;
  pinned?: boolean;
  onTogglePin?: (pinned: boolean) => void;
  onRename?: () => void;
  done?: boolean;
  onToggleDone?: (status: WorkEntryRowStatus) => void;
  onCollaborateLive?: () => void;
  notifications?: SpaceNotificationMenuState;
  onNotificationChoice?: (choice: SpaceNotificationMenuChoice) => void;
  autoDelete?: WorkEntryAutoDeleteRowState;
  onAutoDeleteDisarm?: () => void;
  onArchive?: () => void;
  archiveTitle?: string;
  onDelete?: () => void;
  deleteTitle?: string;
  removalDisabledReason?: string;
  afterPin?: ReactNode;
  beforeRemoval?: ReactNode;
}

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
