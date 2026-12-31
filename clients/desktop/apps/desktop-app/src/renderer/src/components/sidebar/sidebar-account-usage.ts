import type { AccountProxyHarness } from '@canopy/desktop-shared/lib/account-proxy';
import { projectAccountProxyPoolAccounts } from '@canopy/desktop-shared/lib/account-proxy-usage-projection';
import { buildProviderUsageWindows } from '@canopy/desktop-shared/lib/provider-usage-windows';
import { subscriptionUsageLimits } from '@canopy/desktop-shared/lib/subscription-usage';
import type {
  AgentUsageOverview,
  ProviderUsageSummary,
} from '@canopy/desktop-shared/types';
import type { AccountProxyStatus } from '@canopy/desktop-shared/types/account-proxy';
import {
  buildSidebarAccountUsage,
  type SidebarUsageSnapshot,
  type SidebarUsageSource,
} from '@canopy/ui-app';
import { selectAccountProviderUsageSummaries } from '@/components/pages/usage/account-provider-usage';
import {
  ACCOUNT_PROXY_ROUTING_STRATEGY_LABELS,
  accountProxyPoolNotice,
} from '@/components/settings/account-proxy/accountProxyCopy';
import { refreshAccountProxyStatus } from '@/stores/accountProxyStore';

export type SidebarUsageLiveAuth = Readonly<
  Partial<Record<AccountProxyHarness, boolean | null>>
>;

function isAccountProxyHarness(
  provider: ProviderUsageSummary['provider'],
): provider is AccountProxyHarness {
  return provider === 'claude' || provider === 'codex';
}

function sidebarUsagePoolSource(
  accountProxy: AccountProxyStatus | null,
  harness: AccountProxyHarness,
): Pick<SidebarUsageSource, 'proxyAccounts' | 'proxyRouting'> {
  if (accountProxy === null || accountProxyPoolNotice(accountProxy, harness)) {
    return {};
  }
  const strategy = accountProxy.routing?.strategy;
  return {
    proxyAccounts: projectAccountProxyPoolAccounts(
      accountProxy.accounts,
      harness,
    ),
    proxyRouting:
      strategy === undefined
        ? null
        : ACCOUNT_PROXY_ROUTING_STRATEGY_LABELS[strategy],
  };
}

function sidebarUsageSource(
  summary: ProviderUsageSummary,
  proxied: ReadonlySet<AccountProxyHarness>,
  accountProxy: AccountProxyStatus | null,
  liveAuth: SidebarUsageLiveAuth,
): SidebarUsageSource {
  const harness = isAccountProxyHarness(summary.provider)
    ? summary.provider
    : null;
  const isProxied = harness !== null && proxied.has(harness);
  const limits = subscriptionUsageLimits({
    provider: summary.provider,
    rateLimits: summary.rateLimits,
  });
  return {
    provider: summary.provider,
    authState: summary.authState,
    errorKind: summary.errorInfo?.kind ?? null,
    accountLabel: summary.accountLabel ?? summary.accountEmail ?? null,
    planLabel: summary.subscriptionLabel ?? null,
    hasReportedLimits: (summary.rateLimits?.length ?? 0) > 0,
    windows: buildProviderUsageWindows(summary.provider, [...limits]),
    ...(summary.lastUpdatedAt === undefined
      ? {}
      : { lastUpdatedAt: summary.lastUpdatedAt }),
    proxied: isProxied,
    ...(isProxied ? sidebarUsagePoolSource(accountProxy, harness) : {}),
    signedOut: harness !== null && liveAuth[harness] === false,
  };
}

export function buildSidebarUsageSnapshot(
  usage: AgentUsageOverview,
  proxied: ReadonlySet<AccountProxyHarness>,
  accountProxy: AccountProxyStatus | null,
  liveAuth: SidebarUsageLiveAuth = {},
): SidebarUsageSnapshot {
  return buildSidebarAccountUsage(
    selectAccountProviderUsageSummaries(usage).map((summary) =>
      sidebarUsageSource(summary, proxied, accountProxy, liveAuth),
    ),
  );
}

export const SIDEBAR_POOL_USAGE_CARD_READ_FLOOR_MS = 30_000;
let sidebarPoolUsageReadAt = Number.NEGATIVE_INFINITY;

export function readSidebarPoolUsage(reason: 'missing' | 'card-open'): void {
  const now = Date.now();
  if (
    reason === 'card-open' &&
    now - sidebarPoolUsageReadAt < SIDEBAR_POOL_USAGE_CARD_READ_FLOOR_MS
  ) {
    return;
  }
  sidebarPoolUsageReadAt = now;
  void refreshAccountProxyStatus({ refreshUsage: true });
}
