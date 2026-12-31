import type {
  AiCreditsRoutingState,
  NativeAccountProvider,
} from '@canopy/desktop-shared/types';
import {
  billedProviderFor,
  isAiCreditsRoutingInEffect,
} from '@canopy/desktop-shared/ai-credits-routing-state';
import {
  getNativeAccountChangedAt,
  getNativeSubscriptionRestoredAt,
} from './native-account-change';

export { billedProviderFor };

export function effectiveTabAiCreditsRouting(
  routing: AiCreditsRoutingState | undefined,
  provider: NativeAccountProvider | undefined,
  now = Date.now(),
): AiCreditsRoutingState | undefined {
  return isAiCreditsRoutingInEffect(routing, {
    now,
    ...(provider
      ? {
          accountChangedAt: getNativeAccountChangedAt(provider),
          subscriptionRestoredAt: getNativeSubscriptionRestoredAt(provider),
        }
      : {}),
  })
    ? routing
    : undefined;
}
