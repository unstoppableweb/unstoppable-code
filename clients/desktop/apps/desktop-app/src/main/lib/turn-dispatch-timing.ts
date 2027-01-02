export const TURN_DISPATCH_PHASES = [
  'prompt_commit',
  'auth_preflight',
  'org_memory',
  'local_memory',
  'active_plan',
  'dispatch_metadata',
  'session_config',
  'session_reuse',
  'session_create',
  'scope_lease',
  'observability',
  'live_setters',
  'turn_capture',
  'enqueue',
] as const;

export type TurnDispatchPhase = (typeof TURN_DISPATCH_PHASES)[number];

export class TurnDispatchTiming {
  private readonly now: () => number;
  private readonly phaseElapsedMs = new Map<TurnDispatchPhase, number>();
  constructor(now: () => number = (): number => performance.now()) {
    this.now = now;
  }

  async measure<T>(
    phase: TurnDispatchPhase,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const startedAt = this.now();
    try {
      return await operation();
    } finally {
      this.addPhaseDuration(phase, this.now() - startedAt);
    }
  }

  private addPhaseDuration(phase: TurnDispatchPhase, elapsedMs: number): void {
    this.phaseElapsedMs.set(
      phase,
      (this.phaseElapsedMs.get(phase) ?? 0) + Math.max(0, elapsedMs),
    );
  }
}
