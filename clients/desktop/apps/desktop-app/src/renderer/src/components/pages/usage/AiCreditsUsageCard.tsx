import { type JSX } from 'react';
import {
  computeAiCreditsAlertLevel,
  usageAlertColorClass,
} from '@canopy/desktop-shared/lib/usage-alert';
import { resolveAiCreditsFundingSource } from '@canopy/desktop-shared/lib/ai-credits-funding';
import { resolveCreditsBillingPath } from '@canopy/protocol/billing';
import {
  ProviderUsageAccountRow,
  UsageGroup,
  UsageRowList,
} from '@canopy/ui-shared';
import { BalanceSurface } from '@canopy/ui-app/credits';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useAccountProxyStatus } from '@/stores/accountProxyStore';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import { openSettingsPathOrWeb } from '@/lib/navigation/settings-destinations';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { formatCredits } from '@/lib/ai-credits-format';
import { brandText } from '@/lib/brand';
import { UsageErrorNotice, resolveUsageErrorInfo } from './UsageErrorNotice';

export function AiCreditsUsageCard(): JSX.Element {
  const { state, routingMode, refreshing, refresh } = useAiCreditsUsage();
  const usage = useObservabilityStore((s) => s.usage);
  const accountProxy = useAccountProxyStatus();
  const isGuest = useIsGuestCredential();
  const billingEnabled = useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key),
  );
  const contextHydrated = useWorkspaceContextStore((s) => s.hydrated);
  const workspaceContext = useWorkspaceContextStore((s) => s.state.context);
  const contextOrganizations = useWorkspaceContextStore(
    (s) => s.state.organizations,
  );
  const openManageCredits =
    !billingEnabled || isGuest || !contextHydrated
      ? null
      : (): void => {
          openSettingsPathOrWeb(
            resolveCreditsBillingPath(workspaceContext, contextOrganizations),
          );
        };

  const errorInfo =
    state?.connected && state.error
      ? resolveUsageErrorInfo(undefined, state.error)
      : null;

  if (!state || (!errorInfo && (Boolean(state.error) || !state.balance))) {
    return <></>;
  }

  const balance = state.balance;
  const credits = balance?.credits ?? 0;
  const alertLevel = computeAiCreditsAlertLevel(
    state,
    routingMode,
    usage,
    accountProxy,
  );
  const funding = resolveAiCreditsFundingSource(
    errorInfo && balance ? { ...state, error: null } : state,
  );
  const accountEmail = isGuest ? null : state.email;

  const balanceDetail = !balance ? null : funding.kind === 'org-pool' ? (
    <>
      <span
        className={usageAlertColorClass(alertLevel)}
        data-testid="usage-card-ai-credits-balance"
      >
        Covered by {funding.orgName}
      </span>
      {' · '}
      <span data-testid="usage-card-ai-credits-personal-balance">
        Personal balance: {formatCredits(credits)}
      </span>
    </>
  ) : (
    <>
      <span
        className={usageAlertColorClass(alertLevel)}
        data-testid="usage-card-ai-credits-balance"
      >
        {formatCredits(credits)}
      </span>{' '}
      left
    </>
  );

  return (
    <UsageGroup title={brandText.appName} testId="usage-card-ai-credits">
      <UsageRowList>
        {balanceDetail ? (
          <BalanceSurface
            density="row"
            frame="list"
            detail={balanceDetail}
            onManage={openManageCredits}
            manageTestId="usage-card-ai-credits-manage"
          />
        ) : null}
        {accountEmail ? (
          <ProviderUsageAccountRow
            accountLabel={accountEmail}
            statusLabel="Signed in"
            testId="usage-card-ai-credits-account"
          >
            {null}
          </ProviderUsageAccountRow>
        ) : null}
      </UsageRowList>

      {errorInfo && (
        <UsageErrorNotice
          label="AI Credits"
          testIdPrefix="usage-card-ai-credits"
          info={errorInfo}
          onRetry={(): void => refresh()}
          retrying={refreshing}
          frameless
        />
      )}
    </UsageGroup>
  );
}
