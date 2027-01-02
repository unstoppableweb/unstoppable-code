import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { CodexProviderHostAiCreditsPort } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CLIENT_FEATURE_FLAGS,
  type CoreFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import { isOllamaModel } from '../../../model-catalog';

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

const LOCAL_ROUTING: NonNullable<WorkerAgentTurnLaunch['routing']> = {
  route: 'native_subscription',
  quota: 'clear',
  userCredential: false,
  nativeAccountChangedAtMs: null,
  modAdmission: false,
  modSurface: false,
};

export function claudeTurnRoutingOf(
  params: Pick<WorkerAgentTurnRunParams, 'launch' | 'model'>,
): ClaudeTurnRouting | undefined {
  const routing =
    params.launch?.routing ??
    (params.model !== null && isOllamaModel(params.model)
      ? LOCAL_ROUTING
      : undefined);
  return routing && createClaudeTurnRouting(routing);
}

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
