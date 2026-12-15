import { resolve } from 'node:path';

/** The persisted consolidation-state fields the stale alert reads. */
export interface ConsolidationSchedulerState {
  readonly lastConsolidatedAt?: string;
  readonly lastInputHash?: string;
  readonly lastRunAt?: string;
  readonly lastResult?: 'success' | 'skipped' | 'failed' | 'cancelled';
  readonly lastReason?: string;
  readonly failureEpisodeStartedAt?: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1_000;
const MAX_TRACKED_SCOPES = 256;

export const DEFAULT_CONSOLIDATION_STALE_DAYS = 3;

export interface ConsolidationStaleAlert {
  scopeDir: string;
  lastResult: 'cancelled' | 'failed';
  lastReason: string | null;
  lastConsolidatedAt: string | null;
  lastRunAt: string | null;
  /** Days since the last success, or since the episode began if none. */
  daysSinceSuccess: number;
  /** Days since the current failure episode began. */
  daysFailing: number;
  staleThresholdDays: number;
}

export interface ConsolidationStaleAlertOptions {
  nowMs?: number;
  staleDays?: number;
  onAlert?: (alert: ConsolidationStaleAlert) => void;
}

/** Resolves the stale-consolidation alert threshold in days. */
export function configuredConsolidationStaleDays(override?: number): number {
  if (
    typeof override === 'number' &&
    Number.isFinite(override) &&
    override > 0
  ) {
    return override;
  }
  return DEFAULT_CONSOLIDATION_STALE_DAYS;
}

/**
 * When the current failure episode began: the persisted
 * `failureEpisodeStartedAt` when present, never before `lastConsolidatedAt`.
 * Legacy state files without a saved `failureEpisodeStartedAt` return `null`
 * so the first evaluation seeds and persists the episode start instead of
 * alerting immediately or falling back to `lastConsolidatedAt`.
 */
function staleAnchorMs(state: ConsolidationSchedulerState): number | null {
  const parsedTime = (value: string | undefined): number | null => {
    if (value === undefined) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const episodeStartMs = parsedTime(state.failureEpisodeStartedAt);
  if (episodeStartMs === null) {
    return null;
  }
  const lastSuccessMs = parsedTime(state.lastConsolidatedAt);
  return lastSuccessMs === null
    ? episodeStartMs
    : Math.max(episodeStartMs, lastSuccessMs);
}

function lastSuccessAnchorMs(
  state: ConsolidationSchedulerState,
): number | null {
  if (state.lastConsolidatedAt === undefined) return null;
  const parsed = Date.parse(state.lastConsolidatedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function setBoundedMapEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
): void {
  if (!map.has(key) && map.size >= MAX_TRACKED_SCOPES) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
  map.set(key, value);
}

/**
 * Deduplicates stale-consolidation alerts per scope so repeated cancellations
 * or failures never spam logs or telemetry.
 * State is in memory only: after a restart a still-stale scope alerts once more.
 */
export class ConsolidationHygieneTracker {
  private readonly alertedAnchorByScope = new Map<string, number>();

  constructor(
    private readonly defaultAlert: (
      alert: ConsolidationStaleAlert,
    ) => void = (): void => undefined,
  ) {}

  recordSuccess(scopeDir: string): void {
    this.alertedAnchorByScope.delete(resolve(scopeDir));
  }

  /**
   * Emits at most one alert per scope for a persisted failure-episode start
   * anchor when the last run was `cancelled` or `failed` and the current
   * failure episode has lasted at least `staleDays`.
   */
  evaluateStaleAlert(
    scopeDir: string,
    state: ConsolidationSchedulerState | null,
    options: ConsolidationStaleAlertOptions = {},
  ): ConsolidationStaleAlert | null {
    // A persisted success (manual or scheduled) re-arms the alert.
    if (state?.lastResult === 'success') {
      this.alertedAnchorByScope.delete(resolve(scopeDir));
    }
    if (
      state === null ||
      (state.lastResult !== 'cancelled' && state.lastResult !== 'failed')
    ) {
      return null;
    }
    const anchorMs = staleAnchorMs(state);
    if (anchorMs === null) {
      return null;
    }
    const staleThresholdDays = configuredConsolidationStaleDays(
      options.staleDays,
    );
    const nowMs = options.nowMs ?? Date.now();
    const elapsedMs = nowMs - anchorMs;
    if (
      !Number.isFinite(elapsedMs) ||
      elapsedMs < staleThresholdDays * MS_PER_DAY
    ) {
      return null;
    }

    const key = resolve(scopeDir);
    if (this.alertedAnchorByScope.get(key) === anchorMs) {
      return null;
    }
    setBoundedMapEntry(this.alertedAnchorByScope, key, anchorMs);

    const alert: ConsolidationStaleAlert = {
      scopeDir: key,
      lastResult: state.lastResult,
      lastReason: state.lastReason ?? null,
      lastConsolidatedAt: state.lastConsolidatedAt ?? null,
      lastRunAt: state.lastRunAt ?? null,
      daysSinceSuccess: Math.floor(
        (nowMs - (lastSuccessAnchorMs(state) ?? anchorMs)) / MS_PER_DAY,
      ),
      daysFailing: Math.floor(elapsedMs / MS_PER_DAY),
      staleThresholdDays,
    };
    const emit = options.onAlert ?? this.defaultAlert;
    emit(alert);
    return alert;
  }
}
