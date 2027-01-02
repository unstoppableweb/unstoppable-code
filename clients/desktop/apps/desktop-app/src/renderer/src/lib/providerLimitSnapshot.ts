import { subscriptionUsageLimits } from '@canopy/desktop-shared/lib/subscription-usage';
import type {
  AgentUsageOverview,
  NativeAccountProvider,
} from '@canopy/desktop-shared/types';
import { selectProviderUsageLimitResumeAt } from '@/lib/claudeUsageLimitResume';

export type ProviderLimitLookup =
  | { kind: 'checking' }
  | { kind: 'limited'; resetAt: number }
  | { kind: 'available' }
  | { kind: 'unknown' };

export type SettledProviderLimit = Exclude<
  ProviderLimitLookup,
  { kind: 'checking' }
>;

function hasParsableReset(value: unknown): boolean {
  if (typeof value === 'string') return Number.isFinite(Date.parse(value));
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const epochMs = value < 1_000_000_000_000 ? value * 1000 : value;
  return Number.isFinite(new Date(epochMs).getTime());
}

export function classifyProviderUsageSnapshot(
  snapshot: AgentUsageOverview,
  provider: NativeAccountProvider,
  now: number,
  model?: string,
): SettledProviderLimit {
  const summary = snapshot.providers.find(
    (candidate) => candidate.provider === provider,
  );
  if (!summary) return { kind: 'unknown' };
  const rateLimits = subscriptionUsageLimits({
    provider,
    rateLimits: summary.rateLimits,
    model,
    surface: 'claude-code',
  });
  const subscriptionSnapshot = {
    ...snapshot,
    providers: snapshot.providers.map((entry) =>
      entry === summary ? { ...entry, rateLimits: [...rateLimits] } : entry,
    ),
  };

  if (
    rateLimits.some((limits) =>
      [limits.primary, limits.secondary].some(
        (window) =>
          typeof window?.usedPercent === 'number' &&
          window.usedPercent >= 100 &&
          typeof window.resetsAt === 'number' &&
          !hasParsableReset(window.resetsAt),
      ),
    )
  )
    return { kind: 'unknown' };
  const resumeAt = selectProviderUsageLimitResumeAt(
    subscriptionSnapshot,
    provider,
    new Date(now),
  );
  const resetAt = resumeAt ? Date.parse(resumeAt) : Number.NaN;
  if (Number.isFinite(resetAt) && resetAt > now) {
    return { kind: 'limited', resetAt };
  }
  if (summary.error || summary.errorInfo) return { kind: 'unknown' };
  const hasReadableWindow = rateLimits.some((limits) =>
    [limits.primary, limits.secondary].some((window) =>
      Number.isFinite(window?.usedPercent),
    ),
  );
  if (!hasReadableWindow) return { kind: 'unknown' };
  const exhaustedWithoutReset = rateLimits.some((limits) =>
    [limits.primary, limits.secondary].some(
      (window) =>
        typeof window?.usedPercent === 'number' &&
        window.usedPercent >= 100 &&
        !hasParsableReset(window.resetsAt),
    ),
  );
  return exhaustedWithoutReset ? { kind: 'unknown' } : { kind: 'available' };
}
