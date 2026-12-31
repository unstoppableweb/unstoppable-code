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
