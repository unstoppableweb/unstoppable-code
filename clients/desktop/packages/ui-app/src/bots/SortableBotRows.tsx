'use client';

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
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
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotGlyph,
  SidebarDragPreview,
  SidebarDropLine,
  WorkEntryRow,
  type WorkEntryRowDragBinding,
} from '@canopy/ui-shared/components';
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
} from '../code/shell/sidebar-drag';

/** A keyboard move in progress: the row picked up and where it would land. */
interface KeyboardMove {
  readonly activeId: string;
  readonly overId: string;
}

interface BotRowsDrag {
  readonly frames: SidebarDragFrameStore;
  /** The row a keyboard move picked up, if any. */
  readonly movingId: string | null;
  /** Handles a key on a row; `true` when the key belonged to the move. */
  readonly onRowKey: (botId: string, event: ReactKeyboardEvent) => boolean;
  readonly cancelMove: () => void;
}

const BotRowsDragContext = createContext<BotRowsDrag | null>(null);

/**
 * Rows hold still while one is dragged, as on the rest of the rail: the drop
 * line marks the landing edge instead of the list reflowing.
 */
const staticListSortingStrategy: SortingStrategy = () => null;

/** A row's own controls (•••, the settings cog) never start a drag. */
function isRowControl(target: EventTarget): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest('button,input,textarea,select,a,[contenteditable]') !== null
  );
}

/** The row itself, not one of its controls, has the key. */
function isRowTarget(target: EventTarget): boolean {
  return (
    target instanceof HTMLElement &&
    target.getAttribute('aria-roledescription') === 'sortable'
  );
}

function dropPosition(
  ids: readonly string[],
  activeId: string,
  overId: string,
): 'before' | 'after' {
  return ids.indexOf(activeId) < ids.indexOf(overId) ? 'after' : 'before';
}

function focusBotRow(root: HTMLElement | null, botId: string): void {
  // The moved row's node leaves and re-enters the list, which drops focus.
  requestAnimationFrame(() => {
    const wrapper = Array.from(
      root?.querySelectorAll<HTMLElement>('[data-bot-sortable-id]') ?? [],
    ).find((element) => element.dataset.botSortableId === botId);
    wrapper
      ?.querySelector<HTMLElement>('[aria-roledescription="sortable"]')
      ?.focus();
  });
}

export interface SortableBotRowsProps {
  /** The rows in the order shown. */
  readonly rows: readonly BotRecord[];
  /** The rows a person may move; a drop lands only inside the row's group. */
  readonly sortableIds: readonly string[];
  /** Each sortable row's group (pinned to the top or not). */
  readonly groupOf: ReadonlyMap<string, string>;
  /** Moves `activeId` to `overId`'s place. */
  readonly onMove: (activeId: string, overId: string) => void;
  readonly children: ReactNode;
}

/**
 * The Bots section's rows as one sortable list (CAN-10632), on the shared
 * sidebar drag configuration: a pointer drag past 6 px or a touch long press
 * moves a row, and the drop line marks where it lands. The keyboard move is
 * the list's own, as on Chats rows: Space picks the focused row up and drops
 * it, the arrow keys choose its place, and Escape puts it back; Enter still
 * opens the Bot.
 */
export function SortableBotRows({
  rows,
  sortableIds,
  groupOf,
  onMove,
  children,
}: SortableBotRowsProps): JSX.Element {
  const sensors = useSidebarDragSensors(false);
  const [frames] = useState(createSidebarDragFrameStore);
  const [keyboardMove, setKeyboardMove] = useState<KeyboardMove | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const idSet = new Set(sortableIds);
  // A drop lands only on another sortable row of the same group.
  const resolve = (
    activeId: string,
    overId: string | null,
  ): readonly [string, string] | null =>
    overId !== null &&
    overId !== activeId &&
    idSet.has(activeId) &&
    idSet.has(overId) &&
    groupOf.get(activeId) === groupOf.get(overId)
      ? [activeId, overId]
      : null;
  const names = new Map<string, string>(
    rows.map((bot) => [bot.botId, bot.name]),
  );

  const cancelMove = useCallback((): void => {
    setKeyboardMove(null);
    frames.reset();
  }, [frames]);

  const showKeyboardTarget = (move: KeyboardMove): void => {
    frames.set(
      move.overId === move.activeId
        ? { overId: null, position: null }
        : {
            overId: move.overId,
            position: dropPosition(sortableIds, move.activeId, move.overId),
          },
    );
  };

  const onRowKey = (botId: string, event: ReactKeyboardEvent): boolean => {
    const move = keyboardMove?.activeId === botId ? keyboardMove : null;
    if (move === null) {
      if (event.key !== ' ' || !idSet.has(botId)) return false;
      const started = { activeId: botId, overId: botId };
      setKeyboardMove(started);
      showKeyboardTarget(started);
      return true;
    }
    if (event.key === 'Escape') {
      cancelMove();
      return true;
    }
    if (event.key === ' ') {
      cancelMove();
      const intent = resolve(move.activeId, move.overId);
      if (intent !== null) {
        onMove(...intent);
        focusBotRow(root.current, move.activeId);
      }
      return true;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const group = sortableIds.filter(
        (id) => groupOf.get(id) === groupOf.get(move.activeId),
      );
      const index = group.indexOf(move.overId);
      const next =
        group[
          Math.min(
            group.length - 1,
            Math.max(0, index + (event.key === 'ArrowUp' ? -1 : 1)),
          )
        ];
      if (next !== undefined) {
        const moved = { activeId: move.activeId, overId: next };
        setKeyboardMove(moved);
        showKeyboardTarget(moved);
      }
      return true;
    }
    // Enter would open the Bot mid-move; the move keeps the row instead.
    return event.key === 'Enter';
  };

  const handleDragOver = ({ active, over }: DragOverEvent): void => {
    const activeId = String(active.id);
    const intent = resolve(activeId, over ? String(over.id) : null);
    frames.set(
      intent === null
        ? { overId: null, position: null }
        : {
            overId: intent[1],
            position: dropPosition(sortableIds, ...intent),
          },
    );
  };
  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    frames.reset();
    const intent = resolve(String(active.id), over ? String(over.id) : null);
    if (intent !== null) onMove(...intent);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis]}
      autoScroll={SIDEBAR_DRAG_AUTO_SCROLL}
      accessibility={{
        announcements: sidebarDragAnnouncements((id) => names.get(id)),
        screenReaderInstructions: SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
      }}
      onDragStart={({ active }): void => {
        cancelMove();
        frames.set({ activeId: String(active.id) });
      }}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={(): void => frames.reset()}
    >
      {/* Portaled, so the copy escapes the rail's clipped rows wrapper. */}
      {typeof document === 'undefined'
        ? null
        : createPortal(
            <DragOverlay dropAnimation={null}>
              <BotDragPreview frames={frames} rows={rows} />
            </DragOverlay>,
            document.body,
          )}
      <SortableContext
        items={[...sortableIds]}
        strategy={staticListSortingStrategy}
      >
        <BotRowsDragContext.Provider
          value={{
            frames,
            movingId: keyboardMove?.activeId ?? null,
            onRowKey,
            cancelMove,
          }}
        >
          <div ref={root} className="contents">
            {children}
          </div>
          <div className="sr-only" role="status" aria-live="polite">
            {keyboardMove === null
              ? ''
              : `Moving ${names.get(keyboardMove.activeId) ?? 'the Bot'}. Use arrows to choose a place, Space to drop, Escape to cancel.`}
          </div>
        </BotRowsDragContext.Provider>
      </SortableContext>
    </DndContext>
  );
}

/** The dragged Bot's floating copy; subscribes to the dragged id alone. */
function BotDragPreview({
  frames,
  rows,
}: {
  readonly frames: SidebarDragFrameStore;
  readonly rows: readonly BotRecord[];
}): JSX.Element | null {
  const activeId = useSidebarDragFrame(frames, (frame) => frame.activeId);
  const bot =
    activeId === null ? undefined : rows.find((row) => row.botId === activeId);
  if (bot === undefined) return null;
  return (
    <SidebarDragPreview
      aria-hidden="true"
      className="translate-x-1"
      data-testid="sidebar-bot-drag-overlay"
    >
      <WorkEntryRow
        title={bot.name}
        testId="sidebar-bot-drag-overlay-row"
        entryId={`${bot.botId}-drag-overlay`}
        stickySelection={false}
        leadingGlyph={
          <BotGlyph value={bot.glyph} size="xs" emojiTile={false} />
        }
        selected={false}
        hoverActions="compact"
      />
    </SidebarDragPreview>
  );
}

/** Only this line re-renders as a drag moves over its row. */
function BotDropLine({
  frames,
  botId,
}: {
  readonly frames: SidebarDragFrameStore;
  readonly botId: string;
}): JSX.Element | null {
  const position = useSidebarDragFrame(frames, (frame) =>
    frame.overId === botId ? frame.position : null,
  );
  if (position === null) return null;
  return (
    <SidebarDropLine
      variant="worktree"
      position={position}
      data-testid="sidebar-bot-drop-indicator"
      data-drop-position={position}
    />
  );
}

/**
 * One Bot's place in the sortable list: the drag source, the post-drag click
 * guard and the keyboard move. `children` gets the row's drag binding (the
 * sortable attributes and the dimmed state), as on Chats rows.
 */
export function SortableBotRow({
  botId,
  children,
}: {
  readonly botId: string;
  readonly children: (drag: WorkEntryRowDragBinding) => ReactNode;
}): JSX.Element {
  const drag = useContext(BotRowsDragContext);
  const { attributes, listeners, setNodeRef, isDragging } = useSortable({
    id: botId,
  });
  const clickGuard = usePostDragClickGuard(isDragging);
  const moving = drag?.movingId === botId;
  return (
    <div
      ref={setNodeRef}
      data-bot-sortable-id={botId}
      data-dragging={isDragging || moving || undefined}
      className={`relative flex min-w-0 flex-col gap-px select-none ${isDragging ? 'touch-none' : 'touch-pan-y pointer-fine:touch-none'}`}
      onPointerDownCapture={(event): void => {
        clickGuard.onPointerDownCapture(event);
        if (drag !== null && drag.movingId !== null) drag.cancelMove();
      }}
      onClickCapture={clickGuard.onClickCapture}
      onKeyDownCapture={(event): void => {
        clickGuard.onKeyDownCapture(event);
        if (drag === null || !isRowTarget(event.target)) return;
        if (!drag.onRowKey(botId, event)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onBlur={(event): void => {
        const next = event.relatedTarget;
        if (
          moving &&
          !(next instanceof Node && event.currentTarget.contains(next))
        )
          drag?.cancelMove();
      }}
      onPointerDown={(event): void => {
        // Touch stays with the long-press sensor, so a scroll never drags.
        if (event.pointerType === 'touch' || isRowControl(event.target)) return;
        listeners?.onPointerDown?.(event);
      }}
      onTouchStart={(event): void => {
        if (isRowControl(event.target)) return;
        listeners?.onTouchStart?.(event);
      }}
    >
      {drag !== null && <BotDropLine frames={drag.frames} botId={botId} />}
      {children({ attributes, isDragging: isDragging || moving })}
    </div>
  );
}
