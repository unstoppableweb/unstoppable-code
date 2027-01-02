import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useOpenCodeChatAvailable } from './useOpenCodeChatAvailable';
import { useCopilotChatAvailable } from './useCopilotChatAvailable';
import { useMemo } from 'react';
import type {
  AgentProviderType,
  AiCreditsScopeRequest,
} from '@canopy/desktop-shared/types';
import { useClaudeAuthStatus } from './useClaudeAuthStatus';
import { useCodexAuthStatus } from './useCodexAuthStatus';
import {
  useAiCreditsAvailability,
  type AiCreditsAvailability,
} from './useAiCreditsAvailability';
import { isAccountProxyReadyForHarness } from '@canopy/desktop-shared/lib/account-proxy';
import { useAccountProxyStatus } from '@/stores/accountProxyStore';

export interface ProviderModelAvailability {
  selectable: boolean;
  nativeAuth: boolean;
  creditsEligible: boolean;
  loading: boolean;
  nativeAuthInconclusive?: boolean;
  creditsLoading?: boolean;
  creditsInconclusive?: boolean;
}

export type ProviderAvailability = Record<
  AgentProviderType,
  ProviderModelAvailability
>;

export function useProviderAvailability(
  creditsScope?: AiCreditsScopeRequest,
): ProviderAvailability {
  return useProviderAvailabilityForCredits(
    useAiCreditsAvailability(creditsScope),
  );
}

export function useProviderAvailabilityForCredits(
  credits: AiCreditsAvailability,
): ProviderAvailability {
  const antigravity = useModelCatalogStore(
    (state) => (state.snapshot?.antigravity?.length ?? 0) > 0,
  );
  const opencode = useOpenCodeChatAvailable(true);
  const copilot = useCopilotChatAvailable(true);
  const claudeAuth = useClaudeAuthStatus();
  const codexAuth = useCodexAuthStatus();
  const accountProxy = useAccountProxyStatus();
  const claudeProxyReady = isAccountProxyReadyForHarness(
    accountProxy,
    'claude',
  );
  const codexProxyReady = isAccountProxyReadyForHarness(accountProxy, 'codex');

  return useMemo<ProviderAvailability>(() => {
    const creditsEligible = credits.eligible;

    const gated = (
      authenticated: boolean,
      authLoading: boolean,
      probeFailed: boolean,
    ): ProviderModelAvailability => {
      const nativeAuthInconclusive = authLoading || probeFailed;
      const loading = nativeAuthInconclusive || credits.loading;
      return {
        nativeAuth: authenticated,
        creditsEligible,
        loading,
        nativeAuthInconclusive,
        creditsLoading: credits.loading,
        creditsInconclusive: credits.inconclusive || credits.stale === true,
        selectable: authenticated || creditsEligible || loading,
      };
    };

    return {
      antigravity: {
        nativeAuth: antigravity,
        creditsEligible: false,
        loading: false,
        selectable: antigravity,
      },
      opencode: {
        nativeAuth: opencode,
        creditsEligible: false,
        loading: false,
        selectable: opencode,
      },
      copilot: {
        nativeAuth: copilot,
        creditsEligible: false,
        loading: false,
        selectable: copilot,
      },
      cursor: {
        nativeAuth: true,
        creditsEligible: false,
        loading: false,
        selectable: true,
      },
      claude: gated(
        claudeAuth?.authenticated === true ||
          claudeAuth?.userSuppliedCredential === true ||
          claudeProxyReady,
        claudeAuth === null,
        claudeAuth?.probeFailed === true,
      ),
      codex: gated(
        codexAuth?.authenticated === true ||
          codexAuth?.userSuppliedCredential === true ||
          codexProxyReady,
        codexAuth === null,
        codexAuth?.probeFailed === true,
      ),
      ollama: {
        nativeAuth: true,
        creditsEligible: false,
        loading: false,
        creditsLoading: false,
        selectable: true,
      },
    };
  }, [
    antigravity,
    opencode,
    copilot,
    claudeAuth,
    codexAuth,
    claudeProxyReady,
    codexProxyReady,
    credits.eligible,
    credits.loading,
    credits.inconclusive,
    credits.stale,
  ]);
}
