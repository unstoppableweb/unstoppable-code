import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isProviderQuotaReached } from '../agents/ai-credits-quota-state';
import { getNativeAccountChangedAt } from '../agents/native-account-change';
import { hasUserSuppliedProviderCredential } from '../agents/user-supplied-credential';
import { getFeatureFlagService } from '../feature-flags';
import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';

export function nativeClaudeTurnRouting(
  projectId: AgentSessionOptions['projectId'],
): NonNullable<WorkerAgentTurnLaunch['routing']> {
  const harness = 'claude';
  const changedAt = getNativeAccountChangedAt(harness);
  const flags = getFeatureFlagService();
  return {
    route: 'native_subscription',
    quota: isProviderQuotaReached(harness) ? 'reached' : 'clear',
    userCredential: hasUserSuppliedProviderCredential(harness, projectId),
    nativeAccountChangedAtMs:
      changedAt === undefined ? null : Math.trunc(changedAt),
    modAdmission: flags.isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
    ),
    modSurface: flags.isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
    ),
  };
}
