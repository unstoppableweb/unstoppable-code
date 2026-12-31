import { performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type {
  CreateHeapGuardOptions,
  HeapGuard,
  HeapGuardIntervalHandle,
  HeapGuardLogger,
  HeapGuardPerfQuery,
  HeapGuardTelemetrySnapshot,
  HeapGuardThresholds,
  HeapPressureLevel,
  HeapPressureLevelListener,
  HeapShedEvent,
  HeapShedHook,
  HeapShedHookOutcome,
  HeapShedLevel,
  HeapShedListener,
  HeapShedPriority,
  HeapStatisticsSnapshot,
  RegisteredHeapShedHookInfo,
} from './types';

export const HEAP_GUARD_GLOBAL_KEY = '__CANOPY_HEAP_GUARD__';

export const HEAP_GUARD_ENV_KEYS = Object.freeze({
  disabled: 'CANOPY_HEAP_GUARD_DISABLED',
  intervalMs: 'CANOPY_HEAP_GUARD_INTERVAL_MS',
  warnRatio: 'CANOPY_HEAP_GUARD_WARN_RATIO',
  criticalRatio: 'CANOPY_HEAP_GUARD_CRITICAL_RATIO',
  hysteresis: 'CANOPY_HEAP_GUARD_HYSTERESIS',
  cooldownMs: 'CANOPY_HEAP_GUARD_COOLDOWN_MS',
  logIntervalMs: 'CANOPY_HEAP_GUARD_LOG_INTERVAL_MS',
});

export const DEFAULT_HEAP_GUARD_THRESHOLDS: HeapGuardThresholds = Object.freeze(
  {
    warnRatio: 0.75,
    criticalRatio: 0.85,
    hysteresisMargin: 0.05,
    minShedIntervalMs: 15_000,
    sampleIntervalMs: 10_000,
    telemetryLogIntervalMs: 60_000,
  },
);

const DEFAULT_MAX_RECENT_SAMPLES = 60;
const DEFAULT_MAX_RECENT_SHED_EVENTS = 20;
const MIN_SAMPLE_INTERVAL_MS = 250;
const MAX_SAMPLE_INTERVAL_MS = 300_000;
const MEBIBYTE = 1024 * 1024;

const PRIORITY_RANK: Readonly<Record<HeapShedPriority, number>> = Object.freeze(
  {
    low: 0,
    medium: 1,
    high: 2,
  },
);

declare global {
  var __CANOPY_HEAP_GUARD__: HeapGuardPerfQuery | undefined;
}

interface InternalRegisteredHook {
  readonly id: string;
  readonly priority: HeapShedPriority;
  readonly order: number;
  readonly minLevel: HeapShedLevel;
  readonly seq: number;
  readonly shed: HeapShedHook['shed'];
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

function finiteNumber(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundMiB(bytes: number): number {
  return Math.round((bytes / MEBIBYTE) * 10) / 10;
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 10_000) / 10_000;
}

export function resolveHeapGuardThresholds(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: Partial<HeapGuardThresholds> = {},
): HeapGuardThresholds {
  const rawWarn =
    finiteNumber(overrides.warnRatio) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.warnRatio]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.warnRatio;
  const warnRatio = clamp(rawWarn, 0.1, 0.95);

  const rawCritical =
    finiteNumber(overrides.criticalRatio) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.criticalRatio]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.criticalRatio;
  const criticalRatio = clamp(
    rawCritical,
    Math.min(0.99, warnRatio + 0.02),
    0.99,
  );

  const rawHysteresis =
    finiteNumber(overrides.hysteresisMargin) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.hysteresis]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.hysteresisMargin;
  const maxHysteresis = Math.max(0, Math.min(0.25, warnRatio - 0.01));
  const hysteresisMargin = clamp(rawHysteresis, 0, maxHysteresis);

  const rawCooldown =
    finiteNumber(overrides.minShedIntervalMs) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.cooldownMs]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.minShedIntervalMs;
  const minShedIntervalMs = Math.max(0, Math.round(rawCooldown));

  const rawSampleInterval =
    finiteNumber(overrides.sampleIntervalMs) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.intervalMs]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.sampleIntervalMs;
  const sampleIntervalMs = clamp(
    Math.round(rawSampleInterval),
    MIN_SAMPLE_INTERVAL_MS,
    MAX_SAMPLE_INTERVAL_MS,
  );

  const rawLogInterval =
    finiteNumber(overrides.telemetryLogIntervalMs) ??
    parseFiniteNumber(env[HEAP_GUARD_ENV_KEYS.logIntervalMs]) ??
    DEFAULT_HEAP_GUARD_THRESHOLDS.telemetryLogIntervalMs;
  const telemetryLogIntervalMs = Math.max(0, Math.round(rawLogInterval));

  return Object.freeze({
    warnRatio,
    criticalRatio,
    hysteresisMargin,
    minShedIntervalMs,
    sampleIntervalMs,
    telemetryLogIntervalMs,
  });
}

function nextPressureLevel(
  current: HeapPressureLevel,
  ratio: number,
  thresholds: HeapGuardThresholds,
): HeapPressureLevel {
  const warnRecover = thresholds.warnRatio - thresholds.hysteresisMargin;
  const criticalRecover =
    thresholds.criticalRatio - thresholds.hysteresisMargin;

  if (current === 'normal') {
    if (ratio >= thresholds.criticalRatio) return 'critical';
    if (ratio >= thresholds.warnRatio) return 'warn';
    return 'normal';
  }
  if (current === 'warn') {
    if (ratio >= thresholds.criticalRatio) return 'critical';
    if (ratio <= warnRecover) return 'normal';
    return 'warn';
  }
  if (ratio <= warnRecover) return 'normal';
  if (ratio <= criticalRecover) return 'warn';
  return 'critical';
}

function pressureRank(level: HeapPressureLevel): number {
  if (level === 'normal') return 0;
  if (level === 'warn') return 1;
  return 2;
}

function defaultSetInterval(
  callback: () => void,
  intervalMs: number,
): HeapGuardIntervalHandle {
  const timer = setInterval(callback, intervalMs);
  timer.unref?.();
  return {
    cancel(): void {
      clearInterval(timer);
    },
  };
}

function defaultRssBytes(): number {
  return typeof process.memoryUsage.rss === 'function'
    ? process.memoryUsage.rss()
    : process.memoryUsage().rss;
}

function appendBounded<T>(buffer: T[], item: T, maxItems: number): void {
  if (maxItems <= 0) return;
  buffer.push(item);
  if (buffer.length > maxItems) {
    buffer.splice(0, buffer.length - maxItems);
  }
}

function sortHooks(
  hooks: Iterable<InternalRegisteredHook>,
): InternalRegisteredHook[] {
  return Array.from(hooks).sort((a, b) => {
    const priorityDelta = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (priorityDelta !== 0) return priorityDelta;
    if (a.order !== b.order) return a.order - b.order;
    return a.seq - b.seq;
  });
}

function safeLog(
  logger: HeapGuardLogger | undefined,
  level: 'info' | 'warn',
  message: string,
  details: Record<string, unknown>,
): void {
  if (!logger) return;
  try {
    if (level === 'warn') {
      logger.warn(message, details);
    } else {
      logger.info(message, details);
    }
  } catch {}
}

export function createHeapGuard(options: CreateHeapGuardOptions): HeapGuard {
  const env = options.env ?? process.env;
  const disabled = env[HEAP_GUARD_ENV_KEYS.disabled] === '1';
  const thresholds = resolveHeapGuardThresholds(env, options.thresholds);
  const logger = options.logger;
  const maxRecentSamples = clamp(
    Math.floor(
      finiteNumber(options.maxRecentSamples) ?? DEFAULT_MAX_RECENT_SAMPLES,
    ),
    1,
    1000,
  );
  const maxRecentShedEvents = clamp(
    Math.floor(
      finiteNumber(options.maxRecentShedEvents) ??
        DEFAULT_MAX_RECENT_SHED_EVENTS,
    ),
    1,
    100,
  );
  const exposeGlobal = options.exposeGlobal ?? true;

  const readHeapStats = options.ports?.getHeapStatistics ?? getHeapStatistics;
  const readRssBytes = options.ports?.getRssBytes ?? defaultRssBytes;
  const now = options.ports?.now ?? Date.now;
  const monotonicNow =
    options.ports?.monotonicNow ?? ((): number => performance.now());
  const createInterval = options.ports?.setInterval ?? defaultSetInterval;

  const hooksById = new Map<string, InternalRegisteredHook>();
  const recentSamples: HeapStatisticsSnapshot[] = [];
  const recentShedEvents: HeapShedEvent[] = [];

  let hookSeq = 0;
  let running = false;
  let startedAtMs = 0;
  let sampleCount = 0;
  let shedEventCount = 0;
  let currentLevel: HeapPressureLevel = 'normal';
  let latestSample: HeapStatisticsSnapshot | null = null;
  let peakUsedHeapSizeBytes = 0;
  let peakHeapUsedRatio = 0;
  let peakRssBytes = 0;
  let lastShedMonotonicMs: number | null = null;
  let shedBackoffFactor = 1;
  let lastTelemetryLogAtMs: number | null = null;
  let intervalHandle: HeapGuardIntervalHandle | null = null;
  let sheddingInProgress = false;
  let installedQuery: HeapGuardPerfQuery | null = null;
  const levelListeners = new Set<HeapPressureLevelListener>();
  const shedListeners = new Set<HeapShedListener>();

  function registerShedHook(hook: HeapShedHook): () => void {
    const id = hook.id.trim();
    if (id.length === 0) {
      throw new Error('Heap shed hook id must be a non-empty string.');
    }
    hookSeq += 1;
    const entry: InternalRegisteredHook = {
      id,
      priority: hook.priority,
      order: hook.order ?? 0,
      minLevel: hook.minLevel ?? 'warn',
      seq: hookSeq,
      shed: hook.shed,
    };
    hooksById.set(id, entry);
    return (): void => {
      if (hooksById.get(id) === entry) {
        hooksById.delete(id);
      }
    };
  }

  for (const hook of options.initialHooks ?? []) {
    registerShedHook(hook);
  }

  function readRawSample(
    levelOverride?: HeapPressureLevel,
  ): HeapStatisticsSnapshot {
    const stats = readHeapStats();
    const rssBytes = Math.max(0, readRssBytes());
    const usedHeapSizeBytes = Math.max(0, stats.used_heap_size);
    const totalHeapSizeBytes = Math.max(0, stats.total_heap_size);
    const heapSizeLimitBytes = Math.max(0, stats.heap_size_limit);
    const externalMemoryBytes = Math.max(0, stats.external_memory);
    const mallocedMemoryBytes = Math.max(0, stats.malloced_memory);
    const heapUsedRatio =
      heapSizeLimitBytes > 0 ? usedHeapSizeBytes / heapSizeLimitBytes : 0;
    const pressureLevel =
      levelOverride ??
      nextPressureLevel(currentLevel, heapUsedRatio, thresholds);

    return Object.freeze({
      sampledAtMs: now(),
      monotonicMs: monotonicNow(),
      usedHeapSizeBytes,
      totalHeapSizeBytes,
      heapSizeLimitBytes,
      externalMemoryBytes,
      mallocedMemoryBytes,
      rssBytes,
      heapUsedRatio,
      pressureLevel,
    });
  }

  function recordPeak(sample: HeapStatisticsSnapshot): void {
    if (sample.usedHeapSizeBytes > peakUsedHeapSizeBytes) {
      peakUsedHeapSizeBytes = sample.usedHeapSizeBytes;
    }
    if (sample.heapUsedRatio > peakHeapUsedRatio) {
      peakHeapUsedRatio = sample.heapUsedRatio;
    }
    if (sample.rssBytes > peakRssBytes) {
      peakRssBytes = sample.rssBytes;
    }
  }

  function runShedPass(
    level: HeapShedLevel,
    before: HeapStatisticsSnapshot,
  ): HeapShedEvent {
    sheddingInProgress = true;
    const outcomes: HeapShedHookOutcome[] = [];
    try {
      const ordered = sortHooks(hooksById.values());
      for (const hook of ordered) {
        if (hook.minLevel === 'critical' && level !== 'critical') {
          continue;
        }
        const hookStart = monotonicNow();
        try {
          const result = hook.shed({ level, sample: before });
          const durationMs = Math.max(0, monotonicNow() - hookStart);
          outcomes.push(
            Object.freeze({
              id: hook.id,
              priority: hook.priority,
              status: 'shed',
              durationMs,
              ...(result?.entriesShed !== undefined
                ? { entriesShed: result.entriesShed }
                : {}),
              ...(result?.bytesEstimated !== undefined
                ? { bytesEstimated: result.bytesEstimated }
                : {}),
              ...(result?.detail !== undefined
                ? { detail: result.detail }
                : {}),
            }),
          );
        } catch {
          const durationMs = Math.max(0, monotonicNow() - hookStart);
          const errorMessage = 'Heap shed hook failed';
          outcomes.push(
            Object.freeze({
              id: hook.id,
              priority: hook.priority,
              status: 'error',
              durationMs,
              errorMessage,
            }),
          );
          safeLog(logger, 'warn', 'Heap shed hook failed', {
            host: options.host,
            hookId: hook.id,
            priority: hook.priority,
            level,
            error: errorMessage,
          });
        }
      }
    } finally {
      sheddingInProgress = false;
    }

    const after = readRawSample(level);
    const reclaimedBytes = Math.max(
      0,
      before.usedHeapSizeBytes - after.usedHeapSizeBytes,
    );
    const event: HeapShedEvent = Object.freeze({
      atMs: after.sampledAtMs,
      level,
      before,
      after,
      reclaimedBytes,
      hooks: Object.freeze(outcomes),
    });

    shedEventCount += 1;
    lastShedMonotonicMs = after.monotonicMs;
    shedBackoffFactor =
      reclaimedBytes < before.heapSizeLimitBytes * 0.01
        ? Math.min(8, shedBackoffFactor * 2)
        : 1;
    appendBounded(recentShedEvents, event, maxRecentShedEvents);

    safeLog(logger, 'warn', 'Heap pre-OOM shed completed', {
      host: options.host,
      level,
      usedBeforeMiB: roundMiB(before.usedHeapSizeBytes),
      usedAfterMiB: roundMiB(after.usedHeapSizeBytes),
      limitMiB: roundMiB(before.heapSizeLimitBytes),
      ratioBefore: roundRatio(before.heapUsedRatio),
      ratioAfter: roundRatio(after.heapUsedRatio),
      reclaimedMiB: roundMiB(reclaimedBytes),
      hooksShed: outcomes
        .filter((outcome) => outcome.status === 'shed')
        .map((outcome) => outcome.id),
      hooksFailed: outcomes
        .filter((outcome) => outcome.status === 'error')
        .map((outcome) => outcome.id),
      hooksFreedMiB: Object.fromEntries(
        outcomes.flatMap((outcome) =>
          outcome.bytesEstimated === undefined
            ? []
            : [[outcome.id, roundMiB(outcome.bytesEstimated)] as const],
        ),
      ),
    });
    for (const listener of [...shedListeners]) {
      try {
        listener(event);
      } catch {
        safeLog(logger, 'warn', 'Heap shed listener failed', {
          host: options.host,
        });
      }
    }

    return event;
  }

  function shouldShed(
    previousLevel: HeapPressureLevel,
    nextLevel: HeapPressureLevel,
    sample: HeapStatisticsSnapshot,
  ): nextLevel is HeapShedLevel {
    if (nextLevel === 'normal') return false;
    if (pressureRank(nextLevel) < pressureRank(previousLevel)) return false;
    if (pressureRank(nextLevel) > pressureRank(previousLevel)) {
      return true;
    }
    const activeThreshold =
      nextLevel === 'critical'
        ? thresholds.criticalRatio
        : thresholds.warnRatio;
    if (sample.heapUsedRatio < activeThreshold) {
      return false;
    }
    if (lastShedMonotonicMs === null) {
      return true;
    }
    return (
      sample.monotonicMs - lastShedMonotonicMs >=
      thresholds.minShedIntervalMs * shedBackoffFactor
    );
  }

  function sampleNow(): HeapStatisticsSnapshot {
    const previousLevel = currentLevel;
    const sample = readRawSample();
    const nextLevel = sample.pressureLevel;
    currentLevel = nextLevel;
    if (nextLevel === 'normal') shedBackoffFactor = 1;
    sampleCount += 1;
    latestSample = sample;
    recordPeak(sample);
    appendBounded(recentSamples, sample, maxRecentSamples);

    if (nextLevel !== previousLevel) {
      const logLevel = nextLevel === 'normal' ? 'info' : 'warn';
      safeLog(logger, logLevel, 'Heap pressure level changed', {
        host: options.host,
        from: previousLevel,
        to: nextLevel,
        usedMiB: roundMiB(sample.usedHeapSizeBytes),
        totalMiB: roundMiB(sample.totalHeapSizeBytes),
        limitMiB: roundMiB(sample.heapSizeLimitBytes),
        rssMiB: roundMiB(sample.rssBytes),
        ratio: roundRatio(sample.heapUsedRatio),
      });
      lastTelemetryLogAtMs = sample.monotonicMs;
    } else if (
      thresholds.telemetryLogIntervalMs > 0 &&
      lastTelemetryLogAtMs !== null &&
      sample.monotonicMs - lastTelemetryLogAtMs >=
        thresholds.telemetryLogIntervalMs
    ) {
      safeLog(logger, 'info', 'Heap telemetry sample', {
        host: options.host,
        level: nextLevel,
        usedMiB: roundMiB(sample.usedHeapSizeBytes),
        totalMiB: roundMiB(sample.totalHeapSizeBytes),
        limitMiB: roundMiB(sample.heapSizeLimitBytes),
        rssMiB: roundMiB(sample.rssBytes),
        ratio: roundRatio(sample.heapUsedRatio),
        peakUsedMiB: roundMiB(peakUsedHeapSizeBytes),
        shedEventCount,
      });
      lastTelemetryLogAtMs = sample.monotonicMs;
    } else if (lastTelemetryLogAtMs === null) {
      lastTelemetryLogAtMs = sample.monotonicMs;
    }

    if (
      !disabled &&
      !sheddingInProgress &&
      shouldShed(previousLevel, nextLevel, sample)
    ) {
      runShedPass(nextLevel, sample);
    }

    if (nextLevel !== previousLevel) {
      for (const listener of [...levelListeners]) {
        try {
          listener(nextLevel, previousLevel);
        } catch {
          safeLog(logger, 'warn', 'Heap pressure listener failed', {
            host: options.host,
          });
        }
      }
    }

    return sample;
  }

  function onLevelChange(listener: HeapPressureLevelListener): () => void {
    levelListeners.add(listener);
    return () => {
      levelListeners.delete(listener);
    };
  }

  function onShed(listener: HeapShedListener): () => void {
    shedListeners.add(listener);
    return () => {
      shedListeners.delete(listener);
    };
  }

  function snapshot(): HeapGuardTelemetrySnapshot {
    const registeredHooks: RegisteredHeapShedHookInfo[] = sortHooks(
      hooksById.values(),
    ).map((hook) =>
      Object.freeze({
        id: hook.id,
        priority: hook.priority,
        order: hook.order,
        minLevel: hook.minLevel,
      }),
    );

    return Object.freeze({
      schemaVersion: 1,
      disabled,
      host: options.host,
      startedAtMs,
      sampleCount,
      shedEventCount,
      currentLevel,
      latestSample,
      peakUsedHeapSizeBytes,
      peakHeapUsedRatio,
      peakRssBytes,
      thresholds,
      registeredHooks: Object.freeze(registeredHooks),
      recentSamples: Object.freeze([...recentSamples]),
      recentShedEvents: Object.freeze([...recentShedEvents]),
    });
  }

  function start(): void {
    if (running) return;
    running = true;
    startedAtMs = now();

    if (exposeGlobal) {
      const query: HeapGuardPerfQuery = Object.freeze({
        host: options.host,
        snapshot,
        sampleNow,
      });
      installedQuery = query;
      globalThis.__CANOPY_HEAP_GUARD__ = query;
    }

    if (disabled) return;

    function sampleSafely(): void {
      try {
        sampleNow();
      } catch {
        safeLog(logger, 'warn', 'Heap sampling failed', { host: options.host });
      }
    }
    sampleSafely();
    intervalHandle = createInterval(sampleSafely, thresholds.sampleIntervalMs);
  }

  function stop(): void {
    if (!running) return;
    running = false;
    intervalHandle?.cancel();
    intervalHandle = null;
    if (
      installedQuery !== null &&
      globalThis.__CANOPY_HEAP_GUARD__ === installedQuery
    ) {
      delete globalThis.__CANOPY_HEAP_GUARD__;
    }
    installedQuery = null;
  }

  return Object.freeze({
    host: options.host,
    thresholds,
    start,
    stop,
    registerShedHook,
    sampleNow,
    snapshot,
    onLevelChange,
    onShed,
  });
}
