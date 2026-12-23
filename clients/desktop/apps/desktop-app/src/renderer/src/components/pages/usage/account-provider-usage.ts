import type {
  AgentProviderType,
  AgentUsageOverview,
  ProviderUsageSummary,
} from '@canopy/desktop-shared/types';

/** Harnesses whose own sign-in the Usage page offers (`Log in`). */
export type UsageLoginProvider = Extract<AgentProviderType, 'claude' | 'codex'>;
export type LoginProviderUsageSummary = ProviderUsageSummary & {
  provider: UsageLoginProvider;
};

export type UsageAccountProvider =
  | UsageLoginProvider
  | 'cursor'
  | 'copilot'
  | 'opencode';
export type AccountProviderUsageSummary =
  | LoginProviderUsageSummary
  | (ProviderUsageSummary & { provider: 'cursor' })
  | (ProviderUsageSummary & { provider: 'copilot' });

function isAccountProviderUsageSummary(
  provider: ProviderUsageSummary,
): provider is AccountProviderUsageSummary {
  return (
    provider.provider === 'claude' ||
    provider.provider === 'codex' ||
    provider.provider === 'cursor' ||
    provider.provider === 'copilot'
  );
}

/**
 * Account-usage summaries in wire order. Shared by the Usage page, the Usage
 * panel and the sidebar's account row, so all three list the same accounts.
 */
export function selectAccountProviderUsageSummaries(
  usage: AgentUsageOverview,
): AccountProviderUsageSummary[] {
  return usage.providers.filter(isAccountProviderUsageSummary);
}
