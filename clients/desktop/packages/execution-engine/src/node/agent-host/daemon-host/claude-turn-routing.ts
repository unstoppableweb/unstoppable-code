import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';
import type { CodexProviderHostAiCreditsPort } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CLIENT_FEATURE_FLAGS,
  type CoreFeatureFlagKey,
} from '@canopy/protocol/feature-flags';

export interface ClaudeTurnRouting {
  isFeatureFlagEnabled(key: CoreFeatureFlagKey): boolean;
  readonly nativeAccountChangedAtMs: number | null;
  readonly billing: Pick<
    CodexProviderHostAiCreditsPort,
    | 'getAiCreditsRoutingContext'
    | 'hasUserSuppliedProviderCredential'
    | 'resolveAiCreditsRoutingDecision'
  > & {
    peekProviderQuotaReached(provider: 'claude'): boolean;
  };
}

/** Run-local answers for the host's runtime and session ports. Never install
 * a process-global quota latch or let a reused host retain the previous run. */
export function createClaudeTurnRouting(
  routing: NonNullable<WorkerAgentTurnLaunch['routing']>,
): ClaudeTurnRouting {
  return {
    nativeAccountChangedAtMs: routing.nativeAccountChangedAtMs,
    isFeatureFlagEnabled: (key) => {
      if (key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key)
        return routing.modAdmission;
      if (key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key)
        return routing.modSurface;
      return false;
    },
    billing: {
      peekProviderQuotaReached: () => routing.quota === 'reached',
      hasUserSuppliedProviderCredential: (provider) =>
        provider === 'claude' && routing.userCredential,
      getAiCreditsRoutingContext: () => Promise.resolve(null),
      resolveAiCreditsRoutingDecision: () =>
        Promise.resolve({ kind: 'native' as const }),
    },
  };
}
