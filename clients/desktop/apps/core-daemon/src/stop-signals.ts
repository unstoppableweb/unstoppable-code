import { AsyncResource } from 'node:async_hooks';
import { setImmediate as nextLoopTurn } from 'node:timers/promises';

const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

export interface StopSignalHost {
  on(signal: (typeof STOP_SIGNALS)[number], listener: () => void): unknown;
}

export interface StopRequests {
  readonly signal: AbortSignal;
  next(idle: Promise<unknown>): Promise<string>;
}

export function listenForStopSignals(host: StopSignalHost): StopRequests {
  const cancellation = new AbortController();
  let received: string | undefined;
  let waiting: ((reason: string) => void) | undefined;
  const stop = AsyncResource.bind((signal: string): void => {
    received ??= `signal ${signal}`;
    cancellation.abort();
    waiting?.(received);
  });
  for (const signal of STOP_SIGNALS) host.on(signal, () => stop(signal));
  return {
    signal: cancellation.signal,
    next: (idle) =>
      received === undefined
        ? new Promise<string>((resolve) => {
            waiting = resolve;
            void idle.then((reason) =>
              resolve(typeof reason === 'string' ? reason : 'idle'),
            );
          })
        : Promise.resolve(received),
  };
}

export async function deliverPendingSignals(): Promise<void> {
  await nextLoopTurn();
  await nextLoopTurn();
}
