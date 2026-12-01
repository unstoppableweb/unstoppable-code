interface CircuitState {
  failureTimes: number[];
  openedAt: number | null;
  halfOpenProbeInFlight: boolean;
}

export interface DigestModelCircuitBreakerOptions {
  failureThreshold?: number;
  failureWindowMs?: number;
  cooldownMs?: number;
  now?: () => number;
}

/** Process-local protection against repeatedly waiting on an unhealthy model. */
export class DigestModelCircuitBreaker {
  private readonly states = new Map<string, CircuitState>();
  private readonly failureThreshold: number;
  private readonly failureWindowMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: DigestModelCircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.failureWindowMs = options.failureWindowMs ?? 5 * 60_000;
    this.cooldownMs = options.cooldownMs ?? 2 * 60_000;
    this.now = options.now ?? Date.now;
  }

  tryAcquire(model: string): boolean {
    const state = this.states.get(model);
    if (state?.openedAt === null || state === undefined) return true;
    if (this.now() - state.openedAt < this.cooldownMs) return false;
    if (state.halfOpenProbeInFlight) return false;
    state.halfOpenProbeInFlight = true;
    return true;
  }

  recordSuccess(model: string): void {
    this.states.delete(model);
  }

  /** Release a probe without treating a semantic response as provider health. */
  recordNeutral(model: string): void {
    const state = this.states.get(model);
    if (state !== undefined) state.halfOpenProbeInFlight = false;
  }

  recordRetryableFailure(model: string): void {
    const now = this.now();
    const prior = this.states.get(model) ?? {
      failureTimes: [],
      openedAt: null,
      halfOpenProbeInFlight: false,
    };
    if (prior.openedAt !== null) {
      this.states.set(model, {
        failureTimes: [now],
        openedAt: now,
        halfOpenProbeInFlight: false,
      });
      return;
    }
    const failureTimes = prior.failureTimes
      .filter((timestamp) => now - timestamp <= this.failureWindowMs)
      .concat(now);
    this.states.set(model, {
      failureTimes,
      openedAt: failureTimes.length >= this.failureThreshold ? now : null,
      halfOpenProbeInFlight: false,
    });
  }
}

export const digestModelCircuitBreaker = new DigestModelCircuitBreaker();
