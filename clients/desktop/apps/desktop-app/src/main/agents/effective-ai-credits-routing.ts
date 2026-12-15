// Which stored AI Credits routing still applies to a chat (CAN-4200).
//
// Session routing stops after its reset time or after a later native account
// change. Main ignores stale routing at every billing decision (the routing
// resolvers, the session signature, and send ingress) rather than rewriting
// the tab; the renderer clears the stored value. Kept apart from
// `ai-credits-routing.ts` so those callers stay light to load.

import type {
  AiCreditsRoutingState,
  ChatSendMessageRequest,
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

/**
 * A chat's stored routing, or `undefined` when it no longer applies: session
 * routing after its reset time or after a later native account change.
 */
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

/**
 * A send request without stale session routing, so Auto's lane choice and the
 * dispatched session agree with the routing resolvers.
 */
export function withEffectiveAiCreditsRouting(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  if (
    effectiveTabAiCreditsRouting(
      request.aiCreditsRouting,
      billedProviderFor(request.providerType, request.executionHarness),
    ) === request.aiCreditsRouting
  ) {
    return request;
  }
  const next = { ...request };
  delete next.aiCreditsRouting;
  return next;
}
