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
  sidebarDragAnnouncements,
  SIDEBAR_DRAG_AUTO_SCROLL,
  SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS,
  useSidebarDragFrame,
  useSidebarDragSensors,
  usePostDragClickGuard,
  type SidebarDragFrameStore,
} from '../code/shell/sidebar-drag';

interface KeyboardMove {
  readonly activeId: string;
  readonly overId: string;
}

interface BotRowsDrag {
  readonly frames: SidebarDragFrameStore;
  readonly movingId: string | null;
  readonly onRowKey: (botId: string, event: ReactKeyboardEvent) => boolean;
  readonly cancelMove: () => void;
}

const BotRowsDragContext = createContext<BotRowsDrag | null>(null);

const staticListSortingStrategy: SortingStrategy = () => null;

function isRowControl(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest('button,input,textarea,select,a,[contenteditable]') !== null
  );
}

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
  readonly rows: readonly BotRecord[];
  readonly sortableIds: readonly string[];
  readonly groupOf: ReadonlyMap<string, string>;
  readonly onMove: (activeId: string, overId: string) => void;
  readonly children: ReactNode;
}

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
    const step =
      event.key === 'ArrowLeft'
        ? -1
        : event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowUp'
            ? -3
            : event.key === 'ArrowDown'
              ? 3
              : 0;
    if (step) {
      const group = sortableIds.filter(
        (id) => groupOf.get(id) === groupOf.get(move.activeId),
      );
      const index = group.indexOf(move.overId);
      const next = group[Math.min(group.length - 1, Math.max(0, index + step))];
      if (next !== undefined) {
        const moved = { activeId: move.activeId, overId: next };
        setKeyboardMove(moved);
        showKeyboardTarget(moved);
      }
      return true;
    }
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
        botTile
        testId="sidebar-bot-drag-overlay-row"
        entryId={`${bot.botId}-drag-overlay`}
        stickySelection={false}
        leadingGlyph={
          <BotGlyph
            value={bot.glyph}
            sidebarBotId={bot.botId}
            size="md"
            emojiTile={false}
          />
        }
        selected={false}
        hoverActions="compact"
      />
    </SidebarDragPreview>
  );
}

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
      variant="bot"
      position={position}
      data-testid="sidebar-bot-drop-indicator"
      data-drop-position={position}
    />
  );
}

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
