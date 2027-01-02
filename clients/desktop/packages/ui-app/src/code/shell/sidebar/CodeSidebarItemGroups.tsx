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
  useMemo,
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

const DragFrameContext = createContext<SidebarDragFrameStore | null>(null);

const KEYBOARD_ZONE_FRAMES = 3;

const CARRIED_PREVIEW_LIMIT = 3;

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
  moving: boolean;
  carried?: boolean;
  children: ReactNode;
  onKeyboard: (source: Source, event: KeyboardEvent<HTMLDivElement>) => void;
}): JSX.Element {
  const drag = useDraggable({ id: `${source.kind}:${source.id}`, disabled });
  const clickGuard = usePostDragClickGuard(drag.isDragging);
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
  const { attributes, listeners, isDragging } = drag;
  const sortableState = useMemo(
    () => ({
      attributes: {
        ...attributes,
        'aria-roledescription': 'sortable',
        'aria-pressed': isDragging || moving ? true : undefined,
      },
      listeners,
      isDragging,
    }),
    [attributes, listeners, isDragging, moving],
  );
  return (
    <WorktreeSortableStateContext.Provider value={sortableState}>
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

export interface CodeSidebarItemGroupEditorHandle {
  current:
    | ((
        groupId: string,
        itemId: string,
        pinSurface?: 'pin-top' | 'pin-bottom',
      ) => void)
    | null;
}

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
  const { create, update } = commands;
  const navIndex = (id: string): number => {
    const index = blocks.findIndex((block) => block.group?.id === id);
    return index < 0 ? blocks.length : index;
  };
  const navGroups = [...groups].sort(
    (left, right) => navIndex(left.id) - navIndex(right.id),
  );
  if (isItemSelected?.(id) === true && (selectionCount ?? 0) >= 2) {
    const selectedUnits = blocks.flatMap((block) =>
      block.units
        .filter((unit) => isItemSelected(unit.rootId))
        .map((unit) => ({ unit, block })),
    );
    if (selectedUnits.length !== selectionCount) return [];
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
  labelFor?: (id: string) => string | undefined;
  localCollapse?: {
    readonly value: SidebarItemGroupLocalCollapse;
    readonly onChange: (next: SidebarItemGroupLocalCollapse) => void;
  };
  onRetainedGroupToggle?: (groupId: string) => void;
  onEditorChange?: (groupId: string | null) => void;
  dragEnabled?: boolean;
  rowGap?: SidebarListRowGap;
  itemGap?: SidebarListRowGap;
  unitLabel?: SidebarItemGroupUnitLabel;
  blocks: readonly SidebarItemGroupBlock[];
  menuBlocks?: readonly SidebarItemGroupBlock[];
  selectedItemId?: string;
  groups: readonly GroupData[];
  mode: SidebarSortMode;
  commands?: CodeSidebarItemGroupCommands;
  editorHandle?: CodeSidebarItemGroupEditorHandle;
  renderRow: (
    id: string,
    menu: WorktreeMenuItem[],
    nested: boolean,
    position?: SidebarRowListPosition,
  ) => ReactNode;
  renderPreview: (id: string) => ReactNode;
  keepRenderedItemIds?: readonly string[];
  windowRows?: boolean;
  atRest?: boolean;
  onCreate: (groupId: string) => void;
  canCreate?: boolean;
  onReorderChild?: (activeId: string, overId: string) => void;
  onError: (error: unknown) => void;
  canDragRow: (id: string) => boolean;
  isItemSelected?: (id: string) => boolean;
  selectionCount?: number;
  renderStatus: (block: SidebarItemGroupBlock) => ReactNode;
}): JSX.Element {
  const [ownCollapse, setOwnCollapse] = useState<SidebarItemGroupLocalCollapse>(
    new Map(),
  );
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
  const stackGap = itemGap !== 'none';
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusRef = useRef<HTMLElement | null>(null);
  const editorReturnFocusRef = useRef<HTMLElement | null>(null);
  const [editorId, setEditorId] = useState<string | null>(null);
  const [editorItemId, setEditorItemId] = useState<string | null>(null);
  useEffect(() => {
    if (editorId === null && editorItemId !== null) setEditorItemId(null);
  }, [editorId, editorItemId]);
  const [editingGroupIds, setEditingGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onEditorChangeRef = useRef(onEditorChange);
  onEditorChangeRef.current = onEditorChange;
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
  const [frames] = useState(createSidebarDragFrameStore);
  const [keyboardDrop, setKeyboardDrop] = useState<SidebarItemGroupDrop | null>(
    null,
  );
  if (source !== null && source.kind !== 'group') keptItemIds.add(source.id);
  const keyboardAnchorId = keyboardDrop?.before ?? keyboardDrop?.after;
  if (keyboardAnchorId !== undefined) keptItemIds.add(keyboardAnchorId);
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
  const sensors = useSidebarDragSensors(false);
  const zones = new Map<string, Zone>();
  const sources = new Map<string, Source>();
  const register = (target: Zone['target']): Zone => {
    const id = zoneId(target);
    const zone = { id, target };
    zones.set(id, zone);
    return zone;
  };
  const unitByRoot = new Map(
    blocks.flatMap((block) =>
      block.units.map((unit) => [unit.rootId, unit] as const),
    ),
  );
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
    for (const move of sidebarItemGroupMultiMoves(blocks, carried, drop))
      commands?.moveItem(move.itemId, move.drop);
  };
  const carriedCount = carriedBy(source)?.length ?? 0;
  const movingLabel =
    carriedCount > 0
      ? `${carriedCount} ${unitLabel.plural}`
      : unitLabel.singular;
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
  const editorPinSurface = useRef<'pin-top' | 'pin-bottom' | null>(null);
  const edit = (id: string, itemId: string): void => {
    editorPinSurface.current = null;
    setEditorItemId(itemId);
    setEditorId(id);
  };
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
          <DropZone zone={inside} position="inside" active={rowDrop} />
        )}
        {edgeZones(block)}
      </GroupDropHighlight>
    );
  };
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
