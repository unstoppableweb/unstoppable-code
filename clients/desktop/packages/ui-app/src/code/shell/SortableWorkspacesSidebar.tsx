'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { WorkspaceIconSlot } from '@canopy/ui-shared/components';
import {
  createContext,
  useContext,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragOverEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  type SortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { createPortal } from 'react-dom';
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  SidebarDragPreview,
  SidebarDropLine,
  WorkspaceSectionHeader,
  WorktreeRowDragCursorProvider,
} from '@canopy/ui-shared/components';
import {
  WorkspacesSidebarSections,
  type WorkspacesSidebarSectionsProps,
  type WorkspaceDndWrapperContext,
  type WorkspaceSectionSlotContext,
  type WorktreeDndWrapperContext,
  type WorktreeRowSlotContext,
} from './WorkspacesSidebarSections';
import { partitionWorkspaces } from './workspace-sections-model';
import {
  WorkspaceDropIndicatorContext,
  WorkspaceSortableStateContext,
  WorktreeSortableStateContext,
} from './sortable-state-context';
import { sidebarRowLabel, worktreesForWorkspace } from './worktree-status';
import { workspaceColor, workspaceKind } from './sidebar-model';
import {
  createSidebarDragFrameStore,
  restrictToVerticalAxis,
  sidebarDragAnnouncements,
  SIDEBAR_DRAG_AUTO_SCROLL,
  SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
  useSidebarDragFrame,
  useSidebarDragSensors,
  usePostDragClickGuard,
  type SidebarDragFrameStore,
} from './sidebar-drag';

type DndSlot =
  | 'renderWorkspaceDragHandle'
  | 'renderWorktreeDragHandle'
  | 'wrapWorkspaceSection'
  | 'wrapWorktreeList'
  | 'wrapWorktreeRow';

export interface SortableWorkspacesSidebarProps extends Omit<
  WorkspacesSidebarSectionsProps,
  DndSlot
> {
  readonly onReorderWorkspace?: (activeId: string, overId: string) => void;
  readonly onReorderWorktree?: (
    workspaceId: string,
    activeId: string,
    overId: string,
  ) => void;
  readonly renderWorkspaceDragHandleContent?: (
    context: WorkspaceSectionSlotContext,
  ) => ReactNode;
}

const SORTABLE_SIDEBAR_COLLISION_DETECTION = closestCenter;

/** The worktree list's drag frame, read by each row's drop line. */
const WorktreeDropIndicatorContext =
  createContext<SidebarDragFrameStore | null>(null);

export function resolveSortableDrop(
  activeId: string,
  overId: string | null,
  itemIds: ReadonlySet<string>,
  containerByItemId?: ReadonlyMap<string, string>,
): readonly [activeId: string, overId: string] | null {
  if (
    overId === null ||
    activeId === overId ||
    !itemIds.has(activeId) ||
    !itemIds.has(overId)
  ) {
    return null;
  }
  if (
    containerByItemId &&
    containerByItemId.get(activeId) !== containerByItemId.get(overId)
  ) {
    return null;
  }
  return [activeId, overId];
}

function sortableStyle(
  transform: ReturnType<typeof useSortable>['transform'],
  transition: ReturnType<typeof useSortable>['transition'],
): CSSProperties {
  return {
    transform: CSS.Transform.toString(transform),
    transition,
  };
}

/**
 * Rows hold still while one is dragged, as on the desktop rail: the drop
 * line previews the landing edge instead of the list reflowing. A reflowing
 * list moved the row under the pointer, which is what the line marks.
 */
const staticListSortingStrategy: SortingStrategy = () => null;

function isWorkspaceLabelDragActivator(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target
      .closest('[data-workspace-drag-activator]')
      ?.getAttribute('data-workspace-drag-activator') === 'label'
  );
}

function SortableWorkspaceSection({
  context,
  children,
}: {
  readonly context: WorkspaceDndWrapperContext;
  readonly children: ReactNode;
}): JSX.Element {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: context.workspace.localId });
  // The header's name button doubles as a drag activator, as on desktop: a
  // press that travels past the sensor's distance threshold reorders the
  // workspace, while a plain click still toggles the section. dnd-kit only
  // listens on the handle, so the wrapper forwards the label's pointer-down.
  const clickGuard = usePostDragClickGuard(isDragging);
  const forwardLabelPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    // Touch stays with the long-press sensor, as on worktree rows, so a
    // scroll that starts on a name never begins a reorder.
    if (event.pointerType === 'touch') return;
    if (!isWorkspaceLabelDragActivator(event.target)) return;
    listeners?.onPointerDown?.(event);
  };
  return (
    <WorkspaceSortableStateContext.Provider
      value={{ attributes, listeners, isDragging }}
    >
      <div
        ref={setNodeRef}
        role="listitem"
        style={sortableStyle(transform, transition)}
        data-workspace-sortable-wrapper={context.workspace.localId}
        data-dragging={isDragging || undefined}
        className={isDragging ? 'min-w-0 opacity-50' : 'min-w-0'}
        onPointerDownCapture={clickGuard.onPointerDownCapture}
        onPointerDown={forwardLabelPointerDown}
        onClickCapture={clickGuard.onClickCapture}
        onKeyDownCapture={clickGuard.onKeyDownCapture}
      >
        {children}
      </div>
    </WorkspaceSortableStateContext.Provider>
  );
}

function SortableWorktreeRow({
  context,
  children,
}: {
  readonly context: WorktreeRowSlotContext;
  readonly children: ReactNode;
}): JSX.Element {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: context.worktree.localId });
  const isInteractiveTarget = (target: HTMLElement): boolean =>
    target.closest(
      'button, input, textarea, select, a, [contenteditable="true"], [tabindex]:not([data-sidebar-variant]), [role="button"]',
    ) !== null;
  const handlePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    if (
      event.pointerType === 'touch' ||
      !(event.target instanceof HTMLElement) ||
      isInteractiveTarget(event.target)
    ) {
      return;
    }
    listeners?.onPointerDown?.(event);
  };
  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>): void => {
    if (
      !(event.target instanceof HTMLElement) ||
      isInteractiveTarget(event.target)
    ) {
      return;
    }
    listeners?.onTouchStart?.(event);
  };
  return (
    <WorktreeSortableStateContext.Provider
      value={{ attributes, listeners, isDragging }}
    >
      <div
        ref={setNodeRef}
        role="listitem"
        style={sortableStyle(transform, transition)}
        data-worktree-sortable-wrapper={context.worktree.localId}
        data-dragging={isDragging || undefined}
        onPointerDown={handlePointerDown}
        onTouchStart={handleTouchStart}
        className={`relative min-w-0 select-none ${isDragging ? 'touch-none opacity-60' : 'touch-pan-y pointer-fine:touch-none'}`}
      >
        <WorktreeDropLine worktreeLocalId={context.worktree.localId} />
        <WorktreeRowDragCursorProvider isDragging={isDragging}>
          {children}
        </WorktreeRowDragCursorProvider>
      </div>
    </WorktreeSortableStateContext.Provider>
  );
}

/** Only this line re-renders as a drag moves over its row. */
function WorktreeDropLine({
  worktreeLocalId,
}: {
  readonly worktreeLocalId: string;
}): JSX.Element | null {
  const frames = useContext(WorktreeDropIndicatorContext);
  const position = useSidebarDragFrame(frames, (frame) =>
    frame.overId === worktreeLocalId ? frame.position : null,
  );
  if (position === null) return null;
  return (
    <SidebarDropLine
      variant="worktree"
      position={position}
      data-testid="worktree-drop-indicator"
      data-drop-position={position}
    />
  );
}

/** The dragged row's floating copy; subscribes to the dragged id alone. */
function WorktreeDragPreview({
  frames,
  renderDragPreview,
}: {
  readonly frames: SidebarDragFrameStore;
  readonly renderDragPreview: (worktreeLocalId: string) => ReactNode;
}): JSX.Element | null {
  const activeId = useSidebarDragFrame(frames, (frame) => frame.activeId);
  return activeId ? (
    <SidebarDragPreview
      aria-hidden="true"
      className="translate-x-1"
      data-testid="worktree-drag-overlay"
    >
      {renderDragPreview(activeId)}
    </SidebarDragPreview>
  ) : null;
}

function WorkspaceDragHandle({
  context,
  children,
}: {
  readonly context: WorkspaceSectionSlotContext;
  readonly children: ReactNode;
}): JSX.Element {
  const sortable = useContext(WorkspaceSortableStateContext);
  return (
    <ControlButton
      aria-label={`Reorder ${context.workspace.name}`}
      aria-roledescription="sortable"
      // The icon reads as the workspace glyph, not a grip: desktop keeps the
      // default cursor on both activators and lets the drag itself signal.
      presentation="sidebar-project-reorder"
      data-workspace-drag-activator="icon"
      // No click swallowing here: a pointer click that never became a drag
      // must bubble to the header's row-background handler, which is what
      // makes the hover-revealed chevron toggle collapse (desktop's rule).
      // A post-drag click is already suppressed by the sortable header's
      // click-capture, and keyboard activation is filtered by the header.
      {...sortable?.attributes}
      {...sortable?.listeners}
    >
      {children}
    </ControlButton>
  );
}

function WorktreeDragHandle({
  context,
  children,
}: {
  readonly context: WorktreeRowSlotContext;
  readonly children: ReactNode;
}): JSX.Element {
  const sortable = useContext(WorktreeSortableStateContext);
  return (
    <ControlButton
      // "Move", not "Reorder": desktop names only its workspace handles
      // "Reorder …", and its automation finds a workspace's handle by that
      // prefix inside the workspace root — where these rows also live.
      aria-label={`Move ${sidebarRowLabel(context.workspace, context.worktree)}`}
      aria-roledescription="sortable"
      presentation="sidebar-worktree-reorder"
      onClick={(event) => event.stopPropagation()}
      {...sortable?.attributes}
      {...sortable?.listeners}
    >
      {children}
    </ControlButton>
  );
}

function WorktreeSortableContext({
  context,
  onReorder,
  children,
}: {
  readonly context: WorktreeDndWrapperContext;
  readonly onReorder: (
    workspaceId: string,
    activeId: string,
    overId: string,
  ) => void;
  readonly children: ReactNode;
}): JSX.Element {
  const sensors = useSidebarDragSensors(true);
  // The drag's frame lives outside React state, so a frame re-renders the
  // drop line and the preview, not this list.
  const [frames] = useState(createSidebarDragFrameStore);
  // Only rows whose own capabilities allow reordering are registered, so a
  // non-reorderable row in a mixed list is neither draggable nor a drop target.
  const itemIds = [...context.sortableWorktreeIds];
  const itemIdSet = new Set(itemIds);
  const containerOf = context.containerByWorktreeId;
  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    frames.reset();
    const activeId = String(active.id);
    const overId = over ? String(over.id) : null;
    const intent = resolveSortableDrop(
      activeId,
      overId,
      itemIdSet,
      containerOf,
    );
    if (intent) onReorder(context.workspace.localId, ...intent);
  };
  const handleDragOver = ({ active, over }: DragOverEvent): void => {
    const activeId = String(active.id);
    const overId = over ? String(over.id) : null;
    if (
      !overId ||
      !resolveSortableDrop(activeId, overId, itemIdSet, containerOf)
    ) {
      frames.set({ overId: null, position: null });
      return;
    }
    const ids =
      containerOf === undefined
        ? itemIds
        : itemIds.filter(
            (id) => containerOf.get(id) === containerOf.get(activeId),
          );
    frames.set({
      overId,
      position:
        ids.indexOf(activeId) < ids.indexOf(overId) ? 'after' : 'before',
    });
  };
  const labels = new Map(
    context.worktrees.map((worktree) => [
      worktree.localId,
      sidebarRowLabel(context.workspace, worktree),
    ]),
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={SORTABLE_SIDEBAR_COLLISION_DETECTION}
      autoScroll={SIDEBAR_DRAG_AUTO_SCROLL}
      accessibility={{
        announcements: sidebarDragAnnouncements((id) => labels.get(id)),
        screenReaderInstructions: SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
      }}
      onDragStart={({ active }): void =>
        frames.set({ activeId: String(active.id) })
      }
      modifiers={[restrictToVerticalAxis]}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={(): void => frames.reset()}
    >
      {/* Portaled like the workspace preview, so the copy escapes the rail's
          hard-clipped rows wrapper; the in-flow row only dims. */}
      {typeof document === 'undefined' || !context.renderDragPreview
        ? null
        : createPortal(
            <DragOverlay dropAnimation={null}>
              <WorktreeDragPreview
                frames={frames}
                renderDragPreview={context.renderDragPreview}
              />
            </DragOverlay>,
            document.body,
          )}
      <SortableContext items={itemIds} strategy={staticListSortingStrategy}>
        <WorktreeDropIndicatorContext.Provider value={frames}>
          {children}
        </WorktreeDropIndicatorContext.Provider>
      </SortableContext>
    </DndContext>
  );
}

/** The dragged project's floating header; subscribes to the dragged id alone. */
function WorkspaceDragPreview({
  frames,
  state,
  isWorkspacePinned,
  renderWorkspaceDragHandleContent,
}: {
  readonly frames: SidebarDragFrameStore;
  readonly state: SortableWorkspacesSidebarProps['state'];
  readonly isWorkspacePinned: SortableWorkspacesSidebarProps['isWorkspacePinned'];
  readonly renderWorkspaceDragHandleContent: SortableWorkspacesSidebarProps['renderWorkspaceDragHandleContent'];
}): JSX.Element | null {
  const activeWorkspaceId = useSidebarDragFrame(
    frames,
    (frame) => frame.activeId,
  );
  const activeWorkspace =
    activeWorkspaceId === null
      ? undefined
      : state.workspaces.find(
          (workspace) => workspace.localId === activeWorkspaceId,
        );
  return activeWorkspace ? (
    <SidebarDragPreview
      aria-hidden="true"
      variant="workspace"
      className="translate-x-1"
      data-sidebar-workspace-drag-overlay-id={activeWorkspace.localId}
      data-testid="workspace-drag-overlay"
    >
      <WorkspaceSectionHeader
        name={activeWorkspace.name}
        workspaceId={activeWorkspace.localId}
        avatarUrl={activeWorkspace.avatarUrl}
        colorHex={activeWorkspace.temporary ? undefined : activeWorkspace.color}
        fallbackColorHex={workspaceColor(activeWorkspace)}
        workspaceType={workspaceKind(activeWorkspace)}
        temporary={activeWorkspace.temporary === true}
        worktreeCount={
          worktreesForWorkspace(state, activeWorkspace.localId).length
        }
        pinnedToTop={isWorkspacePinned?.(activeWorkspace.localId) === true}
        textScale="sidebar"
        // A fifth copy of the header while dragging; suffix its fixed
        // ids so the bare ones still resolve to the in-flow header.
        testIdSuffix="-drag-overlay"
        collapsed={activeWorkspace.collapsed === true}
        canToggleCollapse={false}
        disableDrag
        showCollapseChevron={false}
        onToggleCollapse={(): void => undefined}
        dragHandleSlot={
          <WorkspaceIconSlot>
            {renderWorkspaceDragHandleContent?.({
              workspace: activeWorkspace,
              selected: false,
              hidden: false,
              sortable: true,
              collapsed: activeWorkspace.collapsed === true,
              testIdSuffix: '-drag-overlay',
            })}
          </WorkspaceIconSlot>
        }
      />
    </SidebarDragPreview>
  ) : null;
}

function EnabledSortableWorkspacesSidebar({
  onReorderWorkspace,
  onReorderWorktree,
  renderWorkspaceDragHandleContent,
  ...sectionsProps
}: SortableWorkspacesSidebarProps & {
  readonly onReorderWorkspace: (activeId: string, overId: string) => void;
  readonly onReorderWorktree: (
    workspaceId: string,
    activeId: string,
    overId: string,
  ) => void;
}): JSX.Element | null {
  const sensors = useSidebarDragSensors(true);
  // A drag's frame (the dragged project, the line under the pointer) lives
  // outside React state: a frame re-renders the line and the preview, never
  // this list and every section in it.
  const [frames] = useState(createSidebarDragFrameStore);
  // Mounting this wrapper IS a host's opt-in to reordering, so without a
  // per-row resolver the flat capability is raised to match (unchanged
  // behavior). A host that supplies `capabilitiesFor` is the authority on
  // which rows reorder, and raising the fallback there would widen its answer.
  const hasRowResolver = sectionsProps.capabilitiesFor !== undefined;
  const fallbackCapabilities = hasRowResolver
    ? sectionsProps.capabilities
    : {
        ...sectionsProps.capabilities,
        workspaceReordering: true,
        worktreeReordering: true,
      };
  const resolveCapabilities = (localId: string): CanopyCapabilities =>
    sectionsProps.capabilitiesFor?.(localId) ?? fallbackCapabilities;
  const itemIds = partitionWorkspaces(
    sectionsProps.state.workspaces,
    sectionsProps.state.worktrees,
    {
      includeFlat: sectionsProps.renderCoworkWorkspace !== undefined,
      visibleWorkspaceIds: sectionsProps.visibleWorkspaceIds,
      context: sectionsProps.context,
      linkedPersonalWorkspaceIds: sectionsProps.linkedPersonalWorkspaceIds,
      standaloneChats: sectionsProps.state.standaloneChats,
    },
  )
    .visible.filter(
      (workspace) =>
        resolveCapabilities(workspace.localId).workspaceReordering === true &&
        // Same per-row split on the transient axis: a row whose host cannot
        // accept commands right now must be neither draggable nor a drop
        // target, without withdrawing reorder from the rest of a mixed list.
        sectionsProps.isWorkspaceCommandDisabled?.(workspace.localId) !== true,
    )
    .map((workspace) => workspace.localId);
  const itemIdSet = new Set(itemIds);
  const handleDragOver = ({ active, over }: DragOverEvent): void => {
    const activeId = String(active.id);
    const overId = over ? String(over.id) : null;
    if (!overId || !resolveSortableDrop(activeId, overId, itemIdSet)) {
      frames.set({ overId: null, position: null });
      return;
    }
    frames.set({
      overId,
      position:
        itemIds.indexOf(activeId) < itemIds.indexOf(overId)
          ? 'after'
          : 'before',
    });
  };
  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    frames.reset();
    const activeId = String(active.id);
    const overId = over ? String(over.id) : null;
    const intent = resolveSortableDrop(activeId, overId, itemIdSet);
    if (intent) onReorderWorkspace(...intent);
  };
  const workspaceNames = new Map(
    sectionsProps.state.workspaces.map((workspace) => [
      workspace.localId,
      workspace.name,
    ]),
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={SORTABLE_SIDEBAR_COLLISION_DETECTION}
      modifiers={[restrictToVerticalAxis]}
      autoScroll={SIDEBAR_DRAG_AUTO_SCROLL}
      accessibility={{
        announcements: sidebarDragAnnouncements((id) => workspaceNames.get(id)),
        screenReaderInstructions: SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
      }}
      onDragStart={({ active }): void =>
        frames.set({ activeId: String(active.id) })
      }
      onDragOver={handleDragOver}
      onDragCancel={(): void => frames.reset()}
      onDragEnd={handleDragEnd}
    >
      {/* dnd-kit renders the overlay where it is declared; portal it to the
          document so it escapes the rail's hard-clipped rows wrapper, as the
          desktop section's preview does. A server render has no document to
          portal into, and never has a drag to preview. */}
      {typeof document === 'undefined'
        ? null
        : createPortal(
            <DragOverlay dropAnimation={null}>
              <WorkspaceDragPreview
                frames={frames}
                state={sectionsProps.state}
                isWorkspacePinned={sectionsProps.isWorkspacePinned}
                renderWorkspaceDragHandleContent={
                  renderWorkspaceDragHandleContent
                }
              />
            </DragOverlay>,
            document.body,
          )}
      <SortableContext items={itemIds} strategy={staticListSortingStrategy}>
        <WorkspaceDropIndicatorContext.Provider value={frames}>
          <WorkspacesSidebarSections
            {...sectionsProps}
            capabilities={fallbackCapabilities}
            onReorderGroupedChild={onReorderWorktree}
            renderWorkspaceDragHandle={(context) => (
              <WorkspaceDragHandle context={context}>
                {renderWorkspaceDragHandleContent?.(context)}
              </WorkspaceDragHandle>
            )}
            wrapWorkspaceSection={(context, section) => (
              <SortableWorkspaceSection
                key={context.workspace.localId}
                context={context}
              >
                {section}
              </SortableWorkspaceSection>
            )}
            renderWorktreeDragHandle={(context) =>
              context.sortable ? (
                <WorktreeDragHandle context={context}>
                  {null}
                </WorktreeDragHandle>
              ) : null
            }
            wrapWorktreeList={(context, list) =>
              context.sortableWorktreeIds.length === 0 ? (
                list
              ) : (
                <WorktreeSortableContext
                  context={context}
                  onReorder={onReorderWorktree}
                >
                  {list}
                </WorktreeSortableContext>
              )
            }
            wrapWorktreeRow={(context, row) => (
              <SortableWorktreeRow
                key={context.worktree.localId}
                context={context}
              >
                {row}
              </SortableWorktreeRow>
            )}
          />
        </WorkspaceDropIndicatorContext.Provider>
      </SortableContext>
    </DndContext>
  );
}

export function SortableWorkspacesSidebar(
  props: SortableWorkspacesSidebarProps,
): JSX.Element | null {
  if (
    props.onReorderWorkspace === undefined ||
    props.onReorderWorktree === undefined
  ) {
    const {
      onReorderWorkspace,
      onReorderWorktree,
      renderWorkspaceDragHandleContent,
      ...sectionProps
    } = props;
    void onReorderWorkspace;
    void onReorderWorktree;
    void renderWorkspaceDragHandleContent;
    // No DnD wrapper is mounted, so no row can be sortable regardless of what
    // its own client reports — the narrowing rides along the resolver too.
    const rowCapabilities = props.capabilitiesFor;
    return (
      <WorkspacesSidebarSections
        {...sectionProps}
        capabilities={{
          ...props.capabilities,
          workspaceReordering: false,
          worktreeReordering: false,
        }}
        capabilitiesFor={
          rowCapabilities
            ? (localId): CanopyCapabilities => ({
                ...rowCapabilities(localId),
                workspaceReordering: false,
                worktreeReordering: false,
              })
            : undefined
        }
      />
    );
  }
  return (
    <EnabledSortableWorkspacesSidebar
      {...props}
      onReorderWorkspace={props.onReorderWorkspace}
      onReorderWorktree={props.onReorderWorktree}
    />
  );
}
