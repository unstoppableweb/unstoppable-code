import type { ExplorerMemoryTarget } from '@canopy/protocol/canopy-core';
import {
  ConsolidationHygieneTracker,
  type ConsolidationSchedulerState,
  type ConsolidationStaleAlert,
} from './hygiene';
import type { ConsolidationRunResultKind } from './ports';

export const CONSOLIDATION_SCHEDULER_DEBOUNCE_MS = 5 * 60_000;
export const CONSOLIDATION_SCHEDULER_HOURLY_CAP_MS = 60 * 60_000;
export const CONSOLIDATION_SCHEDULER_SWEEP_MS = 60 * 60_000;

/** Background consolidation never schedules Bot memory (CAN-9910 O6). */
export type ScheduledConsolidationTarget = Exclude<
  ExplorerMemoryTarget,
  { scope: 'bot' }
>;

/**
 * What the desktop owner says about its chats. `reachable: false` means no
 * owner answered; the scheduler then runs nothing (fails closed).
 */
export interface ConsolidationSchedulerHostState {
  readonly reachable: boolean;
  /** Global: no chat on the desktop is busy (CAN-9910 O6 Q2). */
  readonly idle: boolean;
  readonly learnFromChats: boolean;
}

export interface ConsolidationSchedulerInput {
  readonly inputHash: string;
  readonly clean: boolean;
  readonly omittedImportFiles: number;
}

export interface ConsolidationSchedulerRunOutcome {
  readonly result: ConsolidationRunResultKind;
  readonly reason?: string | null;
  readonly unresolvedLinks: number;
}

export interface ConsolidationSchedulerPorts {
  hostState(signal: AbortSignal): Promise<ConsolidationSchedulerHostState>;
  memoryEnabled(): Promise<boolean>;
  /** The user scope and every listed project scope. */
  scopes(): Promise<readonly ScheduledConsolidationTarget[]>;
  /** Watches a scope's folder; resolves to its unsubscribe. */
  watch?(
    target: ScheduledConsolidationTarget,
    onDirty: () => void,
  ): Promise<() => void>;
  /** Where the scope lives now (replica or device-local); null skips it. */
  scopeDir(target: ScheduledConsolidationTarget): string | null;
  isReplica(scopeDir: string): boolean;
  readState(scopeDir: string): Promise<ConsolidationSchedulerState | null>;
  collectInput(scopeDir: string): Promise<ConsolidationSchedulerInput>;
  learnBefore?(
    target: ScheduledConsolidationTarget,
    signal: AbortSignal,
  ): Promise<void>;
  /** One run through the daemon's own run path (tracker, lock, outcome). */
  run(
    target: ScheduledConsolidationTarget,
    scopeDir: string,
    shouldContinue: () => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<ConsolidationSchedulerRunOutcome>;
  warn(message: string, code: string): void;
  onStaleAlert?(alert: ConsolidationStaleAlert): void;
  now?(): number;
  /** Test seam: shorter debounce, hourly cap and sweep. */
  readonly timing?: {
    readonly debounceMs?: number;
    readonly hourlyCapMs?: number;
    readonly sweepMs?: number;
  };
}

export interface ConsolidationScheduler {
  start(): void;
  stop(): void;
  /** Arms the scope after the debounce (dirt, an import, a learn commit). */
  request(target: ScheduledConsolidationTarget): void;
  /** Arms a sync-dropped run again after `delayMs`, clearing its hourly stamp. */
  retry(target: ScheduledConsolidationTarget, delayMs: number): void;
}

const keyOf = (target: ScheduledConsolidationTarget): string =>
  target.scope === 'user' ? 'user' : `workspace:${target.workspaceId}`;

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Daemon-side background consolidation (CAN-9910 O6): 5-minute debounce, at
 * most one run per scope per hour, skips clean or unchanged input, and only
 * runs while every desktop chat is idle. Cancellation is pulled: the run asks
 * again before the helper call and before it commits.
 */
export function createConsolidationScheduler(
  ports: ConsolidationSchedulerPorts,
): ConsolidationScheduler {
  const now = (): number => ports.now?.() ?? Date.now();
  const debounceMs =
    ports.timing?.debounceMs ?? CONSOLIDATION_SCHEDULER_DEBOUNCE_MS;
  const hourlyCapMs =
    ports.timing?.hourlyCapMs ?? CONSOLIDATION_SCHEDULER_HOURLY_CAP_MS;
  const sweepMs = ports.timing?.sweepMs ?? CONSOLIDATION_SCHEDULER_SWEEP_MS;
  const hygiene = new ConsolidationHygieneTracker((alert) =>
    ports.onStaleAlert?.(alert),
  );
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const epochs = new Map<string, number>();
  const inFlight = new Set<string>();
  const pending = new Map<string, ScheduledConsolidationTarget>();
  const lastRunAt = new Map<string, number>();
  const watches = new Map<string, () => void>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let stopController = new AbortController();
  let started = false;

  const epochOf = (key: string): number => epochs.get(key) ?? 0;
  const cancel = (key: string): void => {
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
    epochs.set(key, epochOf(key) + 1);
  };

  const arm = (target: ScheduledConsolidationTarget, delayMs: number): void => {
    if (!started) return;
    const key = keyOf(target);
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(
      () => {
        timers.delete(key);
        void attempt(target);
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    timers.set(key, timer);
  };

  const current = (key: string, epoch: number): boolean =>
    started && epochOf(key) === epoch;

  const mayWrite = async (key: string, epoch: number): Promise<boolean> => {
    if (!current(key, epoch)) return false;
    const host = await ports.hostState(stopController.signal).catch(() => null);
    if (!host?.reachable || !host.idle || !current(key, epoch)) return false;
    const enabled = await ports.memoryEnabled().catch(() => false);
    return enabled && current(key, epoch);
  };

  const staleCheck = async (
    scopeDir: string,
    state?: ConsolidationSchedulerState | null,
  ): Promise<void> => {
    if (!started || ports.isReplica(scopeDir)) return;
    const read =
      state !== undefined
        ? state
        : await ports.readState(scopeDir).catch(() => null);
    if (started) hygiene.evaluateStaleAlert(scopeDir, read);
  };

  const attempt = async (
    target: ScheduledConsolidationTarget,
  ): Promise<void> => {
    if (!started) return;
    const key = keyOf(target);
    if (inFlight.has(key)) {
      pending.set(key, target);
      return;
    }
    const epoch = epochOf(key);
    const signal = stopController.signal;
    let scopeDir: string | null = null;
    inFlight.add(key);
    try {
      const host = await ports.hostState(signal);
      // No owner answer: nothing runs; dirt, a retry or the sweep re-arms.
      if (!host.reachable || !current(key, epoch)) return;
      if (!host.idle) {
        arm(target, debounceMs);
        return;
      }
      if (!(await ports.memoryEnabled().catch(() => false))) {
        for (const timerKey of Array.from(timers.keys())) cancel(timerKey);
        return;
      }
      const since = (at: number): number => now() - at;
      const inMemory = lastRunAt.get(key) ?? 0;
      if (since(inMemory) < hourlyCapMs) {
        arm(target, hourlyCapMs - since(inMemory));
        return;
      }
      scopeDir = ports.scopeDir(target);
      if (scopeDir === null) return;
      const state = await ports.readState(scopeDir);
      await staleCheck(scopeDir, state);
      const persisted =
        state?.lastConsolidatedAt === undefined
          ? 0
          : Date.parse(state.lastConsolidatedAt);
      const mostRecent = Math.max(
        inMemory,
        Number.isFinite(persisted) ? persisted : 0,
      );
      if (since(mostRecent) < hourlyCapMs) {
        arm(target, hourlyCapMs - since(mostRecent));
        return;
      }
      // Learning may write the first inbox note, so it runs before the
      // clean-input check. It never blocks ordinary consolidation.
      if (host.learnFromChats && ports.learnBefore) {
        await ports.learnBefore(target, signal).catch(() => {
          ports.warn(
            'Chat memory extraction failed; ordinary consolidation will continue.',
            'LOCAL_MEMORY_CHAT_LEARNING_FAILED',
          );
        });
        if (!(await mayWrite(key, epoch))) return;
      }
      const input = await ports.collectInput(scopeDir);
      if (input.clean || state?.lastInputHash === input.inputHash) return;
      if (!(await mayWrite(key, epoch))) return;
      lastRunAt.set(key, now());
      const dir = scopeDir;
      const outcome = await ports.run(
        target,
        dir,
        () => mayWrite(key, epoch),
        signal,
      );
      if (outcome.result === 'success') {
        hygiene.recordSuccess(dir);
        if (input.omittedImportFiles > 0 || outcome.unresolvedLinks > 0) {
          arm(target, hourlyCapMs);
        }
        return;
      }
      if (outcome.reason === 'partial-output') {
        arm(target, hourlyCapMs);
      }
      if (outcome.result !== 'skipped') await staleCheck(dir);
    } catch (error) {
      lastRunAt.set(key, now());
      ports.warn(
        reasonOf(error),
        'LOCAL_MEMORY_CONSOLIDATION_SCHEDULER_FAILED',
      );
      if (scopeDir !== null) await staleCheck(scopeDir).catch(() => undefined);
    } finally {
      inFlight.delete(key);
      const next = pending.get(key);
      pending.delete(key);
      if (next && started) void attempt(next);
    }
  };

  const request = (target: ScheduledConsolidationTarget): void =>
    arm(target, debounceMs);

  /** Watches scopes not yet watched; arms each scope at most once an hour. */
  const sweep = async (armAll: boolean): Promise<void> => {
    const targets = await ports.scopes().catch(() => []);
    for (const target of targets) {
      if (!started) return;
      const key = keyOf(target);
      if (ports.watch && !watches.has(key)) {
        watches.set(key, () => undefined);
        const unwatch = await ports
          .watch(target, () => request(target))
          .catch(() => null);
        if (unwatch === null) watches.delete(key);
        else if (!started) unwatch();
        else watches.set(key, unwatch);
      }
      if (armAll && !timers.has(key)) request(target);
    }
  };

  return {
    start(): void {
      if (started) return;
      started = true;
      stopController = new AbortController();
      void sweep(false);
      sweepTimer = setInterval(() => {
        void sweep(true);
      }, sweepMs);
      sweepTimer.unref?.();
    },
    stop(): void {
      if (!started) return;
      started = false;
      stopController.abort();
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = undefined;
      for (const key of new Set([...timers.keys(), ...inFlight])) cancel(key);
      pending.clear();
      for (const unwatch of watches.values()) unwatch();
      watches.clear();
    },
    request,
    retry(target, delayMs): void {
      lastRunAt.delete(keyOf(target));
      arm(target, delayMs);
    },
  };
}
