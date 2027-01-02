import { useEffect, useState } from 'react';
import { readDisplayPreferences } from '@/lib/mountReads';
import type { PreferencesData } from '@canopy/desktop-shared/types';

export type NativeProviderAccounts = NonNullable<
  PreferencesData['nativeProviderAccounts']
>;

let lastReadAccounts: NativeProviderAccounts = {};

export function useNativeProviderAccounts(): NativeProviderAccounts {
  const [accounts, setAccounts] =
    useState<NativeProviderAccounts>(lastReadAccounts);

  useEffect(() => {
    let revision = 0;
    const read = async (): Promise<void> => {
      const current = ++revision;
      try {
        const preferences =
          typeof window.api?.loadPreferences === 'function'
            ? await readDisplayPreferences(current === 1 ? 'mount' : 'refresh')
            : undefined;
        if (current !== revision) return;
        const next = preferences?.nativeProviderAccounts ?? {};
        if (JSON.stringify(next) !== JSON.stringify(lastReadAccounts)) {
          lastReadAccounts = next;
        }
        setAccounts(lastReadAccounts);
      } catch {}
    };
    void read();
    const unsubscribe = window.api?.onPreferencesChanged?.(() => {
      void read();
    });
    return (): void => {
      revision++;
      unsubscribe?.();
    };
  }, []);

  return accounts;
}
