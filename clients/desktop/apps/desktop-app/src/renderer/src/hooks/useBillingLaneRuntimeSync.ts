import { useEffect, useRef, useState } from 'react';
import {
  clearCodexAccountModels,
  setCodexAccountModels,
  type AgentProviderAuthStatus,
  type AiCreditsScopeRequest,
} from '@canopy/desktop-shared/types';
import type { BillingLaneAvailability } from '@canopy/desktop-shared/lib/default-model-lane';
import type { CodexSpeedCatalog } from '@canopy/execution-engine/types/codex-speed-capabilities';
import {
  setRendererBillingLaneAvailability,
  getRendererCodexAccountModelsKey,
  setRendererCodexAccountModels,
  setRendererGuestPrincipal,
} from '@/stores/billingLaneRuntime';
import { useChatStore } from '@/stores/chatStore';
import {
  retainCodexSpeedSubscription,
  useCodexSpeedStore,
} from '@/stores/codexSpeedStore';
import { useClaudeAuthStatus } from './useClaudeAuthStatus';
import { useCodexAuthStatus } from './useCodexAuthStatus';
import { useAiCreditsAvailability } from './useAiCreditsAvailability';
import { useGuestCredentialState } from './useIsGuestCredential';
import { useWorkModelLibraryAccess } from './useModelLibraryAccess';
import { resolveModelLibraryLock } from '@/lib/modelLibraryAccess';
import { isAccountProxyReadyForHarness } from '@canopy/desktop-shared/lib/account-proxy';
import { useAccountProxyStatus } from '@/stores/accountProxyStore';

function nativeAuthTriState(
  status: AgentProviderAuthStatus | null,
): boolean | undefined {
  if (status === null) return undefined;
  if (status.authenticated === true) return true;
  if (status.userSuppliedCredential === true) return true;
  return status.probeFailed === true ? undefined : false;
}

function creditsTriState(
  eligible: boolean,
  loading: boolean,
  inconclusive: boolean,
): boolean | undefined {
  if (eligible) return true;
  return loading || inconclusive ? undefined : false;
}

export function codexAccountModelIdsFromCatalog(
  catalog: CodexSpeedCatalog | null,
): ReadonlySet<string> | null {
  if (catalog?.status !== 'ready' || catalog.truncated) return null;
  const ids = new Set<string>();
  for (const entry of catalog.models) {
    if (entry.hidden === true) continue;
    if (entry.id) ids.add(entry.id);
    if (entry.model) ids.add(entry.model);
  }
  return ids.size > 0 ? ids : null;
}

export function useBillingLaneRuntimeSync(
  creditsScope?: AiCreditsScopeRequest,
): void {
  const claudeAuth = useClaudeAuthStatus();
  const codexAuth = useCodexAuthStatus();
  const credits = useAiCreditsAvailability(creditsScope);
  const isGuest = useGuestCredentialState();
  const libraryAccess = useWorkModelLibraryAccess(creditsScope);
  const allowlistOnly =
    isGuest === undefined
      ? undefined
      : isGuest ||
        (!credits.inconclusive &&
          resolveModelLibraryLock(false, libraryAccess) !== undefined);
  const accountProxy = useAccountProxyStatus();
  const claudeProxyReady = isAccountProxyReadyForHarness(
    accountProxy,
    'claude',
  );
  const codexProxyReady = isAccountProxyReadyForHarness(accountProxy, 'codex');
  const lastSignatureRef = useRef<string | undefined>(undefined);
  const codexNativeAuth = codexProxyReady || nativeAuthTriState(codexAuth);
  const codexSignedIn = codexNativeAuth === true;
  const codexCatalog = useCodexSpeedStore((state) => state.catalog);
  const [codexSignInReadSettled, setCodexSignInReadSettled] = useState(false);
  useEffect(() => {
    if (!codexSignedIn) return undefined;
    const release = retainCodexSpeedSubscription();
    let current = true;
    void useCodexSpeedStore
      .getState()
      .read()
      .finally(() => {
        if (current) setCodexSignInReadSettled(true);
      });
    return (): void => {
      current = false;
      setCodexSignInReadSettled(false);
      release();
    };
  }, [codexSignedIn]);
  const lastSeenCatalogGenerationRef = useRef<number | null>(null);
  useEffect(() => {
    if (!codexSignedIn) {
      lastSeenCatalogGenerationRef.current = null;
      return;
    }
    if (!codexCatalog) return;
    const seen = lastSeenCatalogGenerationRef.current;
    lastSeenCatalogGenerationRef.current = codexCatalog.generation;
    if (
      seen !== null &&
      codexCatalog.generation > seen &&
      codexCatalog.status === 'unknown'
    ) {
      void useCodexSpeedStore.getState().read();
    }
  }, [codexSignedIn, codexCatalog]);
  const lastRegisteredCatalogRef = useRef<CodexSpeedCatalog | null>(null);

  useEffect(() => {
    const accountCatalog =
      codexSignedIn && codexSignInReadSettled ? codexCatalog : null;
    if (lastRegisteredCatalogRef.current !== accountCatalog) {
      lastRegisteredCatalogRef.current = accountCatalog;
      if (accountCatalog?.status === 'ready' && !accountCatalog.truncated) {
        setCodexAccountModels(accountCatalog.models);
      } else {
        clearCodexAccountModels();
      }
    }
    setRendererCodexAccountModels(
      codexAccountModelIdsFromCatalog(accountCatalog),
    );

    const claudeInconclusive =
      !claudeProxyReady &&
      claudeAuth !== null &&
      claudeAuth.probeFailed === true &&
      claudeAuth.authenticated !== true &&
      claudeAuth.userSuppliedCredential !== true;
    const next: BillingLaneAvailability = {
      claudeNativeAuth: claudeProxyReady || nativeAuthTriState(claudeAuth),
      ...(claudeInconclusive ? { claudeNativeAuthInconclusive: true } : {}),
      codexNativeAuth,
      creditsEligible: creditsTriState(
        credits.eligible,
        credits.loading,
        credits.inconclusive,
      ),
    };
    setRendererBillingLaneAvailability(next);
    setRendererGuestPrincipal(allowlistOnly);

    const signature = `${String(next.claudeNativeAuth)}|${String(
      claudeInconclusive,
    )}|${String(next.codexNativeAuth)}|${String(next.creditsEligible)}|${String(
      allowlistOnly,
    )}|${getRendererCodexAccountModelsKey()}`;
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;
    void useChatStore.getState().syncActiveEmptyTabToDefaults();
  }, [
    claudeAuth,
    codexNativeAuth,
    codexSignedIn,
    codexSignInReadSettled,
    codexCatalog,
    claudeProxyReady,
    credits.eligible,
    credits.loading,
    credits.inconclusive,
    allowlistOnly,
  ]);
}
