import { useEffect } from 'react';
import { useShallow } from 'zustand/shallow';
import { useObservabilityStore } from '@/stores/observabilityStore';
import type { PlanAccountProvider } from './PlanAccountUsage';

export function useNativeAccountIdentity(
  providerType: PlanAccountProvider,
): string | undefined {
  const provider = useObservabilityStore(
    useShallow((state) =>
      state.usage.providers.find((entry) => entry.provider === providerType),
    ),
  );
  const initialize = useObservabilityStore((state) => state.initialize);
  useEffect(() => {
    void initialize();
  }, [initialize]);
  if (
    provider?.authState !== 'authenticated' ||
    provider.errorInfo?.kind === 'auth'
  )
    return undefined;
  return provider.accountLabel ?? provider.accountEmail;
}
