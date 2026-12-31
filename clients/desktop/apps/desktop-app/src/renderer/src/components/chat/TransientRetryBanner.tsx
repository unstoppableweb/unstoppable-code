import type { JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  Notice,
  RetryCountdown,
  getModelCatalogProviderLabel,
} from '@canopy/ui-shared';
import type { ChatBannerTarget } from '@/stores/aiCreditsBannerStore';
import { useTransientRetryState } from '@/stores/transientRetryBannerStore';

interface TransientRetryBannerProps {
  target: ChatBannerTarget | null;
}

export function TransientRetryBanner({
  target,
}: TransientRetryBannerProps): JSX.Element | null {
  const state = useTransientRetryState(target);
  if (!target || !state || state.exhausted) return null;

  const dismiss = (): void => {
    void window.api.chat
      .cancelTransientRetry(target)
      .catch(reportClientAppError);
  };

  return (
    <Notice
      intent="attention"
      title={`${getModelCatalogProviderLabel(state.provider)} didn't respond`}
      data-testid="chat-input-transient-retry-banner"
      onDismiss={dismiss}
      dismissLabel="Dismiss retry notice"
      dismissTestId="chat-input-transient-retry-dismiss"
    >
      <RetryCountdown {...state} />
    </Notice>
  );
}
