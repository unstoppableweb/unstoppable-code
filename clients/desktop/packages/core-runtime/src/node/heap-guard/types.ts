import type { HeapInfo } from 'node:v8';

export type HeapPressureLevel = 'normal' | 'warn' | 'critical';

export type HeapShedPriority = 'low' | 'medium' | 'high';

export type HeapShedLevel = Exclude<HeapPressureLevel, 'normal'>;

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

export interface HeapShedContext {
  readonly level: HeapShedLevel;
  readonly sample: HeapStatisticsSnapshot;
}

export interface HeapShedHookResult {
  readonly entriesShed?: number;
  readonly bytesEstimated?: number;
  readonly detail?: string;
}

export interface HeapShedHook {
  readonly id: string;
  readonly priority: HeapShedPriority;
  readonly order?: number;
  readonly minLevel?: HeapShedLevel;
  readonly shed: (context: HeapShedContext) => HeapShedHookResult | void;
}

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

export interface HeapShedEvent {
  readonly atMs: number;
  readonly level: HeapShedLevel;
  readonly before: HeapStatisticsSnapshot;
  readonly after: HeapStatisticsSnapshot;
  readonly reclaimedBytes: number;
  readonly hooks: readonly HeapShedHookOutcome[];
}

export interface HeapGuardThresholds {
  readonly warnRatio: number;
  readonly criticalRatio: number;
  readonly hysteresisMargin: number;
  readonly minShedIntervalMs: number;
  readonly sampleIntervalMs: number;
  readonly telemetryLogIntervalMs: number;
}

export interface RegisteredHeapShedHookInfo {
  readonly id: string;
  readonly priority: HeapShedPriority;
  readonly order: number;
  readonly minLevel: HeapShedLevel;
}

export interface HeapGuardTelemetrySnapshot {
  readonly schemaVersion: 1;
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

export interface HeapGuardPerfQuery {
  readonly host: string;
  snapshot(): HeapGuardTelemetrySnapshot;
  sampleNow(): HeapStatisticsSnapshot;
}

export interface HeapGuardLogger {
  info(message: string, details: Record<string, unknown>): void;
  warn(message: string, details: Record<string, unknown>): void;
}

export interface HeapGuardIntervalHandle {
  cancel(): void;
}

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

export interface CreateHeapGuardOptions {
  readonly host: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly thresholds?: Partial<HeapGuardThresholds>;
  readonly logger?: HeapGuardLogger;
  readonly ports?: HeapGuardPorts;
  readonly maxRecentSamples?: number;
  readonly maxRecentShedEvents?: number;
  readonly exposeGlobal?: boolean;
  readonly initialHooks?: readonly HeapShedHook[];
}

export interface HeapGuard {
  readonly host: string;
  readonly thresholds: HeapGuardThresholds;
  start(): void;
  stop(): void;
  registerShedHook(hook: HeapShedHook): () => void;
  sampleNow(): HeapStatisticsSnapshot;
  snapshot(): HeapGuardTelemetrySnapshot;
  onLevelChange(listener: HeapPressureLevelListener): () => void;
  onShed(listener: HeapShedListener): () => void;
}

export type HeapShedListener = (event: HeapShedEvent) => void;

export type HeapPressureLevelListener = (
  level: HeapPressureLevel,
  previous: HeapPressureLevel,
) => void;
