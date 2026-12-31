import type { StoreApi } from 'zustand';

export const CHAT_RENDER_FRAME_FALLBACK_MS = 50;

export interface FrameScheduler {
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
  setTimer(callback: () => void, delayMs: number): number;
  clearTimer(handle: number): void;
  isHidden(): boolean;
}

export function windowFrameScheduler(): FrameScheduler {
  return {
    requestFrame: (callback): number =>
      window.requestAnimationFrame(() => callback()),
    cancelFrame: (handle): void => window.cancelAnimationFrame(handle),
    setTimer: (callback, delayMs): number =>
      window.setTimeout(callback, delayMs),
    clearTimer: (handle): void => window.clearTimeout(handle),
    isHidden: (): boolean => document.visibilityState === 'hidden',
  };
}

export interface FrameBatchedStoreView<S> extends Pick<
  StoreApi<S>,
  'getState' | 'getInitialState' | 'subscribe'
> {
  deferNotifications(scheduler: FrameScheduler, apply: () => void): void;
  notifyOnce(apply: () => void): void;
  flush(): void;
  hasPendingNotification(): boolean;
}

export function createFrameBatchedStoreView<S>(
  store: StoreApi<S>,
): FrameBatchedStoreView<S> {
  type Listener = (state: S, previousState: S) => void;
  const listeners = new Set<Listener>();
  let snapshot = store.getState();
  let deferring: FrameScheduler | null = null;
  let pending: FrameScheduler | null = null;
  let frame: number | null = null;
  let timer: number | null = null;
  let applying = 0;
  let changed = false;

  const cancelScheduled = (): void => {
    if (pending) {
      if (frame !== null) pending.cancelFrame(frame);
      if (timer !== null) pending.clearTimer(timer);
    }
    pending = null;
    frame = null;
    timer = null;
  };

  const publish = (): void => {
    cancelScheduled();
    changed = false;
    const previous = snapshot;
    snapshot = store.getState();
    if (Object.is(previous, snapshot)) return;
    for (const listener of Array.from(listeners)) listener(snapshot, previous);
  };

  const schedule = (scheduler: FrameScheduler): void => {
    if (pending) return;
    pending = scheduler;
    frame = scheduler.requestFrame(publish);
    timer = scheduler.setTimer(publish, CHAT_RENDER_FRAME_FALLBACK_MS);
  };

  store.subscribe((): void => {
    if (deferring && !deferring.isHidden()) {
      schedule(deferring);
      return;
    }
    if (applying > 0) changed = true;
    else publish();
  });

  const notifyOnce = (apply: () => void): void => {
    applying += 1;
    try {
      apply();
    } finally {
      applying -= 1;
      if (applying === 0 && changed) publish();
    }
  };

  return {
    getState: (): S => snapshot,
    getInitialState: (): S => store.getInitialState(),
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    deferNotifications(scheduler: FrameScheduler, apply: () => void): void {
      const outer = deferring;
      deferring = scheduler;
      try {
        notifyOnce(apply);
      } finally {
        deferring = outer;
      }
    },
    notifyOnce,
    flush(): void {
      if (pending || changed) publish();
    },
    hasPendingNotification: (): boolean => pending !== null || changed,
  };
}
