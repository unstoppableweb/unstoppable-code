import { subscriptionUsageLimits } from '@canopy/desktop-shared/lib/subscription-usage';
import type {
  AgentProviderType,
  AgentUsageOverview,
  ProviderRateLimitSnapshot,
  ProviderRateLimitWindow,
  UsageLimitedSessionItem,
} from '@canopy/desktop-shared/types';

const MINUTES_PER_DAY = 24 * 60;

function resetsAtMs(resetsAt: string | number | undefined): number | undefined {
  if (resetsAt === undefined) {
    return undefined;
  }
  if (typeof resetsAt === 'number') {
    return Number.isFinite(new Date(resetsAt).getTime()) ? resetsAt : undefined;
  }
  const parsed = Date.parse(resetsAt);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function windowBlocks(
  window: { usedPercent?: number; resetsAt?: string | number } | undefined,
  nowMs: number,
): boolean {
  if (window?.usedPercent === undefined || window.usedPercent < 100) {
    return false;
  }
  const resetMs = resetsAtMs(window.resetsAt);
  return resetMs === undefined || resetMs > nowMs;
}

interface BlockingWindow {
  limit: ProviderRateLimitSnapshot;
  window: ProviderRateLimitWindow;
  resetMs?: number;
}

function blockingWindows(
  provider: AgentProviderType,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
  nowMs: number,
): BlockingWindow[] {
  const blocking: BlockingWindow[] = [];
  for (const limit of subscriptionUsageLimits({ provider, rateLimits })) {
    for (const window of [limit.primary, limit.secondary]) {
      if (window && windowBlocks(window, nowMs)) {
        const parsedResetMs = resetsAtMs(window.resetsAt);
        const resetMs =
          parsedResetMs !== undefined &&
          Number.isFinite(new Date(parsedResetMs).getTime())
            ? parsedResetMs
            : undefined;
        blocking.push(
          resetMs === undefined
            ? { limit, window }
            : { limit, window, resetMs },
        );
      }
    }
  }
  return blocking;
}

export function hasBlockingRateLimit(
  provider: AgentProviderType,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
  nowMs: number,
): boolean {
  return blockingWindows(provider, rateLimits, nowMs).length > 0;
}

function windowDurationMins(
  limit: ProviderRateLimitSnapshot,
  window: ProviderRateLimitWindow,
): number | undefined {
  if (
    window.windowDurationMins !== undefined &&
    window.windowDurationMins > 0
  ) {
    return window.windowDurationMins;
  }
  const id = (limit.limitId ?? '').toLowerCase();
  if (id === 'five_hour' || id === 'session') return 5 * 60;
  if (id.startsWith('seven_day') || id.startsWith('weekly')) {
    return 7 * MINUTES_PER_DAY;
  }
  return undefined;
}

function windowLabel(
  limit: ProviderRateLimitSnapshot,
  window: ProviderRateLimitWindow,
): string {
  const minutes = windowDurationMins(limit, window);
  if (minutes === undefined) return 'Usage limit';
  if (minutes === 7 * MINUTES_PER_DAY) return 'Weekly limit';
  if (minutes % MINUTES_PER_DAY === 0) {
    return `${minutes / MINUTES_PER_DAY}-day limit`;
  }
  if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
  return `${minutes}-minute limit`;
}

export interface BlockingRateLimitDetail {
  windowLabel: string;
  displayResetMs?: number;
  hasAdditionalUnknownReset?: true;
  resetMs?: number;
}

export function describeBlockingRateLimit(
  provider: AgentProviderType,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
  nowMs: number,
): BlockingRateLimitDetail | null {
  const blocking = blockingWindows(provider, rateLimits, nowMs);
  const first = blocking[0];
  if (!first) return null;
  const unknown = blocking.find((candidate) => candidate.resetMs === undefined);
  const known = blocking.filter((candidate) => candidate.resetMs !== undefined);
  let farthest = known[0];
  if (!farthest) {
    const detail: BlockingRateLimitDetail = {
      windowLabel: windowLabel(first.limit, first.window),
    };
    if (blocking.length > 1) detail.hasAdditionalUnknownReset = true;
    return detail;
  }
  for (const candidate of known) {
    if ((candidate.resetMs ?? 0) > (farthest.resetMs ?? 0))
      farthest = candidate;
  }
  if (unknown) {
    return {
      windowLabel: windowLabel(farthest.limit, farthest.window),
      displayResetMs: farthest.resetMs,
      hasAdditionalUnknownReset: true,
    };
  }
  return {
    windowLabel: windowLabel(farthest.limit, farthest.window),
    ...(farthest.resetMs === undefined ? {} : { resetMs: farthest.resetMs }),
  };
}

export type SessionResumeReadiness =
  | { state: 'ready' }
  | {
      state: 'waiting';
      provider: AgentProviderType;
      windowLabel: string;
      hasAdditionalUnknownReset?: true;
      resetMs?: number;
      displayResetMs?: number;
    };

const READY: SessionResumeReadiness = { state: 'ready' };

export function sessionResumeReadiness(
  session: { provider?: AgentProviderType; resetsAt?: number },
  usage: AgentUsageOverview | undefined,
  nowMs: number,
): SessionResumeReadiness {
  const provider = session.provider;
  if (!provider) return READY;
  const summary = usage?.providers.find(
    (candidate) => candidate.provider === provider,
  );
  const detail = describeBlockingRateLimit(
    provider,
    summary?.rateLimits,
    nowMs,
  );
  if (!detail) return READY;
  const fallbackMs =
    session.resetsAt !== undefined &&
    Number.isFinite(new Date(session.resetsAt).getTime()) &&
    session.resetsAt > nowMs
      ? session.resetsAt
      : undefined;
  const displayResetMs = detail.displayResetMs ?? detail.resetMs ?? fallbackMs;
  return {
    state: 'waiting',
    provider,
    windowLabel: detail.windowLabel,
    ...(detail.hasAdditionalUnknownReset
      ? { hasAdditionalUnknownReset: true }
      : {}),
    ...(detail.resetMs === undefined ? {} : { resetMs: detail.resetMs }),
    ...(displayResetMs === undefined ? {} : { displayResetMs }),
  };
}

export interface ResumeReadinessSummary {
  total: number;
  readyCount: number;
  waitingCount: number;
  chatCount: number;
  pipelineCount: number;
  readyChatCount: number;
  readyPipelineCount: number;
  waitingProviders: AgentProviderType[];
  sharedWaitingResetMs?: number;
}

export const EMPTY_RESUME_READINESS_SUMMARY: ResumeReadinessSummary = {
  total: 0,
  readyCount: 0,
  waitingCount: 0,
  chatCount: 0,
  pipelineCount: 0,
  readyChatCount: 0,
  readyPipelineCount: 0,
  waitingProviders: [],
};

export function summarizeResumeReadiness(
  entries: readonly {
    key: string;
    kind: UsageLimitedSessionItem['kind'];
    readiness: SessionResumeReadiness;
  }[],
): ResumeReadinessSummary {
  const byKey = new Map<
    string,
    { kind: UsageLimitedSessionItem['kind']; readiness: SessionResumeReadiness }
  >();
  entries.forEach((entry) => byKey.set(entry.key, entry));
  let readyCount = 0;
  let waitingCount = 0;
  let chatCount = 0;
  let readyChatCount = 0;
  let readyPipelineCount = 0;
  const providers = new Set<AgentProviderType>();
  const resets = new Set<number | undefined>();
  byKey.forEach(({ kind, readiness }) => {
    if (kind === 'chat') chatCount += 1;
    if (readiness.state === 'ready') {
      readyCount += 1;
      if (kind === 'chat') readyChatCount += 1;
      else readyPipelineCount += 1;
      return;
    }
    waitingCount += 1;
    providers.add(readiness.provider);
    resets.add(readiness.resetMs);
  });
  const [onlyReset] = Array.from(resets);
  const sharedWaitingResetMs =
    resets.size === 1 && onlyReset !== undefined ? onlyReset : undefined;
  return {
    total: byKey.size,
    readyCount,
    waitingCount,
    chatCount,
    pipelineCount: byKey.size - chatCount,
    readyChatCount,
    readyPipelineCount,
    waitingProviders: Array.from(providers).sort(),
    ...(sharedWaitingResetMs === undefined ? {} : { sharedWaitingResetMs }),
  };
}

export function selectBlockingResetAtMs(
  provider: AgentProviderType,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
  nowMs: number,
): number | null {
  let latest: number | null = null;
  for (const limit of subscriptionUsageLimits({ provider, rateLimits })) {
    for (const window of [limit.primary, limit.secondary]) {
      if (!windowBlocks(window, nowMs)) {
        continue;
      }
      const resetMs = resetsAtMs(window?.resetsAt);
      if (resetMs === undefined) {
        return null;
      }
      latest = latest === null ? resetMs : Math.max(latest, resetMs);
    }
  }
  return latest;
}
