import {
  CLOUD_SESSION_TERMINAL_KEEPALIVE_INTERVAL_MS,
  CLOUD_SESSION_TERMINAL_KEEPALIVE_MAX_IDLE_MS,
  isCloudSandboxNotAwakeCode,
  type CloudSessionTerminalKeepaliveResult,
  type CloudSandboxNotAwakeCode,
} from '@canopy/protocol/cloud-session';
import {
  CloudTerminalRequestError,
  type CloudTerminalApi,
} from './sandbox-terminal-api';
export type SandboxTerminalKeepaliveEvent =
  | {
      readonly kind: 'result';
      readonly result: CloudSessionTerminalKeepaliveResult;
    }
  | {
      readonly kind: 'asleep';
      readonly code: CloudSandboxNotAwakeCode | 'SANDBOX_NOT_RUNNING';
    }
  | { readonly kind: 'access-denied'; readonly error: Error }
  | { readonly kind: 'error'; readonly error: Error };
export interface SandboxTerminalKeepaliveVisibility {
  isHidden(): boolean;
  subscribe(listener: () => void): () => void;
}
export interface SandboxTerminalKeepaliveDriver {
  afterMint(): void;
  register(terminalId: string): () => void;
  noteActivity(): void;
  probe(): void;
  invalidateProbe(): void;
  readonly polling: boolean;
  dispose(): void;
}
function defaultVisibility(): SandboxTerminalKeepaliveVisibility {
  return {
    isHidden: (): boolean =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden',
    subscribe(listener): () => void {
      if (typeof document === 'undefined') return (): void => {};
      document.addEventListener('visibilitychange', listener);
      return (): void =>
        document.removeEventListener('visibilitychange', listener);
    },
  };
}
export function createSandboxTerminalKeepaliveDriver(deps: {
  readonly chatId: string;
  readonly api: CloudTerminalApi;
  readonly onEvent: (event: SandboxTerminalKeepaliveEvent) => void;
  readonly now?: () => number;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
  readonly intervalMs?: number;
  readonly visibility?: SandboxTerminalKeepaliveVisibility;
}): SandboxTerminalKeepaliveDriver {
  const now = deps.now ?? Date.now;
  const schedule = deps.setTimeout ?? globalThis.setTimeout;
  const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
  const interval =
    deps.intervalMs ?? CLOUD_SESSION_TERMINAL_KEEPALIVE_INTERVAL_MS;
  const visibility = deps.visibility ?? defaultVisibility();
  const terminals = new Set<string>();
  let disposed = false;
  let stopped = false;
  let generation = 0;
  let inFlight = false;
  let probing = false;
  let lastActivityAt = now();
  let lastTickAt = now();
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const polling = (): boolean => !disposed && !stopped && terminals.size > 0;
  const clearTimer = (): void => {
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
  };
  const stop = (): void => {
    generation += 1;
    inFlight = false;
    probing = false;
    clearTimer();
  };
  const arm = (delay = interval): void => {
    if (!polling() || visibility.isHidden() || timer !== undefined) return;
    timer = schedule(() => {
      timer = undefined;
      if (inFlight) arm();
      else void tick();
    }, delay);
  };
  const tick = async (probe = false): Promise<void> => {
    if (disposed || inFlight) return;
    const current = generation;
    inFlight = true;
    probing = probe;
    lastTickAt = now();
    const idleMs = Math.min(
      Math.max(0, now() - lastActivityAt),
      CLOUD_SESSION_TERMINAL_KEEPALIVE_MAX_IDLE_MS,
    );
    try {
      const result = await deps.api.keepalive(deps.chatId, { idleMs });
      if (current !== generation) return;
      if (!result.running) {
        stopped = true;
        stop();
        deps.onEvent({ kind: 'asleep', code: 'SANDBOX_NOT_RUNNING' });
      } else deps.onEvent({ kind: 'result', result });
    } catch (error: unknown) {
      if (current !== generation) return;
      if (
        error instanceof CloudTerminalRequestError &&
        error.status === 409 &&
        isCloudSandboxNotAwakeCode(error.code)
      ) {
        stopped = true;
        stop();
        deps.onEvent({ kind: 'asleep', code: error.code });
      } else if (
        error instanceof CloudTerminalRequestError &&
        [401, 403, 404].includes(error.status)
      ) {
        stopped = true;
        stop();
        deps.onEvent({ kind: 'access-denied', error });
      } else {
        deps.onEvent({
          kind: 'error',
          error:
            error instanceof Error
              ? error
              : new Error('Terminal keepalive failed'),
        });
      }
    } finally {
      if (current === generation) {
        inFlight = false;
        probing = false;
        arm();
      }
    }
  };
  const unsubscribe = visibility.subscribe((): void => {
    if (disposed) return;
    if (visibility.isHidden()) {
      clearTimer();
      return;
    }
    if (!polling()) return;
    const remaining = interval - (now() - lastTickAt);
    if (remaining <= 0 && !inFlight) {
      clearTimer();
      void tick();
    } else arm(Math.max(0, remaining));
  });
  return {
    afterMint(): void {
      if (disposed) return;
      generation += 1;
      inFlight = false;
      probing = false;
      stopped = false;
      lastActivityAt = now();
      void tick();
    },
    register(terminalId): () => void {
      if (disposed) return (): void => {};
      const wasEmpty = terminals.size === 0;
      terminals.add(terminalId);
      if (wasEmpty) {
        lastTickAt = now();
        arm();
      }
      let released = false;
      return (): void => {
        if (released || disposed) return;
        released = true;
        terminals.delete(terminalId);
        if (terminals.size === 0) stop();
      };
    },
    noteActivity(): void {
      if (!disposed) lastActivityAt = now();
    },
    probe(): void {
      if (!disposed && !stopped) void tick(true);
    },
    invalidateProbe(): void {
      if (disposed || !probing) return;
      generation += 1;
      inFlight = false;
      probing = false;
    },
    get polling(): boolean {
      return polling();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      stop();
      terminals.clear();
      unsubscribe();
    },
  };
}
