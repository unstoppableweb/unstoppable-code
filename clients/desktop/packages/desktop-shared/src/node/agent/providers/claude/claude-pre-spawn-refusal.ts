import { isRecord } from '@canopy/execution-engine/execution-types';
import { REFUSED_BEFORE_START_FIELD } from '@canopy/desktop-shared/types';

/**
 * Whether a prompt has been queued on a Claude session, and a way to wait for
 * the first one. The session resolves AI Credits routing as soon as it is
 * created, while the dispatch is still preparing the turn, so a refusal can be
 * decided before any turn exists to carry it (CAN-10866).
 */
export interface FirstPromptSignal {
  /** Whether `sendMessage` has queued a prompt on this session. */
  queued(): boolean;
  /** Whether the session was aborted (stopped, cancelled or destroyed). */
  closed(): boolean;
  /**
   * Settles on the next microtask after the first prompt is queued (`true`) or
   * the session is aborted (`false`), whichever comes first. Never settles
   * inside `sendMessage` itself, so the dispatch finishes its synchronous send
   * before any refusal reaches its run.
   */
  wait(): Promise<boolean>;
  /** Called by `sendMessage` once its prompt is queued. */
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

/** The session was aborted before any prompt arrived: nobody to tell. */
export const PRE_SPAWN_SESSION_CLOSED = 'pre-spawn-session-closed';

type PreSpawnEmit = (data: unknown) => void | Promise<void>;

/** Marks a pre-spawn refusal so the renderer never reads it as an expiry. */
function stampRefusedBeforeStart(data: unknown): unknown {
  return isRecord(data) && data.type === 'error'
    ? { ...data, [REFUSED_BEFORE_START_FIELD]: true }
    : data;
}

/**
 * Resolve routing so a refusal always reaches the turn it refuses (CAN-10866).
 *
 * `resolve` emits only before it returns `abort`: each emission is part of a
 * refusal. Every emission is held until a prompt is queued, then emitted in
 * order, its errors stamped as refused before start; the session tags them
 * with that prompt's turn. A refusal decided before any prompt existed is
 * provisional: once a prompt is queued, routing is resolved again for it, so a
 * credit top-up, sign-in or gateway change in between is honoured. A throw
 * (for example a failed gateway check) is a refusal too, unless the session
 * was aborted, which the caller treats as a cancellation.
 */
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
