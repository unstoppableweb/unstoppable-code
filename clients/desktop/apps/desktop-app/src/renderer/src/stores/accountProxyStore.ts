import { useEffect } from 'react';
import { create } from 'zustand';
import {
  accountProxyHarnessForChat,
  resolveChatAccountSource,
  resolveProviderAccountSource,
  type AccountProxyHarness,
  type ChatAccountRoute,
  type ProviderAccountSource,
} from '@canopy/desktop-shared/lib/account-proxy';
import type { AccountProxyStatus } from '@canopy/desktop-shared/types/account-proxy';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';

export const ACCOUNT_PROXY_REFRESH_INTERVAL_MS = 60_000;

interface AccountProxyState {
  status: AccountProxyStatus | null;
  refreshing: boolean;
  setStatus: (status: AccountProxyStatus) => void;
}

export const useAccountProxyStore = create<AccountProxyState>((set) => ({
  status: null,
  refreshing: false,
  setStatus: (status): void => set({ status }),
}));

let unsubscribe: (() => void) | null = null;
let refreshInFlight: Promise<void> | null = null;
let refreshingUsage = false;
let usageRefreshQueued = false;

function ensureSubscription(): void {
  if (unsubscribe !== null) return;
  const api = typeof window !== 'undefined' ? window.api : undefined;
  const accountProxy = api?.accountProxy;
  if (!accountProxy) {
    unsubscribe = (): void => undefined;
    return;
  }
  unsubscribe = accountProxy.onChanged((status) => {
    useAccountProxyStore.getState().setStatus(status);
  });
  void Promise.resolve()
    .then(() => accountProxy.status())
    .then((status) => {
      if (useAccountProxyStore.getState().status === null) {
        useAccountProxyStore.getState().setStatus(status);
      }
      if (status.connection && status.refreshedAt === null) {
        void refreshAccountProxyStatus({ refreshUsage: false });
      }
    })
    .catch(() => undefined);
}

export async function refreshAccountProxyStatus(
  options: { readonly refreshUsage?: boolean } = {},
): Promise<void> {
  const accountProxy = window.api?.accountProxy;
  if (!accountProxy) return;
  const refreshUsage = options.refreshUsage !== false;
  if (refreshInFlight) {
    if (refreshUsage && !refreshingUsage) usageRefreshQueued = true;
    return refreshInFlight;
  }
  useAccountProxyStore.setState({ refreshing: true });
  refreshingUsage = refreshUsage;
  usageRefreshQueued = false;
  refreshInFlight = Promise.resolve().then(async (): Promise<void> => {
    try {
      do {
        try {
          useAccountProxyStore.getState().setStatus(
            await accountProxy.status({
              refresh: true,
              refreshUsage: refreshingUsage,
            }),
          );
        } catch {}
        refreshingUsage = usageRefreshQueued;
        usageRefreshQueued = false;
      } while (refreshingUsage);
    } finally {
      refreshInFlight = null;
      refreshingUsage = false;
      useAccountProxyStore.setState({ refreshing: false });
    }
  });
  return refreshInFlight;
}

export function useAccountProxyStatus(): AccountProxyStatus | null {
  const status = useAccountProxyStore((state) => state.status);
  useEffect(() => {
    ensureSubscription();
  }, []);
  return status;
}

export function useProviderAccountSource(
  harness: AccountProxyHarness | undefined,
): ProviderAccountSource {
  const { routingMode } = useAiCreditsUsage();
  const source = useAccountProxyStore((state) =>
    harness === undefined
      ? 'native'
      : resolveProviderAccountSource({
          status: state.status,
          harness,
          aiCreditsRoutingMode: routingMode,
        }),
  );
  useEffect(() => {
    ensureSubscription();
  }, []);
  return source;
}

export function useAccountProxyRoutes(
  chat: Pick<ChatAccountRoute, 'providerType' | 'model'>,
): boolean | null {
  const harness = accountProxyHarnessForChat(chat);
  const routes = useAccountProxyStore((state) => {
    if (harness === null) return false;
    if (state.status === null)
      return typeof window !== 'undefined' && window.api?.accountProxy
        ? null
        : false;
    return (
      resolveProviderAccountSource({
        status: state.status,
        harness,
        aiCreditsRoutingMode: 'off',
      }) === 'account-proxy'
    );
  });
  useEffect(() => {
    ensureSubscription();
  }, []);
  return routes;
}

export function useChatAccountSource(
  chat: ChatAccountRoute,
): ProviderAccountSource {
  const { routingMode } = useAiCreditsUsage();
  const {
    providerType,
    model,
    sessionAccountProxyRouted,
    chatChoseAiCredits,
    subscriptionBillingOverride,
  } = chat;
  const source = useAccountProxyStore((state) =>
    resolveChatAccountSource({
      status: state.status,
      providerType,
      model,
      sessionAccountProxyRouted,
      chatChoseAiCredits,
      subscriptionBillingOverride,
      aiCreditsRoutingMode: routingMode,
    }),
  );
  useEffect(() => {
    ensureSubscription();
  }, []);
  return source;
}

export function useAccountProxyLiveRefresh(enabled: boolean): void {
  useEffect(() => {
    ensureSubscription();
    if (!enabled) return undefined;
    void refreshAccountProxyStatus();
    const timer = window.setInterval(() => {
      void refreshAccountProxyStatus({ refreshUsage: false });
    }, ACCOUNT_PROXY_REFRESH_INTERVAL_MS);
    return (): void => window.clearInterval(timer);
  }, [enabled]);
}
