import type { AppDiagnosticRecord } from '../observability/service';
import type { MainEventLoopStall } from './main-event-loop-monitor';

export interface MainEventLoopStallContext {
  timestamp: string;
  runningCodeGraphBuildCount: number;
  queuedCodeGraphBuildCount: number;
  activeTurnCount: number;
}

export function buildMainEventLoopStallDiagnostic(
  stall: MainEventLoopStall,
  context: MainEventLoopStallContext,
): AppDiagnosticRecord {
  const probe = stall.threadPoolProbe;
  return {
    version: 1,
    timestamp: context.timestamp,
    kind: 'main_event_loop_stall',
    eventLoopWindowMs: stall.windowMs,
    eventLoopDelayMaxMs: stall.maxDelayMs,
    eventLoopDelayP99Ms: stall.p99DelayMs,
    eventLoopDelayP50Ms: stall.p50DelayMs,
    runningCodeGraphBuildCount: context.runningCodeGraphBuildCount,
    queuedCodeGraphBuildCount: context.queuedCodeGraphBuildCount,
    ...(stall.utilization === undefined
      ? {}
      : {
          eventLoopUtilization: stall.utilization.utilization,
          eventLoopUtilizationSource: stall.utilization.source,
        }),
    ...(probe === undefined
      ? {}
      : {
          threadPoolProbeCount: probe.count,
          ...(probe.p50Ms === undefined
            ? {}
            : { threadPoolProbeP50Ms: probe.p50Ms }),
          ...(probe.p99Ms === undefined
            ? {}
            : { threadPoolProbeP99Ms: probe.p99Ms }),
          ...(probe.maxMs === undefined
            ? {}
            : { threadPoolProbeMaxMs: probe.maxMs }),
          ...(probe.pendingMs === undefined
            ? {}
            : { threadPoolProbePendingMs: probe.pendingMs }),
        }),
    ...(stall.chatStorageCommitCount === undefined
      ? {}
      : { chatStorageCommitCount: stall.chatStorageCommitCount }),
    activeTurnCount: context.activeTurnCount,
  };
}
