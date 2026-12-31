import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';
import type { CanopyHandlerContext } from '../../runtime/types';

export const MAX_KEYED_OUTCOMES = 512;

export class KeyedOutcomes<T> {
  constructor(
    private readonly options: {
      reusedError: () => Error;
      max?: number;
      forget?: (error: unknown) => boolean;
    },
  ) {}

  private readonly outcomes = new Map<
    string,
    { fingerprint: string; outcome: Promise<T> }
  >();

  private readonly settled = new WeakSet<Promise<T>>();

  run(
    context: CanopyHandlerContext,
    params: unknown,
    start: () => Promise<T>,
  ): Promise<T> {
    const key = context.metadata.idempotencyKey;
    if (key === undefined) return start();
    const id = `${context.caller.principalId}\0${key}`;
    const fingerprint = createHash('sha256')
      .update(stableStringify(params) ?? 'null')
      .digest('hex');
    const existing = this.outcomes.get(id);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return Promise.reject(this.options.reusedError());
      return existing.outcome;
    }
    const outcome = start();
    this.outcomes.set(id, { fingerprint, outcome });
    outcome.catch((error: unknown) => {
      if (
        this.options.forget?.(error) &&
        this.outcomes.get(id)?.outcome === outcome
      )
        this.outcomes.delete(id);
    });
    const settle = (): void => {
      this.settled.add(outcome);
      this.trim();
    };
    outcome.then(settle, settle);
    this.trim();
    return outcome;
  }

  private trim(): void {
    for (const [id, entry] of this.outcomes) {
      if (this.outcomes.size <= (this.options.max ?? MAX_KEYED_OUTCOMES))
        return;
      if (this.settled.has(entry.outcome)) this.outcomes.delete(id);
    }
  }
}
