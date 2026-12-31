import { useEffect, useRef, type JSX } from 'react';
import type { ProviderUsageSummary } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { invalidateClaudeAuthStatusCache } from '@/hooks/useClaudeAuthStatus';
import { invalidateCodexAuthStatusCache } from '@/hooks/useCodexAuthStatus';
import { useObservabilityStore } from '@/stores/observabilityStore';
import {
  noteProviderSignInStart,
  registerProviderSignInHost,
  settleProviderSignIn,
  useProviderSignInStore,
  type ProviderSignInSource,
} from '@/stores/providerSignInStore';

const SIGN_IN_SOURCES: readonly ProviderSignInSource[] = ['claude', 'codex'];

type AccountObservation =
  | { readonly kind: 'signed-in'; readonly email: string | null }
  | { readonly kind: 'signed-out' };

function observeProviderAccount(
  summary: ProviderUsageSummary | undefined,
): AccountObservation | null {
  if (summary === undefined) return null;
  if (summary.authState === 'unauthenticated') return { kind: 'signed-out' };
  if (summary.authState !== 'authenticated') return null;
  const email = summary.accountEmail?.trim().toLowerCase() ?? '';
  return { kind: 'signed-in', email: email === '' ? null : email };
}

function providerAccountChanged(
  prev: AccountObservation,
  next: AccountObservation,
): boolean {
  if (prev.kind !== next.kind) return true;
  if (prev.kind === 'signed-in' && next.kind === 'signed-in') {
    return (
      prev.email !== null && next.email !== null && prev.email !== next.email
    );
  }
  return false;
}

function rememberAccount(
  prev: AccountObservation | undefined,
  next: AccountObservation,
): AccountObservation {
  if (
    prev?.kind === 'signed-in' &&
    next.kind === 'signed-in' &&
    next.email === null
  ) {
    return prev;
  }
  return next;
}

function invalidateProviderAuth(provider: ProviderSignInSource): void {
  if (provider === 'claude') invalidateClaudeAuthStatusCache();
  else invalidateCodexAuthStatusCache();
}

export function DesktopProviderSignInHost(): JSX.Element | null {
  const active = useProviderSignInStore((s) => s.active);
  const providers = useObservabilityStore((s) => s.usage.providers);
  const refreshProviderUsageDetails = useObservabilityStore(
    (s) => s.refreshProviderUsageDetails,
  );
  const accountsRef = useRef<Map<ProviderSignInSource, AccountObservation>>(
    new Map(),
  );

  useEffect(() => registerProviderSignInHost(), []);

  useEffect(() => {
    void useObservabilityStore
      .getState()
      .initialize()
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }, []);

  useEffect(() => {
    for (const provider of SIGN_IN_SOURCES) {
      const next = observeProviderAccount(
        providers.find((summary) => summary.provider === provider),
      );
      if (next === null) continue;
      const prev = accountsRef.current.get(provider);
      accountsRef.current.set(provider, rememberAccount(prev, next));
      if (
        prev !== undefined &&
        providerAccountChanged(prev, next) &&
        useProviderSignInStore.getState().active?.provider !== provider
      ) {
        invalidateProviderAuth(provider);
      }
    }
  }, [providers]);

  if (active === null) return null;
  const { id, provider } = active;
  return (
    <AuthLoginModal
      key={id}
      provider={provider}
      windowHosted
      onClose={(): void => {
        if (useProviderSignInStore.getState().active?.id !== id) return;
        invalidateProviderAuth(provider);
        settleProviderSignIn(id);
        void refreshProviderUsageDetails(provider).catch((error: unknown) => {
          reportClientAppError(error);
        });
      }}
      onStartResult={(started): void => noteProviderSignInStart(id, started)}
    />
  );
}
