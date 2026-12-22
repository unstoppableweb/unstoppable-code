'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { closestCenter, DndContext, type DragEndEvent } from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  SidebarDropLine,
  WorktreeRowDragCursorProvider,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { WorktreeSortableStateContext } from '../sortable-state-context';
import {
  restrictToVerticalAxis,
  sidebarDragAnnouncements,
  SIDEBAR_DRAG_AUTO_SCROLL,
  SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
  usePostDragClickGuard,
  useSidebarDragSensors,
} from '../sidebar-drag';

export type HoistedPinnedChatElementCallback = (
  id: string,
  element: HTMLElement | null,
  previous: HTMLElement | null,
) => void;

export interface HoistedPinnedChatsListProps {
  readonly itemIds: readonly string[];
  readonly sortable: boolean;
  readonly onReorder?: (nextIds: string[]) => void;
  readonly onItemElement?: HoistedPinnedChatElementCallback;
  readonly renderItem: (id: string) => ReactNode;
}

export interface HoistedPinnedKeyboardDragState {
  readonly activeId: string;
  readonly targetId: string;
  readonly position: 'before' | 'after' | 'origin';
  readonly initialItemIds: readonly string[];
}

function sameIdSequence(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

function resolveHoistedKeyboardTargetIndex(
  itemIds: readonly string[],
  state: HoistedPinnedKeyboardDragState,
): number {
  if (!sameIdSequence(itemIds, state.initialItemIds)) return -1;
  const fromIndex = itemIds.indexOf(state.activeId);
  if (fromIndex < 0) return -1;
  if (state.position === 'origin' || state.targetId === state.activeId) {
    return fromIndex;
  }
  const withoutActive = itemIds.filter((id) => id !== state.activeId);
  const anchorIndex = withoutActive.indexOf(state.targetId);
  if (anchorIndex < 0) return -1;
  return state.position === 'before' ? anchorIndex : anchorIndex + 1;
}

function hoistedKeyboardStateForTargetIndex(
  itemIds: readonly string[],
  activeId: string,
  fromIndex: number,
  targetIndex: number,
  initialItemIds: readonly string[],
): HoistedPinnedKeyboardDragState | null {
  if (targetIndex === fromIndex) {
    return {
      activeId,
      targetId: activeId,
      position: 'origin',
      initialItemIds,
    };
  }
  const targetId = itemIds[targetIndex];
  if (targetId === undefined) return null;
  return {
    activeId,
    targetId,
    position: targetIndex < fromIndex ? 'before' : 'after',
    initialItemIds,
  };
}

/** Positional screen-reader label so private chat titles never enter live regions. */
export function hoistedPinnedPositionLabel(
  itemIds: readonly string[],
  id: string,
): string | undefined {
  const index = itemIds.indexOf(id);
  if (index < 0) return undefined;
  return `pinned chat ${index + 1} of ${itemIds.length}`;
}

export function stepHoistedPinnedKeyboardDrag(
  itemIds: readonly string[],
  itemId: string,
  state: HoistedPinnedKeyboardDragState | null,
  key: string,
): {
  readonly state: HoistedPinnedKeyboardDragState | null;
  readonly nextIds: string[] | null;
  readonly announcement: string | null;
  readonly handled: boolean;
} {
  if (state !== null) {
    const resolvedTargetIndex = resolveHoistedKeyboardTargetIndex(
      itemIds,
      state,
    );
    if (itemIds.length <= 1 || resolvedTargetIndex < 0) {
      const dragKey =
        key === ' ' ||
        key === 'Escape' ||
        key === 'ArrowUp' ||
        key === 'ArrowLeft' ||
        key === 'ArrowDown' ||
        key === 'ArrowRight';
      return {
        state: null,
        nextIds: null,
        announcement: 'Moving pinned chat was cancelled.',
        handled: dragKey,
      };
    }
    if (state.activeId !== itemId) {
      if (key === 'Escape') {
        const activeLabel =
          hoistedPinnedPositionLabel(itemIds, state.activeId) ?? 'pinned chat';
        return {
          state: null,
          nextIds: null,
          announcement: `Moving ${activeLabel} was cancelled. It is back where it was.`,
          handled: true,
        };
      }
      return { state, nextIds: null, announcement: null, handled: false };
    }
    const fromIndex = itemIds.indexOf(itemId);
    const label = `pinned chat ${fromIndex + 1} of ${itemIds.length}`;
    if (key === 'Escape') {
      return {
        state: null,
        nextIds: null,
        announcement: `Moving ${label} was cancelled. It is back where it was.`,
        handled: true,
      };
    }
    if (key === ' ') {
      const nextIds =
        resolvedTargetIndex === fromIndex
          ? null
          : arrayMove([...itemIds], fromIndex, resolvedTargetIndex);
      return {
        state: null,
        nextIds,
        announcement: `${label} was dropped at position ${resolvedTargetIndex + 1} of ${itemIds.length}.`,
        handled: true,
      };
    }
    if (
      key === 'ArrowUp' ||
      key === 'ArrowLeft' ||
      key === 'ArrowDown' ||
      key === 'ArrowRight'
    ) {
      const delta = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
      const targetIndex = Math.max(
        0,
        Math.min(itemIds.length - 1, resolvedTargetIndex + delta),
      );
      const nextState = hoistedKeyboardStateForTargetIndex(
        itemIds,
        itemId,
        fromIndex,
        targetIndex,
        state.initialItemIds,
      );
      return {
        state: nextState,
        nextIds: null,
        announcement: `${label} is at position ${targetIndex + 1} of ${itemIds.length}.`,
        handled: true,
      };
    }
    return { state, nextIds: null, announcement: null, handled: false };
  }

  const fromIndex = itemIds.indexOf(itemId);
  if (fromIndex < 0 || itemIds.length <= 1 || key !== ' ') {
    return { state: null, nextIds: null, announcement: null, handled: false };
  }
  const label = `pinned chat ${fromIndex + 1} of ${itemIds.length}`;
  return {
    state: {
      activeId: itemId,
      targetId: itemId,
      position: 'origin',
      initialItemIds: [...itemIds],
    },
    nextIds: null,
    announcement: `Picked up ${label}. Use arrow keys to choose a position, Space to drop, Escape to cancel.`,
    handled: true,
  };
}

function isInteractiveControl(target: HTMLElement): boolean {
  return (
    target.closest(
      'button, input, textarea, select, a, [contenteditable="true"]',
    ) !== null
  );
}

function NonSortableHoistedPinnedChatItem({
  id,
  onItemElement,
  children,
}: {
  readonly id: string;
  readonly onItemElement?: HoistedPinnedChatElementCallback;
  readonly children: ReactNode;
}): JSX.Element {
  const onItemElementRef = useRef(onItemElement);
  onItemElementRef.current = onItemElement;
  const currentRef = useRef<HTMLDivElement | null>(null);
  const attachRef = useCallback(
    (element: HTMLDivElement | null): void => {
      const previous = currentRef.current;
      currentRef.current = element;
      onItemElementRef.current?.(id, element, previous);
    },
    [id],
  );
  return (
    <WorktreeSortableStateContext.Provider value={null}>
      <div ref={attachRef} className="relative min-w-0">
        {children}
      </div>
    </WorktreeSortableStateContext.Provider>
  );
}

function SortableHoistedPinnedChatItem({
  id,
  isKeyboardMoving,
  dropIndicatorPosition,
  onKeyboard,
  onCancelKeyboard,
  onItemElement,
  children,
}: {
  readonly id: string;
  readonly isKeyboardMoving: boolean;
  readonly dropIndicatorPosition: 'before' | 'after' | null;
  readonly onKeyboard: (
    id: string,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => void;
  readonly onCancelKeyboard: (id: string) => void;
  readonly onItemElement?: HoistedPinnedChatElementCallback;
  readonly children: ReactNode;
}): JSX.Element {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const clickGuard = usePostDragClickGuard(isDragging);
  const onItemElementRef = useRef(onItemElement);
  onItemElementRef.current = onItemElement;
  const currentRef = useRef<HTMLDivElement | null>(null);
  const attachRef = useCallback(
    (element: HTMLDivElement | null): void => {
      setNodeRef(element);
      const previous = currentRef.current;
      currentRef.current = element;
      onItemElementRef.current?.(id, element, previous);
    },
    [id, setNodeRef],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>): void => {
      if (
        event.pointerType === 'touch' ||
        !(event.target instanceof HTMLElement) ||
        isInteractiveControl(event.target)
      ) {
        return;
      }
      listeners?.onPointerDown?.(event);
    },
    [listeners],
  );

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>): void => {
      if (
        !(event.target instanceof HTMLElement) ||
        isInteractiveControl(event.target)
      ) {
        return;
      }
      listeners?.onTouchStart?.(event);
    },
    [listeners],
  );

  const sharedListeners = useMemo(
    () =>
      listeners === undefined
        ? undefined
        : {
            ...listeners,
            onPointerDown: handlePointerDown,
            onTouchStart: handleTouchStart,
          },
    [listeners, handlePointerDown, handleTouchStart],
  );

  return (
    <WorktreeSortableStateContext.Provider
      value={{
        attributes: {
          ...attributes,
          'aria-roledescription': 'sortable',
          'aria-pressed': isDragging || isKeyboardMoving ? true : undefined,
        },
        listeners: sharedListeners,
        isDragging,
      }}
    >
      <div
        ref={attachRef}
        style={{
          transform: CSS.Transform.toString(transform),
          transition,
        }}
        data-dragging={isDragging || isKeyboardMoving || undefined}
        onPointerDownCapture={clickGuard.onPointerDownCapture}
        onClickCapture={clickGuard.onClickCapture}
        onBlurCapture={(event): void => {
          if (
            isKeyboardMoving &&
            event.target instanceof HTMLElement &&
            event.target.getAttribute('aria-roledescription') === 'sortable' &&
            event.relatedTarget !== event.target
          ) {
            onCancelKeyboard(id);
          }
        }}
        onKeyDownCapture={(event): void => {
          clickGuard.onKeyDownCapture(event);
          if (
            !isKeyboardMoving &&
            (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
          ) {
            return;
          }
          if (
            event.target instanceof HTMLElement &&
            event.target.getAttribute('aria-roledescription') === 'sortable'
          ) {
            onKeyboard(id, event);
          }
        }}
        onPointerDown={handlePointerDown}
        onTouchStart={handleTouchStart}
        className={`relative min-w-0 select-none motion-reduce:transition-none ${
          isDragging || isKeyboardMoving
            ? 'z-10 touch-none opacity-60'
            : 'touch-pan-y pointer-fine:touch-none'
        }`}
      >
        <WorktreeRowDragCursorProvider isDragging={isDragging}>
          {children}
        </WorktreeRowDragCursorProvider>
        {dropIndicatorPosition !== null && (
          <SidebarDropLine
            variant="group"
            position={dropIndicatorPosition}
            data-testid="hoisted-pinned-chat-drop-indicator"
          />
        )}
      </div>
    </WorktreeSortableStateContext.Provider>
  );
}

export function HoistedPinnedChatsList({
  itemIds,
  sortable,
  onReorder,
  onItemElement,
  renderItem,
}: HoistedPinnedChatsListProps): JSX.Element {
  const sensors = useSidebarDragSensors(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [keyboardDrag, setKeyboardDrag] =
    useState<HoistedPinnedKeyboardDragState | null>(null);
  const [keyboardAnnouncement, setKeyboardAnnouncement] = useState('');
  const [announcementContainer, setAnnouncementContainer] =
    useState<HTMLDivElement | null>(null);
  const announcements = useMemo(
    () =>
      sidebarDragAnnouncements((id) => hoistedPinnedPositionLabel(itemIds, id)),
    [itemIds],
  );

  useEffect(() => {
    if (
      keyboardDrag !== null &&
      (!sortable ||
        !onReorder ||
        itemIds.length <= 1 ||
        resolveHoistedKeyboardTargetIndex(itemIds, keyboardDrag) < 0)
    ) {
      setKeyboardDrag(null);
      setKeyboardAnnouncement('');
    }
  }, [itemIds, keyboardDrag, onReorder, sortable]);

  if (!sortable || !onReorder || itemIds.length <= 1) {
    return (
      <div className="flex flex-col gap-px">
        {itemIds.map((id) => (
          <NonSortableHoistedPinnedChatItem
            key={id}
            id={id}
            onItemElement={onItemElement}
          >
            {renderItem(id)}
          </NonSortableHoistedPinnedChatItem>
        ))}
      </div>
    );
  }

  const cancelKeyboardDrag = (id: string): void => {
    if (keyboardDrag?.activeId !== id) return;
    const label = hoistedPinnedPositionLabel(itemIds, id) ?? 'pinned chat';
    setKeyboardDrag(null);
    setKeyboardAnnouncement(
      `Moving ${label} was cancelled. It is back where it was.`,
    );
  };

  const handleKeyboard = (
    id: string,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    const next = stepHoistedPinnedKeyboardDrag(
      itemIds,
      id,
      keyboardDrag,
      event.key,
    );
    if (!next.handled) return;
    event.preventDefault();
    event.stopPropagation();
    setKeyboardDrag(next.state);
    if (next.announcement !== null) {
      setKeyboardAnnouncement(next.announcement);
    }
    if (next.nextIds !== null) {
      onReorder(next.nextIds);
    }
  };

  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    setActiveId(null);
    if (!over || active.id === over.id) return;
    const oldIndex = itemIds.indexOf(String(active.id));
    const newIndex = itemIds.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    onReorder(arrayMove([...itemIds], oldIndex, newIndex));
  };

  const activeKeyboardDrag =
    keyboardDrag !== null &&
    resolveHoistedKeyboardTargetIndex(itemIds, keyboardDrag) >= 0
      ? keyboardDrag
      : null;

  return (
    <>
      <div ref={setAnnouncementContainer} className={REPLAY_MASK_CLASS} />
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        autoScroll={SIDEBAR_DRAG_AUTO_SCROLL}
        accessibility={{
          announcements,
          container: announcementContainer ?? undefined,
          screenReaderInstructions: SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
        }}
        onDragStart={({ active }): void => {
          setKeyboardDrag(null);
          setKeyboardAnnouncement('');
          setActiveId(String(active.id));
        }}
        onDragCancel={(): void => setActiveId(null)}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={[...itemIds]}
          strategy={verticalListSortingStrategy}
        >
          <div
            className="flex flex-col gap-px"
            data-hoisted-pinned-dragging={
              activeId !== null || activeKeyboardDrag !== null || undefined
            }
          >
            {itemIds.map((id) => {
              const dropIndicatorPosition =
                activeKeyboardDrag !== null &&
                activeKeyboardDrag.position !== 'origin' &&
                activeKeyboardDrag.targetId === id
                  ? activeKeyboardDrag.position
                  : null;
              return (
                <SortableHoistedPinnedChatItem
                  key={id}
                  id={id}
                  isKeyboardMoving={activeKeyboardDrag?.activeId === id}
                  dropIndicatorPosition={dropIndicatorPosition}
                  onKeyboard={handleKeyboard}
                  onCancelKeyboard={cancelKeyboardDrag}
                  onItemElement={onItemElement}
                >
                  {renderItem(id)}
                </SortableHoistedPinnedChatItem>
              );
            })}
          </div>
        </SortableContext>
      </DndContext>
      <div
        className={`sr-only ${REPLAY_MASK_CLASS}`}
        role="status"
        aria-live="polite"
      >
        {keyboardAnnouncement}
      </div>
    </>
  );
}
