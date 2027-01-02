import { BRAND } from '@canopy/brand/current';
import {
  readPreferencesFile,
  writePreferencesFile,
} from '../lib/preferences-store';
import {
  discloseCloseToTray,
  shouldDiscloseCloseToTray,
} from './background-presence';

export interface CloseToTrayDisclosureDeps {
  readPreferences: () => Promise<{ closeToTrayDisclosedAt?: string }>;
  writePreferences: (patch: {
    closeToTrayDisclosedAt: string;
  }) => Promise<unknown>;
  disclose: (appName: string) => boolean;
  appName: string;
}

export async function discloseCloseToTrayOnce(
  deps: CloseToTrayDisclosureDeps,
): Promise<boolean> {
  try {
    const prefs = await deps.readPreferences();
    if (
      !shouldDiscloseCloseToTray({
        disclosedAt: prefs.closeToTrayDisclosedAt,
      })
    ) {
      return false;
    }
    if (!deps.disclose(deps.appName)) return false;
    await deps.writePreferences({
      closeToTrayDisclosedAt: new Date().toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}

export function maybeDiscloseCloseToTray(): void {
  void discloseCloseToTrayOnce({
    readPreferences: readPreferencesFile,
    writePreferences: writePreferencesFile,
    disclose: discloseCloseToTray,
    appName: BRAND.displayName,
  });
}
