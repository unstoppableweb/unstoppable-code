import { useEffect, useState, type JSX } from 'react';
import { UsageIndicatorAccountSummary } from '@canopy/ui-shared/components';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useNavigationStore } from '@/stores/navigationStore';
import type { CopilotRefusalRepair } from '@/hooks/useCopilotRefusalRepair';
import { useUsageRefreshOnOpen } from './usageRefreshOnOpen';

export function CopilotAccountUsage({
  repair,
}: {
  readonly repair: CopilotRefusalRepair;
}): JSX.Element {
  const provider = useObservabilityStore((state) =>
    state.usage.providers.find((entry) => entry.provider === 'copilot'),
  );
  const initialize = useObservabilityStore((state) => state.initialize);
  const checking = useObservabilityStore(
    (state) => !state.initialized || state.refreshingProviders.has('copilot'),
  );
  const refresh = useObservabilityStore(
    (state) => state.refreshProviderUsageDetails,
  );
  const openSettings = useNavigationStore((state) => state.openSettings);
  const [refreshFailed, setRefreshFailed] = useState(false);
  useEffect(() => {
    void initialize();
  }, [initialize]);
  useUsageRefreshOnOpen('copilot', true);
  const needsConnection =
    (!provider && !checking) ||
    provider?.authState === 'unauthenticated' ||
    provider?.errorInfo?.kind === 'auth';
  const failed =
    refreshFailed || Boolean(provider?.error || provider?.errorInfo);
  const authenticated =
    provider?.authState === 'authenticated' && !needsConnection && !failed;
  const limits = authenticated ? (provider.rateLimits ?? []) : [];
  const status = needsConnection
    ? 'Connect Copilot to see account usage.'
    : failed
      ? (repair.message ?? 'Copilot account usage is unavailable.')
      : !provider || provider.authState === 'unknown'
        ? 'Checking Copilot account usage…'
        : !limits.length
          ? 'Copilot has not provided account usage details.'
          : undefined;
  return (
    <UsageIndicatorAccountSummary
      providerLabel="GitHub Copilot"
      account={authenticated ? provider.accountLabel : undefined}
      status={status}
      limits={limits.map((limit, index) => ({
        id: limit.limitId ?? String(index),
        label: limit.limitName ?? 'Account usage',
        usedPercent: limit.primary?.usedPercent,
        unlimited: limit.primary?.unlimited,
        resetsAt: limit.primary?.resetsAt,
      }))}
      {...(failed && !needsConnection && repair.action
        ? { statusAction: repair.action }
        : {})}
      {...(failed && !needsConnection
        ? {
            onRetry: (): Promise<void> => {
              setRefreshFailed(false);
              return refresh('copilot')
                .then(() => undefined)
                .catch(() => setRefreshFailed(true));
            },
          }
        : {})}
      onManage={(): void => openSettings('account')}
    />
  );
}
