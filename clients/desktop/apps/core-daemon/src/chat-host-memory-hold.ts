import type { HeapGuard } from '@canopy/core-runtime/node/heap-guard';
import type { ChatQueueMemoryHoldPort } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';

export const OWN_MEMORY_CHECK_MS = 2_000;
const LONG_HOLD_LOG_MINUTES = 10;

export interface DaemonMemoryHold extends ChatQueueMemoryHoldPort {
  set(appHeld: boolean): void;
}

export interface DaemonOwnMemoryHold extends ChatQueueMemoryHoldPort {
  dispose(): void;
}

function holdListeners(onError?: (error: unknown, context: string) => void): {
  readonly subscribe: ChatQueueMemoryHoldPort['subscribe'];
  readonly notify: () => void;
  readonly clear: () => void;
} {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: () => {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          onError?.(error, 'chat-host:memory-hold-listener');
        }
      }
    },
    clear: () => listeners.clear(),
  };
}

export function createDaemonMemoryHold(
  onError?: (error: unknown, context: string) => void,
  own?: ChatQueueMemoryHoldPort,
): DaemonMemoryHold {
  const listeners = holdListeners(onError);
  let appHeld = false;
  let held = own?.isHeld() === true;
  const update = (): void => {
    const next = appHeld || own?.isHeld() === true;
    if (next === held) return;
    held = next;
    listeners.notify();
  };
  own?.subscribe(update);
  return {
    isHeld: () => held,
    subscribe: listeners.subscribe,
    set: (next) => {
      appHeld = next;
      update();
    },
  };
}

function logToStderr(message: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'info', subsystem: 'memory-hold', message })}\n`,
  );
}

export function createDaemonOwnMemoryHold({
  guard,
  isEnabled,
  log = logToStderr,
  onError,
}: {
  readonly guard: Pick<HeapGuard, 'snapshot' | 'onLevelChange'>;
  readonly isEnabled: () => Promise<boolean>;
  readonly log?: (message: string) => void;
  readonly onError?: (error: unknown, context: string) => void;
}): DaemonOwnMemoryHold {
  const listeners = holdListeners(onError);
  let held = false;
  let enabled = true;
  let checks = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let longHoldTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const isHigh = (): boolean => {
    const { currentLevel, disabled } = guard.snapshot();
    return disabled !== true && currentLevel !== 'normal';
  };
  const set = (next: boolean): void => {
    if (next === held) return;
    held = next;
    log(
      next
        ? 'Holding new turns: core-daemon memory is high'
        : 'Core-daemon memory no longer holds new turns',
    );
    clearInterval(longHoldTimer);
    if (next) {
      let minutes = 0;
      longHoldTimer = setInterval(() => {
        minutes += LONG_HOLD_LOG_MINUTES;
        log(
          `New turns are still waiting for core-daemon memory after ${minutes} minutes`,
        );
      }, LONG_HOLD_LOG_MINUTES * 60_000);
      longHoldTimer.unref();
    }
    listeners.notify();
  };
  const check = async (): Promise<void> => {
    clearTimeout(timer);
    checks += 1;
    const own = checks;
    if (!isHigh()) {
      set(false);
      return;
    }
    const read = await isEnabled().catch(() => enabled);
    if (disposed || own !== checks) return;
    enabled = read;
    const high = isHigh();
    set(high && enabled);
    if (!high) return;
    timer = setTimeout(() => void check(), OWN_MEMORY_CHECK_MS);
    timer.unref();
  };

  const stopLevel = guard.onLevelChange(() => void check());
  void check();

  return {
    isHeld: () => held,
    subscribe: listeners.subscribe,
    dispose: () => {
      disposed = true;
      stopLevel();
      clearTimeout(timer);
      clearInterval(longHoldTimer);
      listeners.clear();
      held = false;
    },
  };
}
