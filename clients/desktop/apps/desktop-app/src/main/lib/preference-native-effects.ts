import { getDefaultBrowserRegistrationService } from '../browser/default-browser-registration';
import {
  setCloseToTrayPreference,
  syncActivationTray,
} from '../lifecycle/background-presence';
import {
  tryGetGlobalFocusShortcutService,
  type GlobalFocusShortcutService,
} from '../lifecycle/global-focus-shortcut';
import { requestActivationRecompute } from '../notifications/campaigns/scheduler';
import {
  getWakeLockService,
  type WakeLockService,
} from '../power/wake-lock-service';

export type FocusShortcutPort = Pick<
  GlobalFocusShortcutService,
  'apply' | 'getActiveAccelerator'
>;

export interface PreferenceNativeEffects {
  keepAwake: Pick<WakeLockService, 'setEnabled'>;
  backgroundPresence: { applyCloseToTray(enabled: boolean): void };
  activationSchedule: { notificationInputsChanged(): void };
  focusShortcut(): FocusShortcutPort | null;
  defaultBrowser: { requestRegistration(enabled: boolean): Promise<unknown> };
}

function createElectronPreferenceNativeEffects(): PreferenceNativeEffects {
  let registrationQueue: Promise<void> = Promise.resolve();
  return {
    keepAwake: {
      setEnabled: (enabled) => getWakeLockService().setEnabled(enabled),
    },
    backgroundPresence: {
      applyCloseToTray: (enabled) => {
        setCloseToTrayPreference(enabled);
        if (!syncActivationTray()) {
          setCloseToTrayPreference(false);
        }
      },
    },
    activationSchedule: {
      notificationInputsChanged: () => requestActivationRecompute(),
    },
    focusShortcut: () => tryGetGlobalFocusShortcutService(),
    defaultBrowser: {
      requestRegistration: (enabled) => {
        const operation = registrationQueue.then(() =>
          getDefaultBrowserRegistrationService().apply({
            enabled,
            promptForWindowsSettings: enabled,
          }),
        );
        registrationQueue = operation.then(
          () => undefined,
          () => undefined,
        );
        return operation;
      },
    },
  };
}

export const electronPreferenceNativeEffects =
  createElectronPreferenceNativeEffects();
