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
  shouldDisclose?: (options: { disclosedAt: string | undefined }) => boolean;
  disclose: (appName: string) => boolean;
  appName: string;
  now?: () => Date;
}

export async function discloseCloseToTrayOnce(
  deps: CloseToTrayDisclosureDeps,
): Promise<boolean> {
  const shouldDisclose = deps.shouldDisclose ?? shouldDiscloseCloseToTray;
  try {
    const prefs = await deps.readPreferences();
    if (
      !shouldDisclose({
        disclosedAt: prefs.closeToTrayDisclosedAt,
      })
    ) {
      return false;
    }
    if (!deps.disclose(deps.appName)) return false;
    await deps.writePreferences({
      closeToTrayDisclosedAt: (deps.now?.() ?? new Date()).toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time notice: a user who closes the window and sees nothing reasonably
 * concludes the app quit. Only stamps `closeToTrayDisclosedAt` once, and only
 * when a tray actually exists -- promising a tray icon that failed to be
 * created would strand the user with no window and no way back.
 */
export function maybeDiscloseCloseToTray(): void {
  void discloseCloseToTrayOnce({
    readPreferences: readPreferencesFile,
    writePreferences: writePreferencesFile,
    shouldDisclose: shouldDiscloseCloseToTray,
    disclose: discloseCloseToTray,
    appName: BRAND.displayName,
  });
}
