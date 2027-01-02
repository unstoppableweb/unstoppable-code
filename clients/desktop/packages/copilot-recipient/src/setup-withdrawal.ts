export function stepTimedOutMessage(timeoutMs: number): string {
  return `Step timed out after ${timeoutMs / 60_000} minute(s)`;
}

export type WithdrawalReason = 'cancelled' | 'timeout';

export interface SetupWithdrawal {
  readonly signal: AbortSignal;
  readonly reason: WithdrawalReason | undefined;
  readonly withdrawn: boolean;
  race<T>(work: Promise<T>): Promise<T | typeof SETUP_WITHDRAWN>;
  release(): void;
}

export const SETUP_WITHDRAWN: unique symbol = Symbol('setup-withdrawn');

export function createSetupWithdrawal(
  callerSignal: AbortSignal,
  remainingMs: number,
): SetupWithdrawal {
  const controller = new AbortController();
  const state: { reason: WithdrawalReason | undefined } = { reason: undefined };
  const onCallerAbort = (): void => {
    state.reason ??= 'cancelled';
    controller.abort();
  };
  if (callerSignal.aborted) onCallerAbort();
  else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (remainingMs <= 0) {
    state.reason ??= 'timeout';
    controller.abort();
  } else {
    timer = setTimeout(() => {
      state.reason ??= 'timeout';
      controller.abort();
    }, remainingMs);
  }
  const attached = new Set<() => void>();
  return {
    signal: controller.signal,
    get reason(): WithdrawalReason | undefined {
      return state.reason;
    },
    get withdrawn(): boolean {
      return controller.signal.aborted;
    },
    async race<T>(work: Promise<T>): Promise<T | typeof SETUP_WITHDRAWN> {
      if (controller.signal.aborted) {
        void work.catch(() => undefined);
        return SETUP_WITHDRAWN;
      }
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<typeof SETUP_WITHDRAWN>((resolve) => {
            onAbort = (): void => {
              void work.catch(() => undefined);
              resolve(SETUP_WITHDRAWN);
            };
            attached.add(onAbort);
            controller.signal.addEventListener('abort', onAbort, {
              once: true,
            });
          }),
        ]);
      } finally {
        if (onAbort) {
          controller.signal.removeEventListener('abort', onAbort);
          attached.delete(onAbort);
        }
      }
    },
    release(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      callerSignal.removeEventListener('abort', onCallerAbort);
      attached.forEach((listener) => {
        controller.signal.removeEventListener('abort', listener);
      });
      attached.clear();
    },
  };
}
