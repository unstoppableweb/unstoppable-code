import type { PreferencesData } from '@canopy/desktop-shared/types';
import { installedItemKey } from '@canopy/protocol/installed-items';

/** Runtime-disabled intent, including removals whose local cleanup is pending. */
export function disabledInstalledItemIntentKeys(
  preferences: Pick<
    PreferencesData,
    'disabledInstalledItems' | 'pendingInstalledItemUninstalls'
  >,
): Set<string> {
  const keys = new Set(preferences.disabledInstalledItems ?? []);
  for (const { refs } of preferences.pendingInstalledItemUninstalls ?? []) {
    for (const ref of refs) {
      if (ref.kind !== 'mcp-config' && ref.kind !== 'account-mcp')
        keys.add(installedItemKey(ref));
    }
  }
  return keys;
}
