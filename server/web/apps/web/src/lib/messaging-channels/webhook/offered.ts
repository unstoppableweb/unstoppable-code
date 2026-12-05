import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isWebhookOrchestratorRequestsEnabledFor } from '@/lib/feature-flags/webhook-orchestrator-requests';

/**
 * Whether Settings → Connections offers the Webhook row to this person
 * (CAN-9006): the webhook flag is on for them. The webhook needs no bot or
 * app configuration, so the flag is the whole rule. The page data, the nav
 * and the token routes all use it.
 */
export async function webhookOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  return isWebhookOrchestratorRequestsEnabledFor({
    ...user,
    isAnonymous: user.isAnonymous ?? false,
  });
}
