'use client';

import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type AutoScrollOptions,
  type Modifier,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';

export const SIDEBAR_DRAG_POINTER_CONSTRAINT = {
  activationConstraint: { distance: 6 },
} as const;
export const SIDEBAR_DRAG_TOUCH_CONSTRAINT = {
  activationConstraint: { delay: 250, tolerance: 8 },
} as const;

export const SIDEBAR_DRAG_AUTO_SCROLL: AutoScrollOptions = {
  threshold: { x: 0, y: 0.2 },
};

export const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

export function useSidebarDragSensors(
  keyboard: boolean,
): ReturnType<typeof useSensors> {
  const pointer = useSensor(PointerSensor, SIDEBAR_DRAG_POINTER_CONSTRAINT);
  const touch = useSensor(TouchSensor, SIDEBAR_DRAG_TOUCH_CONSTRAINT);
  const keys = useSensor(KeyboardSensor, {
    coordinateGetter: sortableKeyboardCoordinates,
  });
  return useSensors(pointer, touch, ...(keyboard ? [keys] : []));
}

export interface SidebarDragFrame {
  readonly activeId: string | null;
  readonly overId: string | null;
  readonly position: 'before' | 'after' | null;
  readonly groupId: string | null;
}

export const IDLE_SIDEBAR_DRAG_FRAME: SidebarDragFrame = {
  activeId: null,
  overId: null,
  position: null,
  groupId: null,
};

export interface SidebarDragFrameStore {
  readonly get: () => SidebarDragFrame;
  readonly set: (next: Partial<SidebarDragFrame>) => void;
  readonly reset: () => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createSidebarDragFrameStore(): SidebarDragFrameStore {
  let frame = IDLE_SIDEBAR_DRAG_FRAME;
  const listeners = new Set<() => void>();
  const publish = (next: SidebarDragFrame): void => {
    if (
      next.activeId === frame.activeId &&
      next.overId === frame.overId &&
      next.position === frame.position &&
      next.groupId === frame.groupId
    )
      return;
    frame = next;
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => frame,
    set: (next) => publish({ ...frame, ...next }),
    reset: () => publish(IDLE_SIDEBAR_DRAG_FRAME),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const noSubscription = (): (() => void) => () => undefined;

export function useSidebarDragFrame<T>(
  store: SidebarDragFrameStore | null,
  select: (frame: SidebarDragFrame) => T,
): T {
  return useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    () => select(store?.get() ?? IDLE_SIDEBAR_DRAG_FRAME),
    () => select(IDLE_SIDEBAR_DRAG_FRAME),
  );
}

export function sidebarDragAnnouncements(
  labelOf: (id: string) => string | undefined,
): Announcements {
  const name = (id: UniqueIdentifier | undefined): string =>
    (id === undefined ? undefined : labelOf(String(id))) ?? 'the item';
  return {
    onDragStart: ({ active }) => `Picked up ${name(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over
        ? `${name(active.id)} is over ${name(over.id)}.`
        : `${name(active.id)} is no longer over a place to drop it.`,
    onDragEnd: ({ active, over }) =>
      over
        ? `${name(active.id)} was dropped at ${name(over.id)}.`
        : `${name(active.id)} was dropped.`,
    onDragCancel: ({ active }) =>
      `Moving ${name(active.id)} was cancelled. It is back where it was.`,
  };
}

export const SIDEBAR_DRAG_SCREEN_READER_INSTRUCTIONS = {
  draggable:
    'To pick up an item, press Space. While moving it, use the arrow keys to choose a place, then press Space to drop it, or Escape to cancel.',
};

export interface PostDragClickGuardHandlers {
  readonly onPointerDownCapture: (
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  readonly onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  readonly onKeyDownCapture: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

interface PostDragClickGuardState {
  armed: boolean;
  wasDragging: boolean;
  pointerHeld: boolean;
  disarmOnRelease: boolean;
  disarmTimer: ReturnType<typeof setTimeout> | null;
  stopWatchingRelease: (() => void) | null;
}

function cancelPostDragDisarm(guard: PostDragClickGuardState): void {
  guard.disarmOnRelease = false;
  if (guard.disarmTimer !== null) {
    clearTimeout(guard.disarmTimer);
    guard.disarmTimer = null;
  }
}

function disarmPostDragGuardNextTask(guard: PostDragClickGuardState): void {
  cancelPostDragDisarm(guard);
  guard.disarmTimer = setTimeout(() => {
    guard.disarmTimer = null;
    guard.armed = false;
  }, 0);
}

function watchPostDragPointerRelease(
  guard: PostDragClickGuardState,
  view: Window,
): void {
  guard.pointerHeld = true;
  if (guard.stopWatchingRelease) return;
  const handleRelease = (): void => {
    stop();
    guard.pointerHeld = false;
    if (guard.disarmOnRelease) disarmPostDragGuardNextTask(guard);
  };
  const stop = (): void => {
    view.removeEventListener('pointerup', handleRelease, true);
    view.removeEventListener('pointercancel', handleRelease, true);
    guard.stopWatchingRelease = null;
  };
  view.addEventListener('pointerup', handleRelease, true);
  view.addEventListener('pointercancel', handleRelease, true);
  guard.stopWatchingRelease = stop;
}

export function usePostDragClickGuard(
  isDragging: boolean,
): PostDragClickGuardHandlers {
  const guardRef = useRef<PostDragClickGuardState>({
    armed: false,
    wasDragging: false,
    pointerHeld: false,
    disarmOnRelease: false,
    disarmTimer: null,
    stopWatchingRelease: null,
  });

  useEffect(() => {
    const guard = guardRef.current;
    if (isDragging) {
      guard.wasDragging = true;
      cancelPostDragDisarm(guard);
      guard.armed = true;
      return;
    }
    if (!guard.wasDragging) return;
    guard.wasDragging = false;
    if (guard.pointerHeld) {
      guard.disarmOnRelease = true;
    } else {
      disarmPostDragGuardNextTask(guard);
    }
  }, [isDragging]);

  useEffect(() => {
    const guard = guardRef.current;
    return (): void => {
      guard.stopWatchingRelease?.();
      cancelPostDragDisarm(guard);
    };
  }, []);

  return {
    onPointerDownCapture: (event): void => {
      const guard = guardRef.current;
      cancelPostDragDisarm(guard);
      guard.armed = false;
      const view = event.currentTarget.ownerDocument.defaultView;
      if (view) watchPostDragPointerRelease(guard, view);
    },
    onClickCapture: (event): void => {
      const guard = guardRef.current;
      if (!guard.armed) return;
      guard.armed = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onKeyDownCapture: (event): void => {
      if (event.key === 'Enter' || event.key === ' ') {
        guardRef.current.armed = false;
      }
    },
  };
}
