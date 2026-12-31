import { useEffect, useState } from 'react';
import { readDisplayPreferences } from '@/lib/mountReads';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';

let lastKnownAvailable: boolean | undefined;

export function useOpenCodeChatAvailability(
  enabled: boolean,
): boolean | undefined {
  const [available, setAvailable] = useState<boolean | undefined>(
    lastKnownAvailable,
  );
  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    let revision = 0;
    const refresh = (): void => {
      const current = ++revision;
      void readDisplayPreferences(current === 1 ? 'mount' : 'refresh')
        .then((preferences) =>
          preferences.opencodeEnabled
            ? window.api.opencodeConnection?.status()
            : undefined,
        )
        .then((managed) => {
          const next = Boolean(
            managed?.supported && managed.enabled && managed.installed,
          );
          if (current !== revision) return;
          lastKnownAvailable = next;
          if (mounted) setAvailable(next);
        })
        .catch(() => {
          if (current !== revision) return;
          lastKnownAvailable = false;
          if (mounted) setAvailable(false);
        });
    };
    refresh();
    const offLocal = subscribePreferencesUpdated(refresh);
    const offHost = window.api.onPreferencesChanged(refresh);
    return (): void => {
      mounted = false;
      offLocal();
      offHost();
    };
  }, [enabled]);
  if (!enabled) return false;
  return available;
}

export function useOpenCodeChatAvailable(enabled: boolean): boolean {
  return useOpenCodeChatAvailability(enabled) === true;
}
