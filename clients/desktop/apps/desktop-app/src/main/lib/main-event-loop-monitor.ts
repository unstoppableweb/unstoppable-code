import { stat } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

export interface EventLoopDelaySampler {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  readonly max: number;
  percentile(percentile: number): number;
}

export interface MainThreadUtilization {
  utilization: number;
  source: 'libuv' | 'main-thread-cpu';
}

export interface UtilizationSampler {
  sample(): MainThreadUtilization | undefined;
}

export interface ThreadPoolProbeStats {
  count: number;
  p50Ms?: number;
  p99Ms?: number;
  maxMs?: number;
  pendingMs?: number;
}

export interface MainEventLoopStall {
  windowMs: number;
  maxDelayMs: number;
  p99DelayMs: number;
  p50DelayMs: number;
  utilization?: MainThreadUtilization;
  threadPoolProbe?: ThreadPoolProbeStats;
  chatStorageCommitCount?: number;
}

export interface MainEventLoopMonitorOptions {
  onStall: (stall: MainEventLoopStall) => void;
  windowMs?: number;
  resolutionMs?: number;
  maxDelayThresholdMs?: number;
  p99DelayThresholdMs?: number;
  createUtilizationSampler?: () => UtilizationSampler;
  threadPoolProbe?: () => Promise<unknown>;
  threadPoolProbeIntervalMs?: number;
  now?: () => number;
  readCommitCount?: () => number;
}

const NS_PER_MS = 1_000_000;
const DEFAULT_WINDOW_MS = 30_000;
const DEFAULT_RESOLUTION_MS = 20;
const DEFAULT_MAX_DELAY_THRESHOLD_MS = 1_000;
const DEFAULT_P99_DELAY_THRESHOLD_MS = 200;
export const DEFAULT_THREAD_POOL_PROBE_INTERVAL_MS = 2_000;
const MAX_PROBE_SAMPLES_PER_WINDOW = 256;

function createDefaultSampler(resolutionMs: number): EventLoopDelaySampler {
  return monitorEventLoopDelay({ resolution: resolutionMs });
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clampUtilization(value: number): number {
  return roundTo(Math.min(1, Math.max(0, value)), 3);
}

export interface ThreadCpuUtilizationSources {
  threadCpuMicros: () => number;
  now: () => number;
}

export function createThreadCpuUtilizationSampler(
  sources: ThreadCpuUtilizationSources,
): UtilizationSampler {
  let previousCpuMicros = sources.threadCpuMicros();
  let previousWallMs = sources.now();
  return {
    sample(): MainThreadUtilization | undefined {
      const cpuMicros = sources.threadCpuMicros();
      const wallMs = sources.now();
      const elapsedMs = wallMs - previousWallMs;
      const busyMs = (cpuMicros - previousCpuMicros) / 1_000;
      previousCpuMicros = cpuMicros;
      previousWallMs = wallMs;
      if (!(elapsedMs > 0) || !Number.isFinite(busyMs)) return undefined;
      return {
        utilization: clampUtilization(busyMs / elapsedMs),
        source: 'main-thread-cpu',
      };
    },
  };
}

interface EventLoopUtilizationReading {
  idle: number;
  active: number;
  utilization: number;
}

export interface UtilizationSources extends ThreadCpuUtilizationSources {
  loopStart: () => number;
  eventLoopUtilization: () => EventLoopUtilizationReading;
}

export function createUtilizationSampler(
  sources: UtilizationSources,
): UtilizationSampler {
  if (!(sources.loopStart() > 0)) {
    return createThreadCpuUtilizationSampler(sources);
  }
  let previous = sources.eventLoopUtilization();
  return {
    sample(): MainThreadUtilization | undefined {
      const current = sources.eventLoopUtilization();
      const idle = current.idle - previous.idle;
      const active = current.active - previous.active;
      previous = current;
      const elapsed = idle + active;
      if (!(elapsed > 0)) return undefined;
      return {
        utilization: clampUtilization(active / elapsed),
        source: 'libuv',
      };
    },
  };
}

function threadCpuMicros(): number {
  const usage = process.threadCpuUsage();
  return usage.user + usage.system;
}

const UNAVAILABLE_UTILIZATION: UtilizationSampler = {
  sample: (): undefined => undefined,
};

function createDefaultUtilizationSampler(): UtilizationSampler {
  try {
    return createUtilizationSampler({
      loopStart: () => performance.nodeTiming.loopStart,
      eventLoopUtilization: () => performance.eventLoopUtilization(),
      threadCpuMicros,
      now: () => performance.now(),
    });
  } catch {
    return UNAVAILABLE_UTILIZATION;
  }
}

function safely<T>(read: (() => T) | undefined): T | undefined {
  if (read === undefined) return undefined;
  try {
    return read();
  } catch {
    return undefined;
  }
}

function defaultThreadPoolProbe(): Promise<void> {
  return new Promise((resolve, reject) => {
    stat(process.execPath, (error) => (error ? reject(error) : resolve()));
  });
}

function percentileOf(sorted: readonly number[], percentile: number): number {
  const index = Math.ceil((percentile / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, index))] ?? 0;
}

function summarizeProbe(
  latencies: readonly number[],
  pendingMs: number | undefined,
): ThreadPoolProbeStats | undefined {
  if (latencies.length === 0 && pendingMs === undefined) return undefined;
  const stats: ThreadPoolProbeStats = { count: latencies.length };
  if (latencies.length > 0) {
    const sorted = [...latencies].sort((left, right) => left - right);
    stats.p50Ms = roundTo(percentileOf(sorted, 50), 2);
    stats.p99Ms = roundTo(percentileOf(sorted, 99), 2);
    stats.maxMs = roundTo(sorted[sorted.length - 1] ?? 0, 2);
  }
  if (pendingMs !== undefined) stats.pendingMs = roundTo(pendingMs, 2);
  return stats;
}

export function startMainEventLoopMonitor(
  options: MainEventLoopMonitorOptions,
): () => void {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const resolutionMs = options.resolutionMs ?? DEFAULT_RESOLUTION_MS;
  const maxDelayThresholdMs =
    options.maxDelayThresholdMs ?? DEFAULT_MAX_DELAY_THRESHOLD_MS;
  const p99DelayThresholdMs =
    options.p99DelayThresholdMs ?? DEFAULT_P99_DELAY_THRESHOLD_MS;
  const now = options.now ?? ((): number => performance.now());
  const sampler = createDefaultSampler(resolutionMs);
  const utilization = (
    options.createUtilizationSampler ?? createDefaultUtilizationSampler
  )();
  const probe = options.threadPoolProbe ?? defaultThreadPoolProbe;
  const probeIntervalMs =
    options.threadPoolProbeIntervalMs ?? DEFAULT_THREAD_POOL_PROBE_INTERVAL_MS;
  const readCommitCount = options.readCommitCount;
  const netDelayMs = (nanoseconds: number): number =>
    Math.max(0, Math.round(nanoseconds / NS_PER_MS - resolutionMs));

  let stopped = false;
  let probeStartedAt: number | undefined;
  let probeLatencies: number[] = [];
  let windowCommitBase = safely(readCommitCount);

  const finishProbe = (startedAt: number): void => {
    if (stopped || probeStartedAt !== startedAt) return;
    probeStartedAt = undefined;
    const finishedAt = safely(now);
    if (
      finishedAt !== undefined &&
      probeLatencies.length < MAX_PROBE_SAMPLES_PER_WINDOW
    ) {
      probeLatencies.push(Math.max(0, finishedAt - startedAt));
    }
  };
  const runProbe = (): void => {
    if (probeStartedAt !== undefined) return;
    const startedAt = safely(now);
    if (startedAt === undefined) return;
    probeStartedAt = startedAt;
    let pending: Promise<unknown>;
    try {
      pending = probe();
    } catch {
      probeStartedAt = undefined;
      return;
    }
    void pending.then(
      (): void => finishProbe(startedAt),
      (): void => finishProbe(startedAt),
    );
  };

  sampler.enable();
  const timer = setInterval((): void => {
    const stall: MainEventLoopStall = {
      windowMs,
      maxDelayMs: netDelayMs(sampler.max),
      p99DelayMs: netDelayMs(sampler.percentile(99)),
      p50DelayMs: netDelayMs(sampler.percentile(50)),
    };
    sampler.reset();
    const busy = safely(() => utilization.sample());
    const pendingStartedAt = probeStartedAt;
    const probeStats = summarizeProbe(
      probeLatencies,
      pendingStartedAt === undefined
        ? undefined
        : safely(() => Math.max(0, now() - pendingStartedAt)),
    );
    probeLatencies = [];
    const commitCount = safely(readCommitCount);
    const commitsInWindow =
      commitCount !== undefined && windowCommitBase !== undefined
        ? Math.max(0, commitCount - windowCommitBase)
        : undefined;
    windowCommitBase = commitCount;
    if (
      stall.maxDelayMs < maxDelayThresholdMs &&
      stall.p99DelayMs < p99DelayThresholdMs
    ) {
      return;
    }
    if (busy !== undefined && Number.isFinite(busy.utilization)) {
      stall.utilization = {
        utilization: clampUtilization(busy.utilization),
        source: busy.source,
      };
    }
    if (probeStats !== undefined) stall.threadPoolProbe = probeStats;
    if (commitsInWindow !== undefined) {
      stall.chatStorageCommitCount = commitsInWindow;
    }
    try {
      options.onStall(stall);
    } catch {}
  }, windowMs);
  timer.unref?.();
  const probeTimer =
    probeIntervalMs > 0 ? setInterval(runProbe, probeIntervalMs) : undefined;
  probeTimer?.unref?.();

  return (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (probeTimer !== undefined) clearInterval(probeTimer);
    sampler.disable();
  };
}
