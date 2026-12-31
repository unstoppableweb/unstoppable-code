import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { AgentProviderAuthStatus } from '@canopy/desktop-shared/types';
import type { ProviderConnection } from '@canopy/app-state/provider-choice';
import {
  providerPlanDetail,
  signedInProviderLine,
} from '@canopy/ui-app/harness-setup';
import {
  invalidateClaudeAuthStatusCache,
  useClaudeAuthStatus,
} from '@/hooks/useClaudeAuthStatus';
import {
  invalidateCodexAuthStatusCache,
  useCodexAuthStatus,
} from '@/hooks/useCodexAuthStatus';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { useObservabilityStore } from '@/stores/observabilityStore';

export type DesktopSignInProvider = 'claude' | 'codex';

export interface DesktopProviderSignIn {
  readonly status: AgentProviderAuthStatus | null;
  readonly connection: ProviderConnection;
  readonly detail: ReactNode;
  readonly refreshKey: number;
  readonly openSignIn: () => void;
  readonly signInModal: ReactNode;
}

export function useDesktopProviderSignIn(
  provider: DesktopSignInProvider,
): DesktopProviderSignIn {
  const [claudeRefreshKey, setClaudeRefreshKey] = useState(0);
  const [codexRefreshKey, setCodexRefreshKey] = useState(0);
  const [signInOpen, setSignInOpen] = useState(false);
  const refreshProviderUsageDetails = useObservabilityStore(
    (s) => s.refreshProviderUsageDetails,
  );

  const claudeStatus = useClaudeAuthStatus(claudeRefreshKey, {
    forceRefreshOnMount: provider === 'claude',
    keepLastKnownOnMount: true,
  });
  const codexStatus = useCodexAuthStatus(codexRefreshKey);
  const status = provider === 'claude' ? claudeStatus : codexStatus;
  const refreshKey = provider === 'claude' ? claudeRefreshKey : codexRefreshKey;
  const connection = useMemo(() => providerConnection(status), [status]);

  const openSignIn = useCallback((): void => setSignInOpen(true), []);
  const closeSignIn = useCallback((): void => {
    setSignInOpen(false);
    if (provider === 'claude') {
      invalidateClaudeAuthStatusCache();
      setClaudeRefreshKey((k) => k + 1);
    } else {
      invalidateCodexAuthStatusCache();
      setCodexRefreshKey((k) => k + 1);
    }
    void refreshProviderUsageDetails(provider).catch((error: unknown): void => {
      reportClientAppError(error);
    });
  }, [provider, refreshProviderUsageDetails]);

  return {
    status,
    connection,
    detail: providerPlanDetail(provider, status),
    refreshKey,
    openSignIn,
    signInModal: signInOpen ? (
      <AuthLoginModal provider={provider} onClose={closeSignIn} />
    ) : null,
  };
}

function providerConnection(
  status: AgentProviderAuthStatus | null,
): ProviderConnection {
  if (status === null) return { kind: 'checking' };
  return status.authenticated ? { kind: 'ready' } : { kind: 'not-connected' };
}

export { signedInProviderLine };
