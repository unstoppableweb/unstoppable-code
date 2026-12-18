/**
 * Set this computer up for Bot triggers from the Triggers tab (CAN-10271):
 * main's one this-computer setup (`messaging:prepare-this-computer`) for the
 * `bot-triggers` target, which pairs this computer for agents and turns on
 * Allow incoming, listening for no channel. It resolves only after this
 * window has read main's remote access state again, so the tab's next step
 * (Linear's read, the webhook's Create) sees this computer's relay identity.
 * It is the same run Settings → Message webhooks → Add runs for "This
 * computer", without listening for the webhook channel.
 */
import { useMemo } from 'react';
import { BRAND } from '@canopy/brand/current';
import { BOT_TRIGGERS_DESKTOP_SETUP_TARGET } from '@canopy/protocol/messaging-channels/desktop-setup';
import type {
  BotThisComputerSetupHost,
  ThisComputerSetupRunResult,
} from '@canopy/ui-app/bots';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

async function runBotTriggersSetup(): Promise<ThisComputerSetupRunResult> {
  const api = getRemoteControlApi();
  if (api === null) return { ok: false, reason: 'failed' };
  const result = await api.prepareThisComputerForMessaging(
    BOT_TRIGGERS_DESKTOP_SETUP_TARGET,
  );
  if (!result.ok) return result;
  await useRemoteControlStore.getState().hydrate();
  return { ok: true };
}

/**
 * The desktop's host, or none where this window has no remote access API.
 * Whether the confirm mentions updates follows this computer's own "Let
 * computers that control this one update it" setting, which Allow incoming
 * turns on with it.
 */
export function useDesktopBotComputerSetup():
  | BotThisComputerSetupHost
  | undefined {
  const allowsUpdates = useRemoteControlStore(
    (store) => store.state.allowRemoteUpdates,
  );
  return useMemo(
    () =>
      getRemoteControlApi() === null
        ? undefined
        : {
            appName: BRAND.displayName,
            allowsUpdates,
            run: runBotTriggersSetup,
          },
    [allowsUpdates],
  );
}
