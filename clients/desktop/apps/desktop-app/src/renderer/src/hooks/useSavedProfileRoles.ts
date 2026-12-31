import { useEffect, useState } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';

export function savedProfileRoles(
  prefs: Pick<PreferencesData, 'profileRoles' | 'profileRole'>,
): readonly ProfileRoleId[] | null {
  if (prefs.profileRoles?.length) return prefs.profileRoles;
  return prefs.profileRole ? [prefs.profileRole] : null;
}

function sameRoles(
  a: readonly ProfileRoleId[] | null | undefined,
  b: readonly ProfileRoleId[] | null,
): boolean {
  if (a === b) return true;
  if (a === undefined || a === null || b === null || a.length !== b.length) {
    return false;
  }
  return a.every((role, index) => role === b[index]);
}

export function useSavedProfileRoles():
  | readonly ProfileRoleId[]
  | null
  | undefined {
  const [roles, setRoles] = useState<
    readonly ProfileRoleId[] | null | undefined
  >(undefined);

  useEffect(() => {
    let cancelled = false;
    let readVersion = 0;
    const read = (): void => {
      const version = ++readVersion;
      void window.api
        .loadPreferences()
        .then((prefs) => {
          if (cancelled || version !== readVersion || prefs.__error) return;
          const next = savedProfileRoles(prefs);
          setRoles((previous) => (sameRoles(previous, next) ? previous : next));
        })
        .catch(() => {});
    };
    const unsubscribe = window.api.onPreferencesSynced?.(() => read());
    read();
    return (): void => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  return roles;
}
