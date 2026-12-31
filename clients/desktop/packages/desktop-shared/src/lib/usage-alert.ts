import {
  USAGE_ALERT_CRITICAL_THRESHOLD,
  USAGE_ALERT_WARNING_THRESHOLD,
} from '@canopy/protocol/provider-usage';
import type {
  AgentUsageOverview,
  ProviderRateLimitWindow,
  ProviderUsageSummary,
} from '@canopy/execution-engine/types/observability';
import type { AiCreditsRoutingMode, CanopyCloudAiCreditsState } from '../types';
import type { AccountProxyStatus } from '../types/account-proxy';
import { subscriptionUsageLimits } from './subscription-usage';
import { resolveAiCreditsFundingSource } from './ai-credits-funding';
import {
  accountProxyAccountsForHarness,
  isAccountProxyAccountReady,
  resolveProviderAccountSource,
  type AccountProxyHarness,
} from './account-proxy';

export type UsageAlertLevel = 'normal' | 'warning' | 'critical';

export {
  USAGE_ALERT_CRITICAL_THRESHOLD,
  USAGE_ALERT_WARNING_THRESHOLD,
} from '@canopy/protocol/provider-usage';

const ACCOUNT_PROXY_HARNESSES: readonly AccountProxyHarness[] = [
  'claude',
  'codex',
];

function accountProxyPoolAlertLevel(
  accountProxy: AccountProxyStatus,
  harness: AccountProxyHarness,
): UsageAlertLevel {
  const accounts = accountProxyAccountsForHarness(
    accountProxy.accounts,
    harness,
  );
  if (accounts.length === 0) return 'normal';
  const ready = accounts.filter(isAccountProxyAccountReady);
  if (ready.length === 0) return 'critical';
  return ready.every((account) =>
    account.limits.some(
      (limit) => limit.usedPercent >= USAGE_ALERT_WARNING_THRESHOLD,
    ),
  )
    ? 'warning'
    : 'normal';
}

export interface UsageAlertAccountProxyRoute {
  readonly status: AccountProxyStatus | null;
  readonly aiCreditsRoutingMode: AiCreditsRoutingMode | null;
}

function accountProxyPools(
  accountProxy: UsageAlertAccountProxyRoute | null | undefined,
): ReadonlyMap<string, UsageAlertLevel> {
  const pools = new Map<string, UsageAlertLevel>();
  const status = accountProxy?.status;
  if (!accountProxy || !status) return pools;
  for (const harness of ACCOUNT_PROXY_HARNESSES) {
    if (
      resolveProviderAccountSource({
        status,
        harness,
        aiCreditsRoutingMode: accountProxy.aiCreditsRoutingMode,
      }) === 'native'
    ) {
      continue;
    }
    pools.set(harness, accountProxyPoolAlertLevel(status, harness));
  }
  return pools;
}

export function computeUsageAlertLevel(
  usage: AgentUsageOverview,
  accountProxy?: UsageAlertAccountProxyRoute | null,
): UsageAlertLevel {
  const pools = accountProxyPools(accountProxy);
  const poolLevels = Array.from(pools.values());
  if (poolLevels.includes('critical')) return 'critical';
  let hasWarning = poolLevels.includes('warning');
  for (const provider of usage.providers) {
    if (pools.has(provider.provider)) continue;
    for (const rl of subscriptionUsageLimits({
      provider: provider.provider,
      rateLimits: provider.rateLimits,
    })) {
      const windows: Array<ProviderRateLimitWindow | undefined> = [
        rl.primary,
        rl.secondary,
      ];
      for (const w of windows) {
        if (w?.usedPercent != null) {
          if (w.usedPercent >= USAGE_ALERT_CRITICAL_THRESHOLD) {
            return 'critical';
          }
          if (w.usedPercent >= USAGE_ALERT_WARNING_THRESHOLD) {
            hasWarning = true;
          }
        }
      }
    }
  }
  return hasWarning ? 'warning' : 'normal';
}

export const AI_CREDITS_LOW_BALANCE_WARNING = 4;

function isAuthenticatedCloudProvider(provider: ProviderUsageSummary): boolean {
  return (
    (provider.provider === 'claude' || provider.provider === 'codex') &&
    provider.authState === 'authenticated'
  );
}

function isProviderOutOfQuota(provider: ProviderUsageSummary): boolean {
  for (const rl of subscriptionUsageLimits({
    provider: provider.provider,
    rateLimits: provider.rateLimits,
  })) {
    for (const w of [rl.primary, rl.secondary]) {
      if (w?.usedPercent != null && w.usedPercent >= 100) {
        return true;
      }
    }
  }
  return false;
}

export function isAiCreditsActiveMethod(
  routingMode: AiCreditsRoutingMode | null,
  usage: AgentUsageOverview,
  accountProxy?: AccountProxyStatus | null,
): boolean {
  if (routingMode === 'on') return true;
  if (routingMode !== 'on-quota') return false;
  const proxyServesAHarness = ACCOUNT_PROXY_HARNESSES.some(
    (harness) =>
      resolveProviderAccountSource({
        status: accountProxy ?? null,
        harness,
        aiCreditsRoutingMode: routingMode,
      }) === 'account-proxy',
  );
  if (proxyServesAHarness) return false;
  return usage.providers
    .filter(isAuthenticatedCloudProvider)
    .every(isProviderOutOfQuota);
}

export function computeAiCreditsAlertLevel(
  state: CanopyCloudAiCreditsState | null,
  routingMode: AiCreditsRoutingMode | null,
  usage: AgentUsageOverview,
  accountProxy?: AccountProxyStatus | null,
): UsageAlertLevel {
  if (!state || !state.connected || state.noUdAccount || state.error) {
    return 'normal';
  }
  if (!isAiCreditsActiveMethod(routingMode, usage, accountProxy)) {
    return 'normal';
  }
  if (resolveAiCreditsFundingSource(state).kind === 'org-pool') return 'normal';
  const credits = state.balance?.credits ?? 0;
  if (state.balance?.eligible !== true || credits <= 0) return 'critical';
  if (credits < AI_CREDITS_LOW_BALANCE_WARNING) return 'warning';
  return 'normal';
}

export function maxUsageAlertLevel(
  ...levels: UsageAlertLevel[]
): UsageAlertLevel {
  if (levels.includes('critical')) return 'critical';
  if (levels.includes('warning')) return 'warning';
  return 'normal';
}

export function usageAlertColorClass(level: UsageAlertLevel): string {
  if (level === 'critical') return 'fg-destructive';
  if (level === 'warning') return 'fg-warning';
  return 'fg-secondary';
}
