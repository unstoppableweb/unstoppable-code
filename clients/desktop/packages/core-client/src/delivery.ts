import { CanopyClientError, toCanopyClientError } from './errors';

export const CANOPY_CONNECTION_DEFAULTS = Object.freeze({
  connectTimeoutMs: 10_000,
  deliveryTimeoutMs: 30_000,
  retryInitialDelayMs: 1_000,
  retryMaxDelayMs: 8_000,
});

export type CanopyReplayDirective = 'same_request' | 'same_idempotency_key';

export interface CanopyDeliveryAttempt {
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
}

export interface CanopyDeliveryOptions<T> {
  readonly replay: CanopyReplayDirective;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly current?: () => boolean;
  readonly isFinal?: (error: CanopyClientError) => boolean;
  readonly release?: (value: T) => void;
  readonly accept?: (value: T) => void;
  readonly onRetry?: (error: CanopyClientError) => void;
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const NEVER_RETRIED = new Set([
  'cancelled',
  'unauthenticated',
  'permission_denied',
]);
const ignore = (): void => {};

function staleDestination(): CanopyClientError {
  return new CanopyClientError({
    kind: 'failed_precondition',
    message: 'The delivery destination changed.',
    retry: { kind: 'after_refresh', resource: 'destination' },
  });
}

export interface CanopyDeliveryScopeOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly messages?: { readonly cancelled: string; readonly timedOut: string };
}

export class CanopyDeliveryScope {
  failure: CanopyClientError | undefined;
  retried: CanopyClientError | undefined;
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly failed: Promise<never> = new Promise((_, reject) =>
    this.signal.addEventListener(
      'abort',
      () => reject(toCanopyClientError(this.signal.reason)),
      { once: true },
    ),
  );
  private readonly expiresAt: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly messages: NonNullable<
    CanopyDeliveryScopeOptions['messages']
  >;
  private readonly onAbort = (): void =>
    this.fail(
      new CanopyClientError({
        kind: 'cancelled',
        message: this.messages.cancelled,
        retry: { kind: 'never' },
      }),
    );

  constructor(private readonly options: CanopyDeliveryScopeOptions) {
    this.failed.catch(ignore);
    this.messages = options.messages ?? {
      cancelled: 'Delivery was cancelled.',
      timedOut: 'Delivery timed out.',
    };
    const timeoutMs = Math.min(options.timeoutMs, MAX_TIMER_MS);
    this.expiresAt = performance.now() + timeoutMs;
    this.timer = setTimeout(() => this.expire(), timeoutMs);
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
    if (options.signal?.aborted) this.onAbort();
  }

  remainingMs(): number {
    const remaining = Math.ceil(this.expiresAt - performance.now());
    if (remaining < 1) this.expire();
    return Math.max(0, remaining);
  }

  check(): void {
    if (this.failure) throw this.failure;
  }

  async guard<T>(work: Promise<T>, release: (value: T) => void): Promise<T> {
    let value: T;
    try {
      value = await Promise.race([work, this.failed]);
    } catch (error) {
      this.remainingMs();
      if (this.failure) void work.then(release, ignore);
      throw this.failure ?? error;
    }
    this.remainingMs();
    if (!this.failure) return value;
    release(value);
    throw this.failure;
  }

  wait(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.min(ms, MAX_TIMER_MS));
    });
    return this.guard(elapsed, ignore).finally(() => clearTimeout(timer));
  }

  expire(): void {
    this.fail(
      new CanopyClientError({
        kind: 'deadline_exceeded',
        message: this.messages.timedOut,
        retry: this.retried?.payload.retry ?? { kind: 'never' },
      }),
    );
  }

  fail(error: CanopyClientError): void {
    if (this.failure) return;
    this.failure = error;
    this.controller.abort(error);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.options.signal?.removeEventListener('abort', this.onAbort);
  }
}

function replayDelayMs(
  failure: CanopyClientError,
  replay: CanopyReplayDirective,
  attempt: number,
): number | null {
  const { kind, retry } = failure.payload;
  if (retry.kind !== replay || NEVER_RETRIED.has(kind)) return null;
  const { retryInitialDelayMs, retryMaxDelayMs } = CANOPY_CONNECTION_DEFAULTS;
  const backoff = retryInitialDelayMs * 2 ** (attempt - 1);
  return Math.max(retry.delayMs ?? 0, Math.min(retryMaxDelayMs, backoff));
}

function notify(
  onRetry: ((error: CanopyClientError) => void) | undefined,
  failure: CanopyClientError,
): void {
  try {
    onRetry?.(failure);
  } catch {}
}

export async function deliverCanopy<T>(
  run: (attempt: CanopyDeliveryAttempt) => Promise<T>,
  options: CanopyDeliveryOptions<T>,
): Promise<T> {
  const {
    current = (): boolean => true,
    isFinal = (): boolean => false,
    release = ignore,
  } = options;
  const scope = new CanopyDeliveryScope({
    timeoutMs:
      options.timeoutMs ?? CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs,
    signal: options.signal,
  });
  const { signal } = scope;
  const remainingMs = (): number => scope.remainingMs();
  try {
    for (let attempt = 1; ; attempt += 1) {
      scope.check();
      if (!current()) throw staleDestination();
      let outcome: { value: T } | { failure: CanopyClientError };
      try {
        const work = run({ attempt, signal, remainingMs });
        outcome = { value: await scope.guard(work, release) };
      } catch (error) {
        outcome = { failure: toCanopyClientError(error) };
      }
      scope.check();
      if (!current()) {
        if ('value' in outcome) release(outcome.value);
        throw staleDestination();
      }
      if ('value' in outcome) {
        scope.dispose();
        options.accept?.(outcome.value);
        return outcome.value;
      }
      const { failure } = outcome;
      const delay = isFinal(failure)
        ? null
        : replayDelayMs(failure, options.replay, attempt);
      if (delay === null) throw failure;
      scope.retried = failure;
      if (delay >= remainingMs()) scope.expire();
      scope.check();
      notify(options.onRetry, failure);
      await scope.wait(delay);
    }
  } finally {
    scope.dispose();
  }
}
