import { isRecord } from '@canopy/execution-engine/execution-types';
import { REFUSED_BEFORE_START_FIELD } from '@canopy/desktop-shared/types';

export interface FirstPromptSignal {
  queued(): boolean;
  closed(): boolean;
  wait(): Promise<boolean>;
  markQueued(): void;
}

export function createFirstPromptSignal(abort: AbortSignal): FirstPromptSignal {
  let queued = false;
  const waiters = new Set<(queued: boolean) => void>();
  const release = (value: boolean): void => {
    const pending = [...waiters];
    waiters.clear();
    for (const resolve of pending) resolve(value);
  };
  abort.addEventListener('abort', () => release(false), { once: true });
  return {
    queued: () => queued,
    closed: () => abort.aborted,
    wait: () => {
      if (queued) return Promise.resolve(true);
      if (abort.aborted) return Promise.resolve(false);
      return new Promise((resolve) => waiters.add(resolve));
    },
    markQueued: () => {
      if (queued) return;
      queued = true;
      release(true);
    },
  };
}

export const PRE_SPAWN_SESSION_CLOSED = 'pre-spawn-session-closed';

type PreSpawnEmit = (data: unknown) => void | Promise<void>;

function stampRefusedBeforeStart(data: unknown): unknown {
  return isRecord(data) && data.type === 'error'
    ? { ...data, [REFUSED_BEFORE_START_FIELD]: true }
    : data;
}

export async function resolveRoutingForQueuedPrompt<T, A extends string>(
  resolve: (emit: PreSpawnEmit) => Promise<T | A>,
  options: {
    abort: A;
    emit: PreSpawnEmit;
    firstPrompt: FirstPromptSignal;
    failureEvent: (error: unknown) => Record<string, unknown>;
  },
): Promise<T | A | typeof PRE_SPAWN_SESSION_CLOSED> {
  const { abort, firstPrompt } = options;
  const attempt = async (sink: PreSpawnEmit): Promise<T | A> => {
    try {
      return await resolve(sink);
    } catch (error: unknown) {
      if (firstPrompt.closed()) throw error;
      await sink(options.failureEvent(error));
      return abort;
    }
  };
  const emitRefusal = async (data: unknown): Promise<void> => {
    await options.emit(stampRefusedBeforeStart(data));
  };
  const held: unknown[] = [];
  const first = await attempt((data) => {
    held.push(data);
  });
  if (first !== abort || firstPrompt.queued()) {
    for (const data of held)
      await (first === abort ? emitRefusal(data) : options.emit(data));
    return first;
  }
  if (!(await firstPrompt.wait())) return PRE_SPAWN_SESSION_CLOSED;
  return attempt(emitRefusal);
}
