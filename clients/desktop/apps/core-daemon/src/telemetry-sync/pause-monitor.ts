import type { CoreConfigTelemetrySyncStatus } from '@canopy/protocol/canopy-core';

export type TelemetrySyncPausedReason = 'queue-stalled';

export const TELEMETRY_SYNC_STALL_THRESHOLD_MS = 6 * 60 * 60 * 1000;
export const TELEMETRY_SYNC_PAUSE_CONFIRMATION_MS = 15 * 60 * 1000;
export const TELEMETRY_SYNC_PAUSE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface TelemetrySyncHealthSnapshot {
  readonly sharingWanted: boolean;
  readonly pendingCount: number;
  readonly oldestPendingAt: string | null;
  readonly lastSyncedAt: string | null;
}

type DatedPendingItems<T> = ReadonlyMap<string, { readonly value: T }>;

export interface QueuedTelemetryWorktree {
  readonly turns: DatedPendingItems<{
    readonly startedAt: string;
    readonly completedAt?: string;
  }>;
  readonly pipelineRuns: DatedPendingItems<{
    readonly startedAt: string;
    readonly completedAt?: string;
  }>;
  readonly summarySnapshots: DatedPendingItems<{
    readonly generatedAt: string;
  }>;
}

function earliest(current: number | null, candidate: string): number | null {
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) return current;
  return current === null || ms < current ? ms : current;
}

export function oldestQueuedTelemetryItemAt(
  worktrees: readonly QueuedTelemetryWorktree[],
): string | null {
  let oldest: number | null = null;
  for (const worktree of worktrees) {
    for (const { value } of worktree.turns.values()) {
      oldest = earliest(oldest, value.completedAt ?? value.startedAt);
    }
    for (const { value } of worktree.pipelineRuns.values()) {
      oldest = earliest(oldest, value.completedAt ?? value.startedAt);
    }
    for (const { value } of worktree.summarySnapshots.values()) {
      oldest = earliest(oldest, value.generatedAt);
    }
  }
  return oldest === null ? null : new Date(oldest).toISOString();
}

function ageMs(iso: string | null, nowMs: number): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? nowMs - ms : null;
}

export function evaluateTelemetrySyncPause(
  snapshot: TelemetrySyncHealthSnapshot,
  nowMs: number,
): TelemetrySyncPausedReason | null {
  if (!snapshot.sharingWanted) return null;
  const oldestAge = ageMs(snapshot.oldestPendingAt, nowMs);
  if (oldestAge === null || oldestAge < TELEMETRY_SYNC_STALL_THRESHOLD_MS) {
    return null;
  }
  const syncedAge = ageMs(snapshot.lastSyncedAt, nowMs);
  if (syncedAge !== null && syncedAge < TELEMETRY_SYNC_STALL_THRESHOLD_MS) {
    return null;
  }
  return 'queue-stalled';
}

export interface TelemetrySyncPauseDiagnostic {
  readonly version: 1;
  readonly timestamp: string;
  readonly kind: 'telemetry_sync_paused' | 'telemetry_sync_resumed';
  readonly reason: 'queue_stalled';
  readonly telemetrySyncPausedMs?: number;
  readonly telemetrySyncPendingCount?: number;
  readonly telemetrySyncOldestPendingAgeMs?: number | null;
  readonly telemetrySyncLastSyncedAt?: string | null;
}

export interface TelemetrySyncPauseMonitorDeps {
  readonly service: {
    getHealthSnapshot(): TelemetrySyncHealthSnapshot;
    getRawStatus(): CoreConfigTelemetrySyncStatus;
    subscribeRawStatus(
      listener: (status: CoreConfigTelemetrySyncStatus) => void,
    ): () => void;
  };
  readonly recordDiagnostic: (record: TelemetrySyncPauseDiagnostic) => void;
  readonly now?: () => number;
  readonly confirmationMs?: number;
  readonly checkIntervalMs?: number;
}

function sameStatus(
  a: CoreConfigTelemetrySyncStatus,
  b: CoreConfigTelemetrySyncStatus,
): boolean {
  return (
    a.isSyncing === b.isSyncing &&
    a.pendingCount === b.pendingCount &&
    a.sharingActive === b.sharingActive &&
    a.lastSyncedAt === b.lastSyncedAt &&
    a.lastErrorAt === b.lastErrorAt &&
    a.lastError === b.lastError &&
    (a.pausedReason ?? null) === (b.pausedReason ?? null)
  );
}

/**
 * Watches the daemon telemetry sync engine, confirms stalls, records app
 * diagnostics, and composes `pausedReason` onto every published status.
 */
export class DaemonTelemetrySyncPauseMonitor {
  private readonly deps: TelemetrySyncPauseMonitorDeps;
  private readonly now: () => number;
  private readonly confirmationMs: number;
  private readonly checkIntervalMs: number;
  private started = false;
  private disposed = false;
  private candidate: TelemetrySyncPausedReason | null = null;
  private candidateSinceMs = 0;
  private paused: TelemetrySyncPausedReason | null = null;
  private pausedSinceMs = 0;
  private serviceStatus: CoreConfigTelemetrySyncStatus;
  private lastEmitted: CoreConfigTelemetrySyncStatus | null = null;
  private readonly listeners = new Set<
    (status: CoreConfigTelemetrySyncStatus) => void
  >();
  private interval: ReturnType<typeof setInterval> | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribes: Array<() => void> = [];

  constructor(deps: TelemetrySyncPauseMonitorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.confirmationMs =
      deps.confirmationMs ?? TELEMETRY_SYNC_PAUSE_CONFIRMATION_MS;
    this.checkIntervalMs =
      deps.checkIntervalMs ?? TELEMETRY_SYNC_PAUSE_CHECK_INTERVAL_MS;
    this.serviceStatus = deps.service.getRawStatus();
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.unsubscribes.push(
      this.deps.service.subscribeRawStatus((status) => {
        this.serviceStatus = status;
        this.evaluate();
      }),
    );
    this.interval = setInterval(() => {
      this.evaluate();
    }, this.checkIntervalMs);
    this.interval.unref?.();
    this.evaluate();
  }

  getStatus(): CoreConfigTelemetrySyncStatus {
    return { ...this.serviceStatus, pausedReason: this.paused };
  }

  subscribeStatus(
    listener: (status: CoreConfigTelemetrySyncStatus) => void,
  ): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    if (this.interval !== null) clearInterval(this.interval);
    this.interval = null;
    this.clearConfirmTimer();
    this.listeners.clear();
  }

  private clearConfirmTimer(): void {
    if (this.confirmTimer !== null) clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
  }

  private evaluate(): void {
    if (this.disposed) return;
    const nowMs = this.now();
    const snapshot = this.deps.service.getHealthSnapshot();
    const next = evaluateTelemetrySyncPause(snapshot, nowMs);
    if (next === null) {
      this.candidate = null;
      this.clearConfirmTimer();
      this.setPaused(null, snapshot, nowMs);
    } else if (this.paused !== null) {
      this.candidate = next;
      this.setPaused(next, snapshot, nowMs);
    } else {
      if (next !== this.candidate) {
        this.candidate = next;
        this.candidateSinceMs = nowMs;
      }
      const remainingMs = this.candidateSinceMs + this.confirmationMs - nowMs;
      if (remainingMs <= 0) {
        this.clearConfirmTimer();
        this.setPaused(next, snapshot, nowMs);
      } else if (this.confirmTimer === null) {
        this.confirmTimer = setTimeout(() => {
          this.confirmTimer = null;
          this.evaluate();
        }, remainingMs);
        this.confirmTimer.unref?.();
      }
    }
    this.emit();
  }

  private setPaused(
    next: TelemetrySyncPausedReason | null,
    snapshot: TelemetrySyncHealthSnapshot,
    nowMs: number,
  ): void {
    const previous = this.paused;
    if (next === previous) return;
    this.paused = next;
    const timestamp = new Date(nowMs).toISOString();
    if (next === null) {
      if (previous !== null) {
        this.deps.recordDiagnostic({
          version: 1,
          timestamp,
          kind: 'telemetry_sync_resumed',
          reason: 'queue_stalled',
          telemetrySyncPausedMs: nowMs - this.pausedSinceMs,
        });
      }
      return;
    }
    if (previous === null) this.pausedSinceMs = nowMs;
    this.deps.recordDiagnostic({
      version: 1,
      timestamp,
      kind: 'telemetry_sync_paused',
      reason: 'queue_stalled',
      telemetrySyncPendingCount: snapshot.pendingCount,
      telemetrySyncOldestPendingAgeMs: ageMs(snapshot.oldestPendingAt, nowMs),
      telemetrySyncLastSyncedAt: snapshot.lastSyncedAt,
    });
  }

  private emit(): void {
    const status = this.getStatus();
    if (this.lastEmitted !== null && sameStatus(this.lastEmitted, status)) {
      return;
    }
    this.lastEmitted = status;
    for (const listener of Array.from(this.listeners)) {
      listener(status);
    }
  }
}
