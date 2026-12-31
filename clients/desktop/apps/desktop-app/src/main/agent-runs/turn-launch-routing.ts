import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import {
  isGatewayOnlyModel,
  isOrgGatewayRoute,
  isRemovedGatewayOnlyModel,
  needsOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isProviderQuotaReached } from '../agents/ai-credits-quota-state';
import { resolveAiCreditsRoutingActivation } from '../agents/ai-credits-routing';
import { getNativeAccountChangedAt } from '../agents/native-account-change';
import { peekSignedOutBillingRoute } from '../agents/no-billing-source-refusal';
import { hasUserSuppliedProviderCredential } from '../agents/user-supplied-credential';
import { getFeatureFlagService } from '../feature-flags';
import type { ClaudeTurnRoutingBuild } from './turn-launch';

/**
 * The routing facts main derives at send time for a Claude worker turn, or
 * why the turn must stay in process. Kept out of turn-launch.ts, whose
 * importers sit on the daemon owner's load path; this module pulls in the
 * billing and settings graph, so callers load it lazily.
 */
export function deriveClaudeTurnRouting(
  options: AgentSessionOptions,
  aiCreditsRouteId: string | undefined,
): ClaudeTurnRoutingBuild {
  const harness = 'claude';
  // Until CAN-6997 the daemon can only use an explicitly proxy-free
  // subscription. A gateway-only model outranks a subscription override.
  if (
    options.providerType !== 'claude' ||
    options.accountProxyRouting !== 'off' ||
    options.requiredAccountProxyConnectionId !== undefined ||
    aiCreditsRouteId !== undefined ||
    [options.model, options.selectedModel].some(
      (id) =>
        id?.includes('@') ||
        isGatewayOnlyModel(id) ||
        isOrgGatewayRoute(id) ||
        isRemovedGatewayOnlyModel(id) ||
        needsOwnerGatewayModelId(id),
    ) ||
    (!options.subscriptionBillingOverride &&
      (resolveAiCreditsRoutingActivation(undefined, harness) ||
        peekSignedOutBillingRoute(harness) !== 'native'))
  )
    return { ok: false, reason: 'the turn requires in-process billing' };
  const changedAt = getNativeAccountChangedAt(harness);
  const flags = getFeatureFlagService();
  return {
    ok: true,
    routing: {
      route: 'native_subscription',
      quota: isProviderQuotaReached(harness) ? 'reached' : 'clear',
      userCredential: hasUserSuppliedProviderCredential(
        harness,
        options.projectId,
      ),
      nativeAccountChangedAtMs:
        changedAt === undefined ? null : Math.trunc(changedAt),
      modAdmission: flags.isEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
      ),
      modSurface: flags.isEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
      ),
    },
  };
}
