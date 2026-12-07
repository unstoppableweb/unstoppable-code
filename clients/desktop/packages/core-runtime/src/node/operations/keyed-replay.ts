import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { KeyedOutcomes } from './keyed-outcomes';

/** An operation family whose keyed writes share this replay contract. */
export type KeyedReplayFamily = 'core.workEntry' | 'core.sidebar';

/**
 * Keyed replay for a family's writes (CAN-4727), kept in memory for the
 * process lifetime: a same-key repeat with the same params gets the first
 * outcome, other params `<family>.idempotencyKeyReused`, and a repeat while
 * the first attempt runs `<family>.requestInProgress`. A failure before any
 * persisted change records nothing, so the same key runs again.
 */
export class CoreKeyedReplay<T> {
  private readonly unrecorded = new WeakSet<object>();
  private readonly running = new Map<string, string>();
  private readonly outcomes = new KeyedOutcomes<T>({
    reusedError: (): CanopyOperationError => this.reusedError(),
    forget: (error): boolean =>
      typeof error === 'object' && error !== null && this.unrecorded.has(error),
  });

  public constructor(private readonly family: KeyedReplayFamily) {}

  run(
    context: CanopyHandlerContext,
    params: unknown,
    start: (markPersisted: () => void) => Promise<T>,
  ): Promise<T> {
    let persisted = false;
    const attempt = (): Promise<T> =>
      start(() => {
        persisted = true;
      }).catch((error: unknown) => {
        if (!persisted && typeof error === 'object' && error !== null)
          this.unrecorded.add(error);
        throw error;
      });
    const key = context.metadata.idempotencyKey;
    if (key === undefined) return attempt();
    const id = `${context.caller.principalId}\0${key}`;
    const fingerprint = createHash('sha256')
      .update(stableStringify(params) ?? 'null')
      .digest('hex');
    const inFlight = this.running.get(id);
    if (inFlight !== undefined)
      return Promise.reject(
        inFlight === fingerprint
          ? new CanopyOperationError({
              kind: 'unavailable',
              code: `${this.family}.requestInProgress`,
              message: 'Another attempt with this key is still running.',
              retry: { kind: 'same_idempotency_key' },
            })
          : this.reusedError(),
      );
    this.running.set(id, fingerprint);
    const outcome = this.outcomes.run(context, params, attempt);
    const settle = (): void => {
      this.running.delete(id);
    };
    outcome.then(settle, settle);
    return outcome;
  }

  private reusedError(): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'conflict',
      code: `${this.family}.idempotencyKeyReused`,
      message: 'This idempotency key was used with different params.',
      retry: { kind: 'never' },
    });
  }
}
