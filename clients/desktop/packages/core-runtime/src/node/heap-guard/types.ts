import type { HeapInfo } from 'node:v8';

/** Coarse heap pressure tier derived from `used_heap_size / heap_size_limit`. */
export type HeapPressureLevel = 'normal' | 'warn' | 'critical';

/**
 * Shed priority band. Lower-priority caches (cheaply recomputable UI/listing
 * caches) are shed first; higher-priority caches run after them.
 */
export type HeapShedPriority = 'low' | 'medium' | 'high';

/** Active pressure tier that triggered a shed pass. */
export type HeapShedLevel = Exclude<HeapPressureLevel, 'normal'>;

/** Cheap point-in-time snapshot derived from `v8.getHeapStatistics()`. */
export interface HeapStatisticsSnapshot {
  readonly sampledAtMs: number;
  readonly monotonicMs: number;
  readonly usedHeapSizeBytes: number;
  readonly totalHeapSizeBytes: number;
  readonly heapSizeLimitBytes: number;
  readonly externalMemoryBytes: number;
  readonly mallocedMemoryBytes: number;
  readonly rssBytes: number;
  readonly heapUsedRatio: number;
  readonly pressureLevel: HeapPressureLevel;
}

/** Context supplied to each shed hook during a pre-OOM shed pass. */
export interface HeapShedContext {
  readonly level: HeapShedLevel;
  readonly sample: HeapStatisticsSnapshot;
}

/** Optional metrics returned by a shed hook describing what it dropped. */
export interface HeapShedHookResult {
  readonly entriesShed?: number;
  readonly bytesEstimated?: number;
  readonly detail?: string;
}

/** Registration descriptor for a droppable cache or in-memory index. */
export interface HeapShedHook {
  /** Stable identifier logged when the hook runs or fails. */
  readonly id: string;
  /** Shed band: `'low'` runs before `'medium'`, which runs before `'high'`. */
  readonly priority: HeapShedPriority;
  /** Deterministic tiebreaker within a priority band (ascending, default 0). */
  readonly order?: number;
  /**
   * Minimum pressure level required to invoke this hook (default `'warn'`).
   * Set to `'critical'` for caches that should stay warm under warn pressure
   * and only drop near OOM.
   */
  readonly minLevel?: HeapShedLevel;
  /**
   * Synchronous shed callback. Must be cheap and non-blocking; exceptions are
   * caught and isolated by the guard.
   */
  readonly shed: (context: HeapShedContext) => HeapShedHookResult | void;
}

/** Per-hook execution record emitted in logs and perf-harness snapshots. */
export interface HeapShedHookOutcome {
  readonly id: string;
  readonly priority: HeapShedPriority;
  readonly status: 'shed' | 'error';
  readonly durationMs: number;
  readonly entriesShed?: number;
  readonly bytesEstimated?: number;
  readonly detail?: string;
  readonly errorMessage?: string;
}

/** Summary of one pre-OOM shed pass. */
export interface HeapShedEvent {
  readonly atMs: number;
  readonly level: HeapShedLevel;
  readonly before: HeapStatisticsSnapshot;
  readonly after: HeapStatisticsSnapshot;
  readonly reclaimedBytes: number;
  readonly hooks: readonly HeapShedHookOutcome[];
}

/** Resolved threshold and cadence configuration for a heap guard instance. */
export interface HeapGuardThresholds {
  readonly warnRatio: number;
  readonly criticalRatio: number;
  readonly hysteresisMargin: number;
  readonly minShedIntervalMs: number;
  readonly sampleIntervalMs: number;
  readonly telemetryLogIntervalMs: number;
}

/** Registered hook summary exposed in snapshots (no callback references). */
export interface RegisteredHeapShedHookInfo {
  readonly id: string;
  readonly priority: HeapShedPriority;
  readonly order: number;
  readonly minLevel: HeapShedLevel;
}

/** Read-only telemetry view exposed to the perf harness and diagnostics. */
export interface HeapGuardTelemetrySnapshot {
  readonly schemaVersion: 1;
  /** True when `CANOPY_HEAP_GUARD_DISABLED=1`: no sampling or shedding runs. */
  readonly disabled: boolean;
  readonly host: string;
  readonly startedAtMs: number;
  readonly sampleCount: number;
  readonly shedEventCount: number;
  readonly currentLevel: HeapPressureLevel;
  readonly latestSample: HeapStatisticsSnapshot | null;
  readonly peakUsedHeapSizeBytes: number;
  readonly peakHeapUsedRatio: number;
  readonly peakRssBytes: number;
  readonly thresholds: HeapGuardThresholds;
  readonly registeredHooks: readonly RegisteredHeapShedHookInfo[];
  readonly recentSamples: readonly HeapStatisticsSnapshot[];
  readonly recentShedEvents: readonly HeapShedEvent[];
}

/** Read-only query surface attached to `globalThis.__CANOPY_HEAP_GUARD__`. */
export interface HeapGuardPerfQuery {
  readonly host: string;
  snapshot(): HeapGuardTelemetrySnapshot;
  sampleNow(): HeapStatisticsSnapshot;
}

/** Structured logger port injected by each host (Electron main vs core-daemon). */
export interface HeapGuardLogger {
  info(message: string, details: Record<string, unknown>): void;
  warn(message: string, details: Record<string, unknown>): void;
}

/** Minimal timer handle for deterministic testing and unref support. */
export interface HeapGuardIntervalHandle {
  cancel(): void;
}

/** Injectable sampling and clock ports for fast, deterministic unit tests. */
export interface HeapGuardPorts {
  readonly getHeapStatistics?: () => Pick<
    HeapInfo,
    | 'used_heap_size'
    | 'total_heap_size'
    | 'heap_size_limit'
    | 'external_memory'
    | 'malloced_memory'
  >;
  readonly getRssBytes?: () => number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly setInterval?: (
    callback: () => void,
    intervalMs: number,
  ) => HeapGuardIntervalHandle;
}

/** Construction options for `createHeapGuard`. */
export interface CreateHeapGuardOptions {
  /** Logical process label (for example `'electron-main'` or `'core-daemon'`). */
  readonly host: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly thresholds?: Partial<HeapGuardThresholds>;
  readonly logger?: HeapGuardLogger;
  readonly ports?: HeapGuardPorts;
  /** Maximum retained samples in the ring buffer (default 60). */
  readonly maxRecentSamples?: number;
  /** Maximum retained shed events in the ring buffer (default 20). */
  readonly maxRecentShedEvents?: number;
  /**
   * Expose the read-only perf-harness query on `globalThis.__CANOPY_HEAP_GUARD__`
   * while running (default `true`).
   */
  readonly exposeGlobal?: boolean;
  /** Initial shed hooks registered before the first sample runs. */
  readonly initialHooks?: readonly HeapShedHook[];
}

/** Running or controllable heap guard handle. */
export interface HeapGuard {
  readonly host: string;
  readonly thresholds: HeapGuardThresholds;
  /** Starts periodic sampling (idempotent). Takes an immediate initial sample. */
  start(): void;
  /** Stops periodic sampling and removes the global perf query if owned. */
  stop(): void;
  /** Registers a shed hook (replaces any prior hook with the same id). Returns an unregister callback. */
  registerShedHook(hook: HeapShedHook): () => void;
  /** Runs one immediate heap sample, evaluates thresholds, and sheds if triggered. */
  sampleNow(): HeapStatisticsSnapshot;
  /** Returns a fresh, immutable telemetry snapshot for diagnostics and the perf harness. */
  snapshot(): HeapGuardTelemetrySnapshot;
}
