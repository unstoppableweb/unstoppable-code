import { useEffect, useState } from 'react';
import { readDisplayPreferences } from '@/lib/mountReads';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';

/**
 * The last answer any mount read. A picker mounted later starts from it, so a
 * connected user does not see "Connect Cursor" while the new read is pending.
 */
let lastKnownAvailable: boolean | undefined;

/**
 * Tri-state availability (installed and on): `undefined` until the first
 * status read settles, so billing readiness never treats a pending read as
 * "not set up". A caller that is not enabled settles `false` straight away.
 */
export function useCursorChatAvailability(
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
      // Read the preference first: most users never enable Cursor, and the
      // runtime status probe touches the filesystem on the main thread.
      void readDisplayPreferences(current === 1 ? 'mount' : 'refresh')
        .then((preferences) =>
          preferences.cursorEnabled
            ? window.api.cursorConnection?.status()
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

export function useCursorChatAvailable(enabled: boolean): boolean {
  return useCursorChatAvailability(enabled) === true;
}
