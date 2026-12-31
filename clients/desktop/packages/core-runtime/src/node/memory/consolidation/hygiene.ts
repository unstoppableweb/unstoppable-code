import { resolve } from 'node:path';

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
  daysSinceSuccess: number;
  daysFailing: number;
  staleThresholdDays: number;
}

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

  evaluateStaleAlert(
    scopeDir: string,
    state: ConsolidationSchedulerState | null,
  ): ConsolidationStaleAlert | null {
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
    const nowMs = Date.now();
    const elapsedMs = nowMs - anchorMs;
    if (
      !Number.isFinite(elapsedMs) ||
      elapsedMs < DEFAULT_CONSOLIDATION_STALE_DAYS * MS_PER_DAY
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
      staleThresholdDays: DEFAULT_CONSOLIDATION_STALE_DAYS,
    };
    this.defaultAlert(alert);
    return alert;
  }
}
