import type { ExecutionState } from '../../../types/pipeline';

export function beginExecutionPause(
  state: ExecutionState,
  atIso: string = new Date().toISOString(),
): void {
  state.paused_at ??= atIso;
}

export function endExecutionPause(
  state: ExecutionState,
  atIso: string = new Date().toISOString(),
): void {
  const pausedAtMs = Date.parse(state.paused_at ?? '');
  state.paused_at = undefined;
  if (Number.isNaN(pausedAtMs)) {
    return;
  }

  const endedAtMs = Date.parse(atIso);
  if (Number.isNaN(endedAtMs)) {
    return;
  }

  const pausedMsBefore = state.paused_ms;
  state.paused_ms =
    (state.paused_ms ?? 0) + Math.max(0, endedAtMs - pausedAtMs);
  if (
    state.initiator?.kind === 'automation' &&
    typeof state.initiator.startedWithoutAgent === 'string' &&
    state.initiator.provenPausedMs === pausedMsBefore
  )
    state.initiator = {
      ...state.initiator,
      provenPausedMs: state.paused_ms,
    };
}

export function resetExecutionPauseClock(state: ExecutionState): void {
  state.paused_at = undefined;
  state.paused_ms = undefined;
}

export function getExecutionRunDurationMs(
  state: Pick<
    ExecutionState,
    'started_at' | 'completed_at' | 'paused_at' | 'paused_ms'
  >,
  nowMs?: number,
): number | undefined {
  const startedAtMs = Date.parse(state.started_at);
  if (Number.isNaN(startedAtMs)) {
    return undefined;
  }

  const completedAtMs = Date.parse(state.completed_at ?? '');
  const pausedAtMs = Date.parse(state.paused_at ?? '');
  const stops = [completedAtMs, pausedAtMs].filter(
    (value) => !Number.isNaN(value),
  );
  const endMs = stops.length > 0 ? Math.min(...stops) : nowMs;
  if (endMs === undefined) {
    return undefined;
  }

  return Math.max(0, endMs - startedAtMs - Math.max(0, state.paused_ms ?? 0));
}
