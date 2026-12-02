import { CanopyOperationError } from '@canopy/core-runtime';

/*
 * One admission check for a document the daemon owns (CAN-8139): every write
 * path asks the latch first, and reads never do. It starts closed. The host
 * admits its own load writes (format migrations, the generation stamp) once
 * the owner-flip activation lets it write, then opens the latch to clients.
 * A refused write gets a definite, typed `unavailable` answer: nothing was
 * written, so a client's outbox holds the save and sends it again.
 */

/** Who is writing: the host's own load step, or a client's request. */
export type WriteLatchWriter = 'host' | 'client';

export type WriteLatchState = 'closed' | 'host' | 'open';

export interface WriteLatch {
  /** Throws the typed refusal unless `writer` is admitted. */
  admit(writer: WriteLatchWriter): void;
  /** Lets the host's own writes through; clients stay refused. */
  admitHost(): void;
  /** Lets every write through. Never closes again. */
  open(): void;
  state(): WriteLatchState;
}

export interface WriteLatchOptions {
  /** The refusal's message, for the person whose save waits. */
  readonly message: string;
  /**
   * The refusal's `details.reason`, which a client reads to tell it from an
   * unknown outcome once the dispatcher answers it with the same key.
   */
  readonly reason: string;
  /** Called after a refusal of a client's write; must not throw. */
  readonly onRefused?: () => void;
}

export function createWriteLatch(options: WriteLatchOptions): WriteLatch {
  let state: WriteLatchState = 'closed';
  return {
    admit(writer): void {
      if (state === 'open' || (writer === 'host' && state === 'host')) return;
      if (writer === 'client') options.onRefused?.();
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: options.message,
        details: { reason: options.reason },
        // Definite: never `never`, which a client reads as an unknown outcome.
        retry: { kind: 'same_request' },
      });
    },
    admitHost(): void {
      if (state === 'closed') state = 'host';
    },
    open(): void {
      state = 'open';
    },
    state: () => state,
  };
}
