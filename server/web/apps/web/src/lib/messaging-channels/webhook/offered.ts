import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isWebhookOrchestratorRequestsEnabledFor } from '@/lib/feature-flags/webhook-orchestrator-requests';

export async function webhookOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  return isWebhookOrchestratorRequestsEnabledFor({
    ...user,
    isAnonymous: user.isAnonymous ?? false,
  });
}
