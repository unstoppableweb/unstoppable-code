import type { AppDiagnosticRecord } from '../observability/service';

export interface RendererProcessGoneDetails {
  reason: string;
  exitCode: number;
}

export type RendererReloadDiagnosticPhase =
  | 'scheduled'
  | 'started'
  | 'finished';

const RENDERER_RELOAD_DIAGNOSTIC_KINDS: Record<
  RendererReloadDiagnosticPhase,
  | 'renderer_reload_scheduled'
  | 'renderer_reload_started'
  | 'renderer_reload_finished'
> = {
  scheduled: 'renderer_reload_scheduled',
  started: 'renderer_reload_started',
  finished: 'renderer_reload_finished',
};

export function buildRendererProcessGoneDiagnostic(
  details: RendererProcessGoneDetails,
  rendererSurface: NonNullable<
    AppDiagnosticRecord['rendererSurface']
  > = 'main_window',
  timestamp?: string,
): AppDiagnosticRecord {
  return {
    version: 1,
    timestamp: timestamp ?? new Date().toISOString(),
    kind: 'renderer_process_gone',
    reason: details.reason,
    exitCode: details.exitCode,
    rendererSurface,
  };
}

export function buildRendererReloadDiagnostic(
  phase: RendererReloadDiagnosticPhase,
  details?: RendererProcessGoneDetails,
  timestamp?: string,
): AppDiagnosticRecord {
  return {
    version: 1,
    timestamp: timestamp ?? new Date().toISOString(),
    kind: RENDERER_RELOAD_DIAGNOSTIC_KINDS[phase],
    ...(details
      ? {
          reason: details.reason,
          exitCode: details.exitCode,
        }
      : {}),
  };
}

export function buildRendererResponsivenessDiagnostic(
  state: 'unresponsive' | 'responsive',
  timestamp?: string,
): AppDiagnosticRecord {
  return {
    version: 1,
    timestamp: timestamp ?? new Date().toISOString(),
    kind:
      state === 'unresponsive'
        ? 'renderer_unresponsive'
        : 'renderer_responsive',
  };
}
