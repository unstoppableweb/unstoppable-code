import { powerMonitor, type BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ActivationCampaignNavigateEvent } from '@canopy/desktop-shared/types';
import { isPromotionalCategoryEnabled } from '@canopy/desktop-shared/lib/promotional-notifications';
import { activationJourneyAvailable } from '../../local-only/hosted-features';
import { readPreferencesFile } from '../../lib/preferences-store';
import { recordActivationCampaignTelemetry } from '../../lib/desktop-telemetry';
import { showOsNotification } from '../../ipc/os-notifications';
import { onRemoteControlStateChanged } from '../../remote-control/electron-remote-control';
import {
  hasMeaningfullyActivated,
  isCampaignEligible,
  latchMobilePaired,
} from './activation-signals';
import {
  setCampaignClickObserver,
  setCampaignClickSender,
} from './click-router';
import {
  drainActivationJourneyWrites,
  latchCampaignClicked,
  recordFirstOpen,
} from './journey-state';
import { resolveCampaignVariantKey } from './variant-resolver';
import type { ActivationNotificationPreferences } from './scheduler';
import {
  followServedCampaigns,
  stopFollowingServedCampaigns,
} from './served-config-sync';
import {
  drainActivationEvaluations,
  requestActivationRecompute,
  startActivationJourney,
  stopActivationJourney,
  type ActivationJourneyDeps,
} from './scheduler';
import { sendToWebContents } from '../../lib/web-contents-send';

interface ActivationJourneyWiringOptions {
  getMainWindow: () => BrowserWindow | null;
  createMainWindow: () => void;
  focusMainWindow: () => void;
}

function buildDeps(
  options: ActivationJourneyWiringOptions,
): ActivationJourneyDeps {
  return {
    now: () => Date.now(),
    showNotification: (request, onFailed): void => {
      if (
        __CANOPY_E2E__ &&
        process.env.CANOPY_E2E_ASSUME_OS_NOTIFICATION_SUCCESS === '1'
      ) {
        return;
      }
      showOsNotification(request, options.getMainWindow, onFailed);
    },
    recordOutcome: (outcome): void => {
      recordActivationCampaignTelemetry(
        outcome.outcome === 'delivered'
          ? {
              campaignId: outcome.campaignId,
              outcome: 'delivered',
              destination: outcome.destination,
            }
          : {
              campaignId: outcome.campaignId,
              outcome: 'suppressed',
              reason: outcome.reason,
            },
      );
    },
    isCampaignFlagEnabled: activationJourneyAvailable,
    readNotificationPreferences:
      async (): Promise<ActivationNotificationPreferences> => {
        const preferences = await readPreferencesFile();
        return {
          enabled: preferences.osNotifications.enabled,
          skipWhenFocused: preferences.osNotifications.skipWhenFocused,
          activationCategoryEnabled: isPromotionalCategoryEnabled(
            preferences.promotionalNotifications,
            'arbitrary',
          ),
          quietHours: preferences.activationQuietHours,
        };
      },
    isAppFocused: (): boolean => {
      const window = options.getMainWindow();
      return window !== null && !window.isDestroyed() && window.isFocused();
    },
    hasActivated: hasMeaningfullyActivated,
    isCampaignEligible,
    resolveVariantKey: resolveCampaignVariantKey,
    onPowerResume: (handler): (() => void) => {
      powerMonitor.on('resume', handler);
      powerMonitor.on('unlock-screen', handler);
      return (): void => {
        powerMonitor.removeListener('resume', handler);
        powerMonitor.removeListener('unlock-screen', handler);
      };
    },
  };
}

let unsubscribeRemoteControlState: (() => void) | null = null;
const SERVED_CONFIG_WAIT_MS = 3_000;

export async function initializeActivationJourney(
  options: ActivationJourneyWiringOptions,
): Promise<void> {
  unsubscribeRemoteControlState?.();
  unsubscribeRemoteControlState = onRemoteControlStateChanged((state) => {
    if (
      state.controllers.some(
        (controller) => controller.kind === 'mobile' && controller.connected,
      )
    ) {
      void latchMobilePaired(new Date().toISOString());
    }
  });

  await Promise.race([
    followServedCampaigns(requestActivationRecompute),
    new Promise<void>((resolve) => setTimeout(resolve, SERVED_CONFIG_WAIT_MS)),
  ]);

  setCampaignClickObserver((campaignId) => {
    void latchCampaignClicked(campaignId, new Date().toISOString());
    recordActivationCampaignTelemetry({
      campaignId,
      outcome: 'clicked',
    });
  });

  setCampaignClickSender((payload): boolean => {
    const window = options.getMainWindow();
    if (window === null || window.isDestroyed()) {
      options.createMainWindow();
      return false;
    }
    options.focusMainWindow();
    const event: ActivationCampaignNavigateEvent = {
      campaignId: payload.campaignId,
      destination: payload.destination,
    };
    sendToWebContents(
      window.webContents,
      IPC_CHANNELS.activationCampaignNavigate,
      event,
    );
    return true;
  });

  await recordFirstOpen(new Date().toISOString());
  await startActivationJourney(buildDeps(options));
}

export async function shutdownActivationJourney(): Promise<void> {
  unsubscribeRemoteControlState?.();
  unsubscribeRemoteControlState = null;
  stopFollowingServedCampaigns();
  stopActivationJourney();
  await drainActivationEvaluations();
  await drainActivationJourneyWrites();
}
