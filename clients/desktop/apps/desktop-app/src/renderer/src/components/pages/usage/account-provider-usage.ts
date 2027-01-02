import type {
  AgentProviderType,
  AgentUsageOverview,
  ProviderUsageSummary,
} from '@canopy/desktop-shared/types';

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

export function selectAccountProviderUsageSummaries(
  usage: AgentUsageOverview,
): AccountProviderUsageSummary[] {
  return usage.providers.filter(isAccountProviderUsageSummary);
}
