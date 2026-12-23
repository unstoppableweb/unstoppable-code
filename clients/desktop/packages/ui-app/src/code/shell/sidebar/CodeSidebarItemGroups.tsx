'use client';

import {
  SidebarGroupDropSurface,
  SidebarGroupStrip,
} from '@canopy/ui-shared/components';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type KeyboardEvent,
  type RefObject,
  type ComponentProps,
} from 'react';
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  useDraggable,
  useDroppable,
  type CollisionDetection,
} from '@dnd-kit/core';
import { createPortal } from 'react-dom';
import type {
  SidebarItemGroup as GroupData,
  SidebarItemGroupUpdateRequest,
} from '@canopy/protocol/sidebar';
import {
  SidebarDragPreview,
  SidebarDropLine,
  SidebarNestingRail,
  SidebarItemGroup,
  SidebarItemGroupEditor,
  SidebarItemGroupHeader,
  SIDEBAR_ROW_TEXT_INSET_CLASSNAME,
  sidebarItemGroupBulkMenu,
  sidebarItemGroupColor,
  sidebarItemGroupRowMenu,
  WorktreeRowDragCursorProvider,
  type WorktreeMenuItem,
  type SidebarItemGroupUnitLabel,
} from '@canopy/ui-shared/components';
import { WorktreeSortableStateContext } from '../sortable-state-context';
import {
  createSidebarDragFrameStore,
  sidebarDragAnnouncements,
  SIDEBAR_DRAG_AUTO_SCROLL,
  SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
  useSidebarDragFrame,
  useSidebarDragSensors,
  usePostDragClickGuard,
  type SidebarDragFrameStore,
} from '../sidebar-drag';
import {
  applySidebarItemGroupLocalCollapse,
  currentSidebarItemGroupLocalCollapse,
  resolveSidebarItemGroupDrop,
  sidebarItemGroupMultiMoves,
  stepSidebarItemGroupKeyboardDrag,
  toggleSidebarItemGroupLocalCollapse,
  type SidebarItemGroupBlock,
  type SidebarItemGroupDrop,
  type SidebarItemGroupDropTarget,
  type SidebarItemGroupKeyboardDragState,
  type SidebarItemGroupLocalCollapse,
} from './sidebar-item-groups-model';
import type { SidebarSortMode } from './sidebar-ordering';
import { findSelectedPinHosts } from './sticky-selected-item';
import {
  SidebarGroupedRowsList,
  SidebarRowsList,
  type SidebarRowListPosition,
} from './WindowedSidebarRows';
import {
  SIDEBAR_ROW_GAP_CLASS_NAMES,
  type SidebarListRowGap,
} from './SidebarList';

/**
 * Desktop supplies existing owner commands; shared rendering holds no
 * authority. An owner that takes membership changes only (a paired
 * computer's groups, CAN-8093) leaves out `create` and `update`: its lists
 * offer no New group, Edit group or editor, and collapse in this window only.
 */
export interface CodeSidebarItemGroupCommands {
  create?: (itemId: string) => Promise<GroupData>;
  update?: (
    groupId: string,
    patch: Pick<
      SidebarItemGroupUpdateRequest,
      'name' | 'color' | 'collapsed' | 'labelHidden' | 'keepWhenEmpty'
    >,
  ) => void | Promise<void | false>;
  ungroup: (groupId: string) => void;
  moveItem: (itemId: string, drop: SidebarItemGroupDrop) => void;
  moveGroup: (groupId: string, drop: SidebarItemGroupDrop) => void;
}
type Source =
  | { kind: 'item' | 'group'; id: string }
  | { kind: 'child'; id: string; rootId: string };
interface Zone {
  id: string;
  target:
    | SidebarItemGroupDropTarget
    | { kind: 'child'; id: string; rootId: string; half: 'before' | 'after' };
}

/**
 * A zone's id, built once from its target without serializing it. The
 * `zone:` prefix keeps zones apart from the draggable sources' ids.
 */
function zoneId(target: Zone['target']): string {
  switch (target.kind) {
    case 'row':
      return `zone:row:${target.half}:${target.rootId}`;
    case 'child':
      return `zone:child:${target.half}:${target.rootId}:${target.id}`;
    case 'collapsed-group':
      return `zone:group:${target.third}:${target.groupId}`;
    case 'block':
      return `zone:block:${target.edge}:${target.blockId}`;
  }
}

function sameDrop(
  left: SidebarItemGroupDrop | null,
  right: SidebarItemGroupDrop | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.groupId === right.groupId &&
      left.before === right.before &&
      left.after === right.after &&
      left.membershipOnly === right.membershipOnly)
  );
}

/** This list's drag frame: the zone under the drag, and the group it lands in. */
const DragFrameContext = createContext<SidebarDragFrameStore | null>(null);

/** How many frames a keyboard move waits for its slot's row to register. */
const KEYBOARD_ZONE_FRAMES = 3;

/** A multi-row drag previews this many rows, then counts the rest. */
const CARRIED_PREVIEW_LIMIT = 3;

/** `inside` fills its whole group beneath the row zones; the group highlight marks it. */
/**
 * A zone stays registered for the whole list's life; the list's collision
 * function decides which zones a drag may land on. `active` only lets it
 * take the pointer during a drag. Its line is the only thing that re-renders
 * as a drag moves over it.
 */
function DropZone({
  zone,
  position,
  active,
}: {
  zone: Zone;
  position: 'before' | 'after' | 'inside';
  active: boolean;
}): JSX.Element {
  const { setNodeRef } = useDroppable({ id: zone.id });
  const frames = useContext(DragFrameContext);
  const selected = useSidebarDragFrame(
    frames,
    (frame) => frame.overId === zone.id,
  );
  return (
    <span
      ref={setNodeRef}
      aria-hidden="true"
      data-testid="sidebar-item-group-drop-zone"
      data-drop-zone={zone.id}
      className={`absolute inset-x-0 ${active ? 'pointer-events-auto' : 'pointer-events-none'} ${position === 'inside' ? 'inset-y-0 z-10' : position === 'before' ? 'top-0 z-20 h-1/2' : 'bottom-0 z-20 h-1/2'}`}
    >
      {selected && position !== 'inside' && (
        <SidebarDropLine
          variant="group"
          position={position}
          data-testid="sidebar-item-group-drop-indicator"
        />
      )}
    </span>
  );
}

function DraggableItem({
  source,
  disabled,
  moving,
  carried = false,
  children,
  onKeyboard,
  editorAnchorRef,
  editorReturnFocusRef,
}: {
  editorAnchorRef?: RefObject<HTMLElement | null>;
  editorReturnFocusRef?: RefObject<HTMLElement | null>;
  source: Source;
  disabled: boolean;
  /** This row is the active move, pointer or keyboard. */
  moving: boolean;
  /** A selected row the active move carries along (CAN-3975). */
  carried?: boolean;
  children: ReactNode;
  onKeyboard: (source: Source, event: KeyboardEvent<HTMLDivElement>) => void;
}): JSX.Element {
  const drag = useDraggable({ id: `${source.kind}:${source.id}`, disabled });
  const clickGuard = usePostDragClickGuard(drag.isDragging);
  // Stable, so a render does not detach and reattach the row's node.
  const { setNodeRef } = drag;
  const attachRow = useCallback(
    (element: HTMLDivElement | null): void => {
      setNodeRef(element);
      if (editorAnchorRef) {
        editorAnchorRef.current =
          element
            ?.closest('[data-sidebar-item-group-id]')
            ?.querySelector<HTMLElement>('[data-sidebar-item-group-header]') ??
          element;
      }
      if (editorReturnFocusRef)
        editorReturnFocusRef.current =
          element?.querySelector<HTMLElement>('button[aria-haspopup="menu"]') ??
          element;
    },
    [setNodeRef, editorAnchorRef, editorReturnFocusRef],
  );
  return (
    <WorktreeSortableStateContext.Provider
      value={{
        attributes: {
          ...drag.attributes,
          'aria-roledescription': 'sortable',
          // A keyboard move is ours, not dnd-kit's, so its handle reports the
          // pressed state the sortable rail's keyboard sensor did.
          'aria-pressed': drag.isDragging || moving ? true : undefined,
        },
        listeners: drag.listeners,
        isDragging: drag.isDragging,
      }}
    >
      <div
        ref={attachRow}
        tabIndex={-1}
        className={`relative min-w-0 ${drag.isDragging || carried ? 'opacity-60' : ''}`}
        data-sidebar-group-drag-source={`${source.kind}:${source.id}`}
        data-dragging={drag.isDragging || undefined}
        data-drag-carried={carried || undefined}
        data-drag-disabled={disabled || undefined}
        data-testid={
          source.kind === 'child' ? 'worktree-branch-group-child' : undefined
        }
        data-child-worktree-id={source.kind === 'child' ? source.id : undefined}
        onKeyDownCapture={(event): void => {
          clickGuard.onKeyDownCapture(event);
          if (
            !disabled &&
            event.target instanceof HTMLElement &&
            event.target.closest('[aria-roledescription="sortable"]')
          )
            onKeyboard(source, event);
        }}
        onPointerDownCapture={clickGuard.onPointerDownCapture}
        onClickCapture={clickGuard.onClickCapture}
        onPointerDown={(event): void => {
          if (
            disabled ||
            !(event.target instanceof HTMLElement) ||
            event.target.closest(
              'button,input,textarea,select,a,[contenteditable]',
            )
          )
            return;
          drag.listeners?.onPointerDown?.(event);
        }}
        onTouchStart={(event): void => {
          if (
            disabled ||
            !(event.target instanceof HTMLElement) ||
            event.target.closest(
              'button,input,textarea,select,a,[contenteditable]',
            )
          )
            return;
          drag.listeners?.onTouchStart?.(event);
        }}
      >
        <WorktreeRowDragCursorProvider isDragging={drag.isDragging}>
          {children}
        </WorktreeRowDragCursorProvider>
      </div>
    </WorktreeSortableStateContext.Provider>
  );
}

interface GroupBlockProps {
  mode: SidebarSortMode;
  status?: ReactNode;
  unitLabel: SidebarItemGroupUnitLabel;
  groups: readonly GroupData[];
  block: SidebarItemGroupBlock;
  onEditorChange?: (groupId: string | null) => void;
  commands?: CodeSidebarItemGroupCommands;
  children: ReactNode;
  onCreate: (groupId: string) => void;
  canCreate: boolean;
  onReadOnlyToggle?: (groupId: string) => void;
  /**
   * A group kept past the cap only for its selected row: its toggle goes
   * here (the host's More page) instead of expanding a group the cap would
   * keep collapsed.
   */
  onRetainedToggle?: (groupId: string) => void;
  onKeyboard: (source: Source, event: KeyboardEvent<HTMLDivElement>) => void;
  activatorProps?: ComponentProps<typeof SidebarItemGroup>['activatorProps'];
}

function GroupBlock({
  block,
  onEditorChange,
  commands,
  groups,
  children,
  onCreate,
  canCreate,
  status,
  unitLabel,
  activatorProps,
  onReadOnlyToggle,
  onRetainedToggle,
}: GroupBlockProps): JSX.Element | null {
  const fallback = useRef<HTMLDivElement | null>(null);
  const group = block.group;
  if (!group) return null;
  return (
    <div ref={fallback} tabIndex={-1}>
      <SidebarItemGroup
        readOnly={commands === undefined}
        canCreate={canCreate}
        canEdit={commands?.update !== undefined}
        onEditorChange={onEditorChange}
        group={group}
        groups={groups}
        count={block.units.length}
        unitLabel={unitLabel}
        returnFocusRef={fallback}
        status={status}
        activatorProps={activatorProps}
        actions={{
          onToggle: (): void => {
            if (block.retainedSelection === true && onRetainedToggle) {
              onRetainedToggle(group.id);
              return;
            }
            if (commands?.update)
              void commands.update(group.id, { collapsed: !group.collapsed });
            else onReadOnlyToggle?.(group.id);
          },
          onCreate: (): void => onCreate(group.id),
          onUngroup: (): void => commands?.ungroup(group.id),
          onSave: (patch) => commands?.update?.(group.id, patch),
        }}
      >
        {children}
      </SidebarItemGroup>
    </div>
  );
}

/** What a whole-group drag carries: its header, then its rows unless collapsed. */
function GroupDragPreview({
  block,
  unitLabel,
  renderPreview,
}: {
  block: SidebarItemGroupBlock;
  unitLabel: SidebarItemGroupUnitLabel;
  renderPreview: (id: string) => ReactNode;
}): JSX.Element | null {
  const group = block.group;
  if (!group) return null;
  const ids = block.units.flatMap((unit) => [...unit.itemIds]);
  const noop = (): void => undefined;
  return (
    <div
      className="relative py-1 pl-2"
      inert
      data-testid="sidebar-item-group-drag-preview"
    >
      <SidebarGroupStrip color={sidebarItemGroupColor(group.color)} preview />
      <SidebarItemGroupHeader
        readOnly
        // A hidden label still shows as a count rather than vanishing.
        group={
          group.labelHidden && ids.length
            ? { ...group, collapsed: true }
            : group
        }
        count={block.units.length}
        unitLabel={unitLabel}
        contentId={`${group.id}-drag-preview`}
        onToggle={noop}
        onCreate={noop}
        onMenu={noop}
        testIdSuffix="-drag-preview"
      />
      {!group.collapsed &&
        ids.map((id) => <div key={id}>{renderPreview(id)}</div>)}
    </div>
  );
}

function DraggableGroupBlock(props: GroupBlockProps): JSX.Element {
  const { block, mode, onKeyboard } = props;
  const drag = useDraggable({
    id: `group:${block.id}`,
    disabled: block.group === undefined || mode !== 'manual',
  });
  // A dropped group's header must not take the drop's click as a toggle.
  const clickGuard = usePostDragClickGuard(drag.isDragging);
  const group = block.group;
  return (
    <div
      ref={drag.setNodeRef}
      className={drag.isDragging ? 'opacity-60' : undefined}
      onPointerDownCapture={clickGuard.onPointerDownCapture}
      onClickCapture={clickGuard.onClickCapture}
      onKeyDownCapture={clickGuard.onKeyDownCapture}
      onKeyDown={(event): void => {
        if (
          group &&
          mode === 'manual' &&
          event.target instanceof HTMLElement &&
          event.target.closest(
            '[data-testid="sidebar-item-group-toggle"], [data-testid="sidebar-item-group-rail"]',
          )
        )
          onKeyboard({ kind: 'group', id: group.id }, event);
      }}
    >
      <GroupBlock
        {...props}
        activatorProps={
          mode === 'manual'
            ? {
                ...drag.listeners,
                'aria-roledescription': 'sortable',
                ...(group?.labelHidden && !group.collapsed
                  ? { tabIndex: 0 }
                  : {}),
              }
            : undefined
        }
      />
    </div>
  );
}

/** A group's surface, which alone re-renders when a drop would land in it. */
function GroupDropHighlight({
  block,
  children,
}: {
  block: SidebarItemGroupBlock;
  children: ReactNode;
}): JSX.Element {
  const frames = useContext(DragFrameContext);
  const highlighted = useSidebarDragFrame(
    frames,
    (frame) => frame.groupId === block.id,
  );
  const color = block.group ? sidebarItemGroupColor(block.group.color) : '';
  return (
    <SidebarGroupDropSurface
      data-sidebar-group-block={block.id}
      data-drop-target={highlighted || undefined}
      style={
        highlighted
          ? {
              backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)`,
            }
          : undefined
      }
    >
      {children}
    </SidebarGroupDropSurface>
  );
}

/** Opens a list's group editor from outside it, such as a pinned row copy. */
export interface CodeSidebarItemGroupEditorHandle {
  current:
    | ((
        groupId: string,
        itemId: string,
        pinSurface?: 'pin-top' | 'pin-bottom',
      ) => void)
    | null;
}

/** What a row's group menu reads; `onEdit` opens the list's one editor. */
export interface CodeSidebarItemGroupMenuInput {
  readonly blocks: readonly SidebarItemGroupBlock[];
  readonly groups: readonly GroupData[];
  readonly mode: SidebarSortMode;
  readonly commands: CodeSidebarItemGroupCommands;
  readonly unitLabel: SidebarItemGroupUnitLabel;
  readonly canDragRow: (id: string) => boolean;
  readonly isItemSelected?: (id: string) => boolean;
  readonly selectionCount?: number;
  readonly onError: (error: unknown) => void;
  readonly onEdit: (groupId: string, itemId: string) => void;
}

/**
 * A row's group entries. Exported so a pinned copy of the selected row offers
 * the same entries as its flow row, built from the same render's blocks.
 */
export function codeSidebarItemGroupRowMenu(
  {
    blocks,
    groups,
    mode,
    commands,
    unitLabel,
    canDragRow,
    isItemSelected,
    selectionCount,
    onError,
    onEdit: edit,
  }: CodeSidebarItemGroupMenuInput,
  block: SidebarItemGroupBlock,
  id: string,
): WorktreeMenuItem[] {
  // Absent for an owner that takes membership changes only.
  const { create, update } = commands;
  // Row menus list groups where the nav shows them; unrendered groups go last.
  const navIndex = (id: string): number => {
    const index = blocks.findIndex((block) => block.group?.id === id);
    return index < 0 ? blocks.length : index;
  };
  const navGroups = [...groups].sort(
    (left, right) => navIndex(left.id) - navIndex(right.id),
  );
  if (isItemSelected?.(id) === true && (selectionCount ?? 0) >= 2) {
    // Every selected row in this list, movable or not.
    const selectedUnits = blocks.flatMap((block) =>
      block.units
        .filter((unit) => isItemSelected(unit.rootId))
        .map((unit) => ({ unit, block })),
    );
    // Groups belong to one project: a selection reaching past this list
    // has no group every row can join, so it offers none.
    if (selectedUnits.length !== selectionCount) return [];
    // Pinned rows keep their pinned slots and take membership-only edits; an
    // unpinned row its host holds back from drag stays put.
    const movable = selectedUnits.filter(
      ({ unit }) =>
        unit.hidden !== true &&
        unit.groupable !== false &&
        (unit.pinned === true || canDragRow(unit.rootId)),
    );
    const movableIds = movable.map(({ unit }) => unit.rootId);
    const pinnedSet = new Set(
      movable
        .filter(({ unit }) => unit.pinned === true)
        .map(({ unit }) => unit.rootId),
    );
    // Rows already in the target stay where they are; pinned rows keep their
    // pinned slots while unpinned rows join the group block in manual mode.
    const moveAll = (groupId: string | null): void => {
      const moving = movable
        .filter(
          ({ block }) =>
            (block.group?.id ?? block.memberGroupId ?? null) !== groupId,
        )
        .map(({ unit }) => unit.rootId);
      for (const pinnedId of moving.filter((itemId) => pinnedSet.has(itemId)))
        commands.moveItem(pinnedId, { groupId, membershipOnly: true });
      const unpinnedMoving = moving.filter((itemId) => !pinnedSet.has(itemId));
      if (unpinnedMoving.length > 0) {
        for (const move of sidebarItemGroupMultiMoves(blocks, unpinnedMoving, {
          groupId,
          membershipOnly: mode !== 'manual',
        }))
          commands.moveItem(move.itemId, move.drop);
      }
    };
    return sidebarItemGroupBulkMenu({
      groups: navGroups,
      currentGroupIds: movable.map(
        ({ block }) => block.group?.id ?? block.memberGroupId,
      ),
      onNewGroup:
        create &&
        ((): void => {
          const [first, ...rest] = movableIds;
          if (first === undefined) return;
          void create(first)
            .then((group): void => {
              for (const pinnedId of rest.filter((itemId) =>
                pinnedSet.has(itemId),
              )) {
                commands.moveItem(pinnedId, {
                  groupId: group.id,
                  membershipOnly: true,
                });
              }
              const unpinnedRest = rest.filter(
                (itemId) => !pinnedSet.has(itemId),
              );
              if (unpinnedRest.length > 0) {
                if (mode !== 'manual') {
                  for (const move of sidebarItemGroupMultiMoves(
                    blocks,
                    unpinnedRest,
                    { groupId: group.id, membershipOnly: true },
                  ))
                    commands.moveItem(move.itemId, move.drop);
                } else if (!pinnedSet.has(first)) {
                  for (const move of sidebarItemGroupMultiMoves(
                    blocks,
                    unpinnedRest,
                    { groupId: group.id, after: first, membershipOnly: false },
                  ))
                    commands.moveItem(move.itemId, move.drop);
                } else {
                  const [firstUnpinned, ...followingUnpinned] = unpinnedRest;
                  if (firstUnpinned !== undefined) {
                    commands.moveItem(firstUnpinned, {
                      groupId: group.id,
                      membershipOnly: false,
                    });
                    if (followingUnpinned.length > 0) {
                      for (const move of sidebarItemGroupMultiMoves(
                        blocks,
                        followingUnpinned,
                        {
                          groupId: group.id,
                          after: firstUnpinned,
                          membershipOnly: false,
                        },
                      ))
                        commands.moveItem(move.itemId, move.drop);
                    }
                  }
                }
              }
              edit(group.id, movableIds.includes(id) ? id : first);
            })
            .catch(onError);
        }),
      onMove: moveAll,
      onRemove: (): void => moveAll(null),
    });
  }
  const unit = block.units.find((candidate) => candidate.rootId === id);
  const rowMembershipOnly = mode !== 'manual' || unit?.pinned === true;
  return sidebarItemGroupRowMenu({
    groups: navGroups,
    currentGroupId: block.group?.id ?? block.memberGroupId,
    unitLabel,
    eligible: unit?.hidden !== true && unit?.groupable !== false,
    onNewGroup:
      create &&
      ((): void => {
        void create(id)
          .then((group): void => edit(group.id, id))
          .catch(onError);
      }),
    onMove: (groupId): void =>
      commands.moveItem(id, {
        groupId,
        membershipOnly: rowMembershipOnly,
      }),
    onEdit: update && ((groupId): void => edit(groupId, id)),
    onToggle:
      update &&
      ((groupId): void => {
        const group = groups.find((group) => group.id === groupId);
        if (group) void update(groupId, { collapsed: !group.collapsed });
      }),
    onRemove: (): void =>
      commands.moveItem(id, {
        groupId: null,
        membershipOnly: rowMembershipOnly,
      }),
  });
}

export function CodeSidebarItemGroups({
  blocks: ownerBlocks,
  menuBlocks,
  selectedItemId,
  keepRenderedItemIds,
  windowRows = false,
  atRest = true,
  groups,
  onEditorChange,
  mode,
  commands,
  editorHandle,
  renderRow,
  renderPreview,
  onCreate,
  canCreate = true,
  onReorderChild,
  onError,
  canDragRow,
  isItemSelected,
  selectionCount,
  renderStatus,
  rowGap = 'none',
  itemGap = 'none',
  dragEnabled: requestedDragEnabled = true,
  unitLabel = { singular: 'worktree', plural: 'worktrees' },
  onRetainedGroupToggle,
  localCollapse,
  labelFor,
}: {
  /**
   * A row's name, which a screen reader hears while it is moved; without it
   * the list speaks of the row by its unit label.
   */
  labelFor?: (id: string) => string | undefined;
  /**
   * Holds this window's collapse of groups the list can't write (no
   * `commands.update`) for a host that reads it as well, such as to know
   * which rows show. Without it the list keeps that collapse itself.
   */
  localCollapse?: {
    readonly value: SidebarItemGroupLocalCollapse;
    readonly onChange: (next: SidebarItemGroupLocalCollapse) => void;
  };
  /**
   * Where a group kept past the cap for its selected row sends its toggle,
   * such as the host's More page. Without it the toggle expands as usual.
   */
  onRetainedGroupToggle?: (groupId: string) => void;
  /** Collapsed workspace projections retain menus and selection without drag registrations. */
  onEditorChange?: (groupId: string | null) => void;
  dragEnabled?: boolean;
  /** Space between blocks (groups and runs of ungrouped rows). */
  rowGap?: SidebarListRowGap;
  /**
   * Space between the rows inside one block. Any gap here also spaces a
   * stack's child rows 1px apart; they are otherwise flush.
   */
  itemGap?: SidebarListRowGap;
  unitLabel?: SidebarItemGroupUnitLabel;
  blocks: readonly SidebarItemGroupBlock[];
  /** Complete workspace blocks including hoisted pinned rows for bulk menus. */
  menuBlocks?: readonly SidebarItemGroupBlock[];
  selectedItemId?: string;
  groups: readonly GroupData[];
  mode: SidebarSortMode;
  commands?: CodeSidebarItemGroupCommands;
  /** Receives this list's editor opener while it is mounted. */
  editorHandle?: CodeSidebarItemGroupEditorHandle;
  /** A windowed list passes each top-level row's place in the whole list. */
  renderRow: (
    id: string,
    menu: WorktreeMenuItem[],
    nested: boolean,
    position?: SidebarRowListPosition,
  ) => ReactNode;
  renderPreview: (id: string) => ReactNode;
  /**
   * Rows whose blocks a long list keeps rendered wherever it is scrolled
   * (CAN-8077): a row waiting to be revealed, which then scrolls itself into
   * view. The selected row's block, the block whose group editor is open and
   * every block during a drag stay rendered as well.
   */
  keepRenderedItemIds?: readonly string[];
  /**
   * Render the blocks through a windowed list, which above 30 rows renders
   * only those near the viewport (CAN-8077). Only a host whose rows keep
   * nothing a request needs while they are off screen opts in: Cowork rows,
   * for one, listen for their own invite requests. Fixed for the list's
   * lifetime.
   */
  windowRows?: boolean;
  /**
   * Whether nothing is under way in the host's section, so a windowed list
   * may leave out the blocks far from the viewport. The host decides with
   * `sidebarSectionAtRest` (CAN-8136).
   */
  atRest?: boolean;
  onCreate: (groupId: string) => void;
  /**
   * Offer the create affordances on each group (header `+`, menu and editor
   * "New … in group"). Default `true`; a host whose target cannot create
   * withholds them.
   */
  canCreate?: boolean;
  onReorderChild?: (activeId: string, overId: string) => void;
  onError: (error: unknown) => void;
  canDragRow: (id: string) => boolean;
  /**
   * The row is in the rail's bulk selection (CAN-3975). Dragging a selected
   * row carries every selected row that can move with it.
   */
  isItemSelected?: (id: string) => boolean;
  /**
   * How many rows the rail's whole selection holds, across every list. A
   * selected row's menu moves the selection only when all of it is here.
   */
  selectionCount?: number;
  renderStatus: (block: SidebarItemGroupBlock) => ReactNode;
}): JSX.Element {
  const [ownCollapse, setOwnCollapse] = useState<SidebarItemGroupLocalCollapse>(
    new Map(),
  );
  // Only a list that can't write its groups' collapse keeps one here.
  const validCollapse: SidebarItemGroupLocalCollapse =
    commands?.update === undefined
      ? currentSidebarItemGroupLocalCollapse(
          localCollapse?.value ?? ownCollapse,
          ownerBlocks,
        )
      : new Map();
  if (localCollapse === undefined && validCollapse.size !== ownCollapse.size)
    setOwnCollapse(validCollapse);
  const blocks = applySidebarItemGroupLocalCollapse(
    ownerBlocks,
    validCollapse,
    selectedItemId,
  );
  const toggleReadOnly = (id: string): void => {
    if (commands?.update !== undefined) return;
    const next = toggleSidebarItemGroupLocalCollapse(
      validCollapse,
      ownerBlocks,
      id,
    );
    if (next) (localCollapse?.onChange ?? setOwnCollapse)(next);
  };
  const dragEnabled = requestedDragEnabled && commands !== undefined;
  const GroupContainer = dragEnabled ? DraggableGroupBlock : GroupBlock;
  // A stack's child rows keep 1px between them whenever the rows are spaced;
  // the nesting rail's segments reach up across that gap to stay one line.
  const stackGap = itemGap !== 'none';
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusRef = useRef<HTMLElement | null>(null);
  const editorReturnFocusRef = useRef<HTMLElement | null>(null);
  const [editorId, setEditorId] = useState<string | null>(null);
  const [editorItemId, setEditorItemId] = useState<string | null>(null);
  // The row an editor opened from stays rendered while it is open. Let go
  // a commit after it closes, once focus has gone back: a row focus went
  // back to stays rendered as the focused row.
  useEffect(() => {
    if (editorId === null && editorItemId !== null) setEditorItemId(null);
  }, [editorId, editorItemId]);
  // Every group whose header editor is open stays rendered, each until its
  // own editor closes, which a pending save holds open: scrolling never
  // unmounts an editor with its draft, though another group's opens.
  const [editingGroupIds, setEditingGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onEditorChangeRef = useRef(onEditorChange);
  onEditorChangeRef.current = onEditorChange;
  // One stable callback per block, so an editor's mount effect runs once.
  const editorChangeCallbacks = useRef(
    new Map<string, (groupId: string | null) => void>(),
  );
  const editorChangeFor = (
    blockId: string,
  ): ((groupId: string | null) => void) => {
    const existing = editorChangeCallbacks.current.get(blockId);
    if (existing) return existing;
    const callback = (groupId: string | null): void => {
      setEditingGroupIds((previous) => {
        if (previous.has(blockId) === (groupId !== null)) return previous;
        const next = new Set(previous);
        if (groupId === null) next.delete(blockId);
        else next.add(blockId);
        return next;
      });
      onEditorChangeRef.current?.(groupId);
    };
    editorChangeCallbacks.current.set(blockId, callback);
    return callback;
  };
  const keptItemIds = new Set<string>(keepRenderedItemIds);
  if (selectedItemId !== undefined) keptItemIds.add(selectedItemId);
  if (editorItemId !== null) keptItemIds.add(editorItemId);
  const [source, setSource] = useState<Source | null>(null);
  // Where the drag is, frame by frame, outside React state: only the drop
  // line under it and the group it lands in re-render, never the whole list.
  const [frames] = useState(createSidebarDragFrameStore);
  // Where a keyboard move would land now; its slot's row stays rendered, and
  // its indicator is found once that row has registered its drop zones.
  const [keyboardDrop, setKeyboardDrop] = useState<SidebarItemGroupDrop | null>(
    null,
  );
  // A drag keeps the window rather than rendering every row (CAN-8077): the
  // moving row stays rendered, rows scrolled into view register their zones
  // as they mount, and a keyboard move keeps its slot's row.
  if (source !== null && source.kind !== 'group') keptItemIds.add(source.id);
  const keyboardAnchorId = keyboardDrop?.before ?? keyboardDrop?.after;
  if (keyboardAnchorId !== undefined) keptItemIds.add(keyboardAnchorId);
  // A group lands only beside whole blocks, never among another group's rows.
  const groupDrag = source?.kind === 'group';
  const rowDrop = source !== null && !groupDrag;
  if (!commands && (editorId !== null || source !== null)) {
    setEditorId(null);
    setEditorItemId(null);
    setSource(null);
    setKeyboardDrop(null);
  }
  useEffect(() => {
    if (source === null) frames.reset();
  }, [source, frames]);
  const childTarget = useRef<string | null>(null);
  const keyboardState = useRef<SidebarItemGroupKeyboardDragState | null>(null);
  // The keyboard move is the list's own (stepSidebarItemGroupKeyboardDrag).
  const sensors = useSidebarDragSensors(false);
  const zones = new Map<string, Zone>();
  const sources = new Map<string, Source>();
  const register = (target: Zone['target']): Zone => {
    const id = zoneId(target);
    const zone = { id, target };
    zones.set(id, zone);
    return zone;
  };
  // Each unit by its root, so a drop or a preview finds it without a scan.
  const unitByRoot = new Map(
    blocks.flatMap((block) =>
      block.units.map((unit) => [unit.rootId, unit] as const),
    ),
  );
  // The selection's movable roots, in rail order: a drag of any of them
  // carries the rest. Pinned rows keep their own order and never join groups.
  const selectedRoots =
    isItemSelected === undefined
      ? []
      : blocks
          .flatMap((block) => [...block.units])
          .filter(
            (unit) =>
              unit.pinned !== true &&
              unit.hidden !== true &&
              canDragRow(unit.rootId) &&
              isItemSelected(unit.rootId),
          )
          .map((unit) => unit.rootId);
  const carriedBy = (active: Source | null): readonly string[] | null =>
    active?.kind === 'item' &&
    selectedRoots.length >= 2 &&
    selectedRoots.includes(active.id)
      ? selectedRoots
      : null;
  const moveItem = (itemId: string, drop: SidebarItemGroupDrop): void => {
    const carried = carriedBy({ kind: 'item', id: itemId });
    if (carried === null) {
      commands?.moveItem(itemId, drop);
      return;
    }
    // Owners apply a project's moves in order, so each row can anchor on the
    // one placed before it.
    for (const move of sidebarItemGroupMultiMoves(blocks, carried, drop))
      commands?.moveItem(move.itemId, move.drop);
  };
  const carriedCount = carriedBy(source)?.length ?? 0;
  const movingLabel =
    carriedCount > 0
      ? `${carriedCount} ${unitLabel.plural}`
      : unitLabel.singular;
  /**
   * The one drop rule for a group-list zone, which the collision function,
   * the group highlight and the drop all read: `null` where the source may
   * not land. Outside manual order a row dropped on its own group goes
   * nowhere, but the rest of its selection still joins that group.
   */
  const dropFor = (
    active: Exclude<Source, { kind: 'child' }>,
    target: SidebarItemGroupDropTarget,
  ): SidebarItemGroupDrop | null => {
    const carried = carriedBy(active);
    return (
      resolveSidebarItemGroupDrop(blocks, active, target, mode) ??
      (carried !== null && mode !== 'manual'
        ? (carried
            .map((id) =>
              resolveSidebarItemGroupDrop(
                blocks,
                { kind: 'item', id },
                target,
                mode,
              ),
            )
            .find((candidate) => candidate !== null) ?? null)
        : null)
    );
  };
  const groupOfZone = (
    active: Source | null,
    zone: Zone | undefined,
  ): string | null =>
    active && active.kind !== 'child' && zone && zone.target.kind !== 'child'
      ? (dropFor(active, zone.target)?.groupId ?? null)
      : null;
  const apply = (active: Source, target: Zone): void => {
    if (active.kind === 'child') {
      if (
        target.target.kind === 'child' &&
        target.target.rootId === active.rootId &&
        target.target.id !== active.id
      ) {
        const unit = unitByRoot.get(active.rootId);
        const siblings = unit?.itemIds.slice(1) ?? [];
        const remainder = siblings.filter((id) => id !== active.id);
        const targetIndex = remainder.indexOf(target.target.id);
        if (targetIndex < 0) return;
        const index = targetIndex + (target.target.half === 'after' ? 1 : 0);
        const destination = siblings[index];
        if (destination && destination !== active.id)
          onReorderChild?.(active.id, destination);
      }
      return;
    }
    const dropTarget = target.target;
    if (dropTarget.kind === 'child') return;
    const drop = dropFor(active, dropTarget);
    if (!drop) return;
    if (active.kind === 'item') moveItem(active.id, drop);
    else commands?.moveGroup(active.id, drop);
  };
  const keyboard = (
    active: Source,
    event: KeyboardEvent<HTMLDivElement>,
  ): void => {
    if (active.kind === 'child') {
      const block = blocks.find((block) =>
        block.units.some((unit) => unit.rootId === active.rootId),
      );
      const unit = block?.units.find((unit) => unit.rootId === active.rootId);
      const siblings =
        unit?.itemIds
          .slice(1)
          .filter((id) => block?.visibleItemIds.includes(id)) ?? [];
      if (event.key === 'Escape' && source) {
        event.preventDefault();
        event.stopPropagation();
        setSource(null);
        frames.reset();
        childTarget.current = null;
        return;
      }
      if (event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        if (source?.kind === 'child') {
          if (childTarget.current && childTarget.current !== active.id)
            onReorderChild?.(active.id, childTarget.current);
          setSource(null);
          frames.reset();
          childTarget.current = null;
        } else {
          setSource(active);
          childTarget.current = active.id;
        }
        return;
      }
      if (
        source?.kind === 'child' &&
        ['ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        event.preventDefault();
        event.stopPropagation();
        const target =
          siblings[
            siblings.indexOf(childTarget.current ?? active.id) +
              (event.key === 'ArrowUp' ? -1 : 1)
          ];
        if (target) {
          childTarget.current = target;
          const zone: Zone['target'] = {
            kind: 'child',
            id: target,
            rootId: active.rootId,
            half: event.key === 'ArrowUp' ? 'before' : 'after',
          };
          frames.set({ overId: zoneId(zone), groupId: null });
        }
      }
      return;
    }
    const next = stepSidebarItemGroupKeyboardDrag(
      blocks,
      active,
      mode,
      keyboardState.current,
      event.key,
    );
    if (!next.handled) return;
    event.preventDefault();
    event.stopPropagation();
    keyboardState.current = next.state;
    setSource(next.state ? active : null);
    const preview = next.state
      ? stepSidebarItemGroupKeyboardDrag(blocks, active, mode, next.state, ' ')
          .drop
      : null;
    setKeyboardDrop(preview);
    if (preview === null) frames.set({ overId: null, groupId: null });
    if (next.drop) {
      if (active.kind === 'item') moveItem(active.id, next.drop);
      else commands?.moveGroup(active.id, next.drop);
    }
  };
  // After the commit that rendered the slot's row, and again for a few
  // frames while a group that just mounted renders its rows through its own
  // list: the slot's zones are known only then. A row's edge draws the line,
  // so it wins over a block edge, and either over a group's inside.
  useLayoutEffect(() => {
    if (keyboardDrop === null || source === null || source.kind === 'child')
      return undefined;
    const view = rootRef.current?.ownerDocument.defaultView;
    let frame = 0;
    const resolve = (framesLeft: number): void => {
      const matching = [...zones.values()].filter(
        (candidate) =>
          candidate.target.kind !== 'child' &&
          (source.kind !== 'group' || candidate.target.kind === 'block') &&
          sameDrop(
            resolveSidebarItemGroupDrop(blocks, source, candidate.target, mode),
            keyboardDrop,
          ),
      );
      const zone =
        matching.find((candidate) => candidate.target.kind === 'row') ??
        matching.find((candidate) => candidate.target.kind === 'block') ??
        matching[0] ??
        null;
      frames.set({
        overId: zone?.id ?? null,
        groupId: groupOfZone(source, zone ?? undefined),
      });
      if (zone?.target.kind !== 'row' && framesLeft > 0 && view)
        frame = view.requestAnimationFrame(() => {
          resolve(framesLeft - 1);
        });
    };
    resolve(KEYBOARD_ZONE_FRAMES);
    return (): void => {
      view?.cancelAnimationFrame(frame);
    };
  });
  // The pinned copy that opened the editor, if any: its flow row is inert
  // while covered, so focus returns to the copy's menu button instead.
  const editorPinSurface = useRef<'pin-top' | 'pin-bottom' | null>(null);
  const edit = (id: string, itemId: string): void => {
    editorPinSurface.current = null;
    setEditorItemId(itemId);
    setEditorId(id);
  };
  // `edit` only calls state setters, so one registration per handle holds.
  useLayoutEffect(() => {
    if (!editorHandle) return undefined;
    editorHandle.current = (id, itemId, pinSurface): void => {
      editorPinSurface.current = pinSurface ?? null;
      setEditorItemId(itemId);
      setEditorId(id);
    };
    return (): void => {
      editorHandle.current = null;
    };
  }, [editorHandle]);
  // After every commit, so it wins over the flow row's ref callback.
  useLayoutEffect(() => {
    const surface = editorPinSurface.current;
    if (editorId === null || surface === null) return;
    const hosts = findSelectedPinHosts(rootRef.current);
    const trigger = (
      surface === 'pin-top' ? hosts?.topRow : hosts?.bottomRow
    )?.querySelector<HTMLElement>('button[aria-haspopup="menu"]');
    if (trigger) editorReturnFocusRef.current = trigger;
  });
  const editorGroup = groups.find((group) => group.id === editorId);
  const menuFor = (
    block: SidebarItemGroupBlock,
    id: string,
  ): WorktreeMenuItem[] =>
    commands === undefined
      ? []
      : codeSidebarItemGroupRowMenu(
          {
            blocks: menuBlocks ?? blocks,
            groups,
            mode,
            commands,
            unitLabel,
            isItemSelected,
            selectionCount,
            canDragRow,
            onError,
            onEdit: edit,
          },
          block,
          id,
        );
  const renderUnit = (
    block: SidebarItemGroupBlock,
    unit: SidebarItemGroupBlock['units'][number],
  ): ReactNode => {
    const shown = visibleByBlock.get(block.id);
    const visibleIds = unit.itemIds.filter((id) => shown?.has(id) === true);
    const childIds = visibleIds.filter((id) => id !== unit.rootId);
    const renderItem = (id: string): ReactNode => {
      const child = id !== unit.rootId;
      const active: Source = child
        ? { kind: 'child', id, rootId: unit.rootId }
        : { kind: 'item', id };
      if (!dragEnabled)
        return (
          <WorktreeSortableStateContext.Provider key={id} value={null}>
            <div
              className="relative min-w-0"
              ref={(element): void => {
                if (id !== editorItemId) return;
                focusRef.current =
                  element
                    ?.closest('[data-sidebar-item-group-id]')
                    ?.querySelector<HTMLElement>(
                      '[data-sidebar-item-group-header]',
                    ) ?? element;
                editorReturnFocusRef.current =
                  element?.querySelector<HTMLElement>(
                    'button[aria-haspopup="menu"]',
                  ) ?? element;
              }}
            >
              {renderRow(
                id,
                child ? [] : menuFor(block, id),
                child,
                child ? undefined : rowPositions.get(id),
              )}
            </div>
          </WorktreeSortableStateContext.Provider>
        );
      sources.set(`${active.kind}:${id}`, active);
      const before = register(
        child
          ? { kind: 'child', id, rootId: unit.rootId, half: 'before' }
          : { kind: 'row', rootId: id, half: 'before' },
      );
      const after = register(
        child
          ? { kind: 'child', id, rootId: unit.rootId, half: 'after' }
          : { kind: 'row', rootId: id, half: 'after' },
      );
      return (
        <DraggableItem
          key={id}
          source={active}
          editorAnchorRef={id === editorItemId ? focusRef : undefined}
          editorReturnFocusRef={
            id === editorItemId ? editorReturnFocusRef : undefined
          }
          disabled={
            !canDragRow(id) || (child && (mode !== 'manual' || !onReorderChild))
          }
          moving={source?.kind === active.kind && source.id === active.id}
          carried={
            !child &&
            source?.id !== id &&
            carriedBy(source)?.includes(id) === true
          }
          onKeyboard={keyboard}
        >
          {child && (
            <SidebarNestingRail
              first={id === childIds[0]}
              last={id === childIds[childIds.length - 1]}
              bridgeGap={stackGap}
              rounded={false}
              data-testid="worktree-nesting-rail"
            />
          )}
          {renderRow(
            id,
            child ? [] : menuFor(block, id),
            child,
            child ? undefined : rowPositions.get(id),
          )}
          <DropZone
            zone={before}
            position="before"
            active={rowDrop && canDragRow(id)}
          />
          <DropZone
            zone={after}
            position="after"
            active={rowDrop && canDragRow(id)}
          />
        </DraggableItem>
      );
    };
    return (
      <div key={unit.rootId} className="flex flex-col gap-px">
        {visibleIds.includes(unit.rootId) && renderItem(unit.rootId)}
        {childIds.length > 0 && (
          <div
            className={stackGap ? 'flex flex-col gap-px' : undefined}
            data-testid="worktree-branch-group-children"
            data-parent-worktree-id={unit.rootId}
          >
            {childIds.map(renderItem)}
          </div>
        )}
      </div>
    );
  };
  /**
   * Block edges. A row drag gets thin edges just outside a group; a group drag
   * splits every block in half so its upper half drops before it, lower after.
   */
  const edgeZones = (block: SidebarItemGroupBlock): ReactNode =>
    (['before', 'after'] as const).map((edge) => {
      const target: SidebarItemGroupDropTarget = {
        kind: 'block',
        blockId: block.id,
        edge,
      };
      const zone = register(target);
      if (
        !dragEnabled ||
        (!block.group && !groupDrag) ||
        (block.units.length === 0 && !groupDrag)
      )
        return null;
      return (
        <span
          key={edge}
          className={`absolute inset-x-0 ${groupDrag ? 'inset-y-0' : edge === 'before' ? '-top-1 h-2' : '-bottom-1 h-2'}`}
        >
          <DropZone
            zone={zone}
            position={edge}
            active={
              source?.kind === 'group'
                ? resolveSidebarItemGroupDrop(blocks, source, target, mode) !==
                  null
                : source !== null
            }
          />
        </span>
      );
    });
  // A windowed list renders its blocks through one path at any length, so
  // nothing remounts as it grows past 30 rows; above that it renders only
  // the blocks near the viewport (CAN-8077). Each row gets its place among
  // every top-level row, wherever its block is. An expanded group renders
  // every one of its rows.
  // Worked out once a render: the windowed list asks for each rendered unit.
  const visibleByBlock = new Map(
    blocks.map((block) => [block.id, new Set(block.visibleItemIds)] as const),
  );
  const rootIds = blocks.flatMap((block) =>
    block.units
      .filter((unit) => visibleByBlock.get(block.id)?.has(unit.rootId) === true)
      .map((unit) => unit.rootId),
  );
  const rowPositions = new Map<string, SidebarRowListPosition>();
  if (windowRows)
    rootIds.forEach((id, index) => {
      rowPositions.set(id, { setSize: rootIds.length, posInSet: index + 1 });
    });
  // The units a block shows: any with a visible row.
  // A group collapsing from its stuck header scrolls the header back to
  // where it was clicked, in a layout effect of the commit that collapses
  // it: the block stays rendered for that commit, wherever its head now is.
  const expandedLastCommit = useRef<ReadonlySet<string>>(new Set());
  const justCollapsed = new Set(
    blocks
      .filter(
        (block) =>
          block.group?.collapsed === true &&
          expandedLastCommit.current.has(block.id),
      )
      .map((block) => block.id),
  );
  useLayoutEffect(() => {
    expandedLastCommit.current = new Set(
      blocks
        .filter((block) => block.group !== undefined && !block.group.collapsed)
        .map((block) => block.id),
    );
  });
  const shownByBlock = new Map(
    blocks.map((block) => {
      const visible = visibleByBlock.get(block.id);
      return [
        block.id,
        block.units.filter((unit) =>
          unit.itemIds.some((id) => visible?.has(id) === true),
        ),
      ] as const;
    }),
  );
  const shownUnits = (
    block: SidebarItemGroupBlock,
  ): SidebarItemGroupBlock['units'] => shownByBlock.get(block.id) ?? [];
  // One block: a group with its rows, or a run of ungrouped rows. A windowed
  // list passes the rows it renders as `content`.
  const renderBlock = (
    block: SidebarItemGroupBlock,
    content?: ReactNode,
  ): ReactNode => {
    const rows = (
      <>
        {content ?? block.units.map((unit) => renderUnit(block, unit))}
        {block.group && !block.group.collapsed && block.units.length === 0 && (
          <div
            className={`py-1 ${SIDEBAR_ROW_TEXT_INSET_CLASSNAME} pr-2 text-s fg-quaternary`}
            data-testid="sidebar-item-group-empty"
          >
            {block.allMembersPinned
              ? `All ${unitLabel.plural} pinned`
              : 'Nothing in this group'}
          </div>
        )}
      </>
    );
    const children =
      itemGap === 'none' || content !== undefined ? (
        rows
      ) : (
        <div
          className={`flex flex-col ${SIDEBAR_ROW_GAP_CLASS_NAMES[itemGap]}`}
        >
          {rows}
        </div>
      );
    if (!block.group)
      return (
        <div key={block.id} className="relative">
          {children}
          {edgeZones(block)}
        </div>
      );
    sources.set(`group:${block.id}`, { kind: 'group', id: block.id });
    const inside = register({
      kind: 'collapsed-group',
      groupId: block.id,
      third: 'inside',
    });
    // Every drop that lands in a group highlights the whole group in its color.
    return (
      <GroupDropHighlight key={block.id} block={block}>
        <GroupContainer
          block={block}
          groups={groups}
          unitLabel={unitLabel}
          commands={commands}
          onReadOnlyToggle={toggleReadOnly}
          onRetainedToggle={onRetainedGroupToggle}
          onEditorChange={editorChangeFor(block.id)}
          onCreate={onCreate}
          canCreate={canCreate}
          onKeyboard={keyboard}
          mode={mode}
          status={renderStatus(block)}
        >
          {children}
        </GroupContainer>
        {dragEnabled && (
          // The header and any space between rows add to the group's end;
          // only the thin edges outside it place a row beside the group.
          <DropZone zone={inside} position="inside" active={rowDrop} />
        )}
        {edgeZones(block)}
      </GroupDropHighlight>
    );
  };
  /**
   * Whether a zone takes a drop from this source; the one gate on every zone,
   * which stay registered between drags. A group lands only beside whole
   * blocks, a row only where its own move is allowed.
   */
  const accepts = (active: Source | undefined, zone: Zone): boolean => {
    if (active === undefined) return false;
    const target = zone.target;
    if (target.kind === 'block')
      return active.kind === 'child'
        ? false
        : resolveSidebarItemGroupDrop(blocks, active, target, mode) !== null;
    if (active.kind === 'group') return false;
    if (target.kind === 'row') return canDragRow(target.rootId);
    if (target.kind === 'child') return canDragRow(target.id);
    return true;
  };
  const collisionDetection: CollisionDetection = (args) => {
    const active = sources.get(String(args.active.id));
    return pointerWithin({
      ...args,
      droppableContainers: args.droppableContainers.filter((container) => {
        const zone = zones.get(String(container.id));
        return zone !== undefined && accepts(active, zone);
      }),
    });
  };
  const groupName = (blockId: string): string => {
    const name = blocks.find((block) => block.id === blockId)?.group?.name;
    return name ? `the group ${name}` : 'the ungrouped rows';
  };
  const rowName = (id: string): string =>
    labelFor?.(id) ?? `the ${unitLabel.singular}`;
  // What a screen reader hears for a dragged source or a zone: names only.
  const spoken = (id: string): string | undefined => {
    const active = sources.get(id);
    if (active)
      return active.kind === 'group'
        ? groupName(active.id)
        : rowName(active.id);
    const target = zones.get(id)?.target;
    if (target === undefined) return undefined;
    switch (target.kind) {
      case 'row':
        return `the place ${target.half} ${rowName(target.rootId)}`;
      case 'child':
        return `the place ${target.half} ${rowName(target.id)}`;
      case 'collapsed-group':
        return groupName(target.groupId);
      case 'block':
        return `the place ${target.edge} ${groupName(target.blockId)}`;
    }
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      autoScroll={SIDEBAR_DRAG_AUTO_SCROLL}
      accessibility={{
        announcements: sidebarDragAnnouncements(spoken),
        screenReaderInstructions: SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
      }}
      onDragStart={({ active }): void => {
        // A keyboard move is ours, not dnd-kit's, so a pointer drag can start
        // during one: it takes over, and the keyboard move's slot goes.
        keyboardState.current = null;
        setKeyboardDrop(null);
        frames.reset();
        setSource(sources.get(String(active.id)) ?? null);
      }}
      onDragOver={({ active, over }): void => {
        const zone = over ? zones.get(String(over.id)) : undefined;
        frames.set({
          overId: zone?.id ?? null,
          groupId: groupOfZone(sources.get(String(active.id)) ?? null, zone),
        });
      }}
      onDragCancel={(): void => {
        setSource(null);
        frames.reset();
        setKeyboardDrop(null);
      }}
      onDragEnd={({ over }): void => {
        const zone = over ? zones.get(String(over.id)) : undefined;
        if (source && zone) apply(source, zone);
        setSource(null);
        frames.reset();
        setKeyboardDrop(null);
      }}
    >
      <DragFrameContext.Provider value={frames}>
        <div
          ref={rootRef}
          className={`flex min-w-0 flex-col ${SIDEBAR_ROW_GAP_CLASS_NAMES[rowGap]}`}
          data-testid="sidebar-code-item-groups"
        >
          {windowRows ? (
            <SidebarGroupedRowsList
              blocks={blocks.map((block) => ({
                key: block.id,
                header: block.group !== undefined,
                unitKeys: shownUnits(block).map((unit) => unit.rootId),
              }))}
              renderAll={!atRest}
              keepRenderedKeys={[
                ...blocks
                  .filter(
                    (block) =>
                      block.id === editorId ||
                      editingGroupIds.has(block.id) ||
                      block.id === keyboardDrop?.groupId ||
                      (source?.kind === 'group' && block.id === source.id) ||
                      justCollapsed.has(block.id),
                  )
                  .map((block) => block.id),
                // A kept row's unit, or its block when the row is hidden in a
                // collapsed group (a keyboard move's slot beside it).
                ...blocks.flatMap((block) => {
                  const shown = shownUnits(block);
                  return block.units
                    .filter((unit) =>
                      unit.itemIds.some((id) => keptItemIds.has(id)),
                    )
                    .map((unit) =>
                      shown.includes(unit) ? unit.rootId : block.id,
                    );
                }),
              ]}
              rowGap={rowGap}
              itemGap={itemGap}
              renderBlock={(index, content): ReactNode => {
                const block = blocks[index];
                return block === undefined ? null : renderBlock(block, content);
              }}
              renderUnit={(blockIndex, unitIndex): ReactNode => {
                const block = blocks[blockIndex];
                const unit = block && shownUnits(block)[unitIndex];
                return block && unit ? renderUnit(block, unit) : null;
              }}
            />
          ) : (
            <SidebarRowsList
              role="presentation"
              rowKeys={blocks.map((block) => block.id)}
              windowed={false}
              keepRenderedKeys={[]}
              rowGap={rowGap}
              renderRow={(index): ReactNode => {
                const block = blocks[index];
                return block === undefined ? null : renderBlock(block);
              }}
            />
          )}
          <div className="sr-only" role="status" aria-live="polite">
            {source
              ? `Moving ${source.kind === 'group' ? groupName(source.id) : carriedCount > 0 ? movingLabel : rowName(source.id)}. Use arrows to choose a destination, Space to drop, Escape to cancel.`
              : ''}
          </div>
          {commands?.update && editorGroup && (
            <SidebarItemGroupEditor
              onEditorChange={onEditorChange}
              group={editorGroup}
              groups={groups}
              key={editorGroup.id}
              anchorRef={focusRef}
              returnFocusRef={editorReturnFocusRef}
              onClose={(): void =>
                setEditorId((current) =>
                  current === editorGroup.id ? null : current,
                )
              }
              onSave={(patch) => commands.update?.(editorGroup.id, patch)}
            />
          )}
        </div>
      </DragFrameContext.Provider>
      {source &&
        createPortal(
          <DragOverlay style={{ pointerEvents: 'none' }}>
            <SidebarDragPreview
              variant="group"
              className="w-64"
              data-testid="sidebar-item-group-drag-overlay"
            >
              {source.kind === 'group'
                ? blocks
                    .filter((block) => block.id === source.id)
                    .map((block) => (
                      <GroupDragPreview
                        key={block.id}
                        block={block}
                        unitLabel={unitLabel}
                        renderPreview={renderPreview}
                      />
                    ))
                : source.kind === 'item'
                  ? (carriedBy(source) ?? [source.id])
                      .slice(0, CARRIED_PREVIEW_LIMIT)
                      .flatMap(
                        (rootId) => unitByRoot.get(rootId)?.itemIds ?? [rootId],
                      )
                      .map((id) => <div key={id}>{renderPreview(id)}</div>)
                  : renderPreview(source.id)}
              {carriedCount > CARRIED_PREVIEW_LIMIT && (
                <div
                  className={`py-1 ${SIDEBAR_ROW_TEXT_INSET_CLASSNAME} pr-2 text-s fg-tertiary`}
                  data-testid="sidebar-item-group-drag-overlay-more"
                >
                  {`+${carriedCount - CARRIED_PREVIEW_LIMIT} more`}
                </div>
              )}
            </SidebarDragPreview>
          </DragOverlay>,
          document.body,
        )}
    </DndContext>
  );
}
