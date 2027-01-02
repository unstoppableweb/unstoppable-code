import { useEffect, useMemo, type JSX, type ReactNode } from 'react';
import { create } from 'zustand';
import {
  MESSAGING_CHANNEL_FLAG_KEYS,
  MESSAGING_CHANNEL_IDS,
  messagingChannelListening,
  messagingChannelListeningPatch,
  type MessagingChannelId,
  type MessagingChannelListeningPreferences,
} from '@canopy/protocol/messaging-channels';
import {
  MessagingAppsSlotsProvider,
  type MessagingAppsSlots,
  type MessagingThisComputerSetupResult,
  type MessagingThisComputerState,
} from '@canopy/ui-app/settings/messaging';
import {
  SlackLinkHostProvider,
  type SlackConnectThisComputerResult,
  type SlackLinkHostPorts,
} from '@canopy/ui-app/settings/slack';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import { isChannelUnavailableRejection } from '@canopy/protocol/remote-control';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

interface ListeningState {
  readonly preferences: MessagingChannelListeningPreferences | null;
  readonly setPreferences: (
    preferences: MessagingChannelListeningPreferences,
  ) => void;
}

const useListeningPreferences = create<ListeningState>((set) => ({
  preferences: null,
  setPreferences: (preferences): void => set({ preferences }),
}));

function publish(preferences: MessagingChannelListeningPreferences): void {
  useListeningPreferences.getState().setPreferences({
    messagingChannelRequestsEnabled:
      preferences.messagingChannelRequestsEnabled,
    slackOrchestratorRequestsEnabled:
      preferences.slackOrchestratorRequestsEnabled,
  });
}

function saveListening(
  channel: MessagingChannelId,
  next: boolean,
): Promise<void> {
  const run = listeningSaves.then(() => saveListeningNow(channel, next));
  listeningSaves = run.catch((cause: unknown): void => {
    toAppError(resolveClientAppError(cause));
  });
  return run;
}

let listeningSaves: Promise<void> = Promise.resolve();

async function saveListeningNow(
  channel: MessagingChannelId,
  next: boolean,
): Promise<void> {
  publish(await setListening(channel, next));
  if (next && !useRemoteControlStore.getState().state.allowIncoming) {
    await useRemoteControlStore.getState().setAllowIncoming(true);
  }
}

async function setListening(
  channel: MessagingChannelId,
  listening: boolean,
): Promise<MessagingChannelListeningPreferences> {
  try {
    return await window.api.setMessagingChannelListening({
      channel,
      listening,
    });
  } catch (cause) {
    if (
      !isChannelUnavailableRejection(
        cause,
        IPC_CHANNELS.preferencesSetMessagingChannelListening,
      )
    )
      throw cause;
  }
  const current = await window.api.loadPreferences({ view: 'persisted' });
  return window.api.savePreferences(
    messagingChannelListeningPatch(current, channel, listening),
    { view: 'persisted' },
  );
}

function loadListening(isLive: () => boolean): void {
  void window.api
    .loadPreferences({ view: 'persisted' })
    .then((preferences) => {
      if (isLive()) publish(preferences);
    })
    .catch((cause: unknown) => {
      toAppError(resolveClientAppError(cause));
    });
}

function ListeningSync(): null {
  useEffect(() => {
    let live = true;
    const load = (): void => loadListening(() => live);
    const unsubscribe = window.api.onPreferencesChanged(load);
    return (): void => {
      live = false;
      unsubscribe();
    };
  }, []);
  return null;
}

function connectThisComputer(): Promise<SlackConnectThisComputerResult> {
  const api = getRemoteControlApi();
  if (api === null) return Promise.resolve({ ok: false, reason: 'failed' });
  return api.connectSlackThisComputer();
}

function prepareThisComputer(
  channel: MessagingChannelId,
): Promise<MessagingThisComputerSetupResult> {
  const api = getRemoteControlApi();
  if (api === null) return Promise.resolve({ ok: false, reason: 'failed' });
  return api.prepareThisComputerForMessaging(channel);
}

const DESKTOP_SLACK_LINK_PORTS: SlackLinkHostPorts = {
  kind: 'thisComputer',
  connectThisComputer,
};

function useDesktopThisComputer(): MessagingThisComputerState {
  const cloudAccount = useCloudAccountAvailable();
  const offered = useFeatureFlagsStore((store) =>
    MESSAGING_CHANNEL_IDS.filter((channel) => {
      const flag = MESSAGING_CHANNEL_FLAG_KEYS[channel];
      return flag === undefined ? cloudAccount : store.isEnabled(flag);
    }).join(','),
  );
  const deviceId = useRemoteControlStore(
    (store) => store.state.thisDevice?.deviceId ?? null,
  );
  const preferences = useListeningPreferences((state) => state.preferences);
  useEffect(() => {
    let live = true;
    loadListening(() => live);
    return (): void => {
      live = false;
    };
  }, []);
  return useMemo(
    () => ({
      deviceId,
      listening: (channel: MessagingChannelId): boolean | null =>
        !offered.split(',').includes(channel) || preferences === null
          ? null
          : messagingChannelListening(preferences, channel),
      setListening: saveListening,
      prepare: prepareThisComputer,
    }),
    [deviceId, offered, preferences],
  );
}

const DESKTOP_MESSAGING_APPS_SLOTS: MessagingAppsSlots = {
  useThisComputer: useDesktopThisComputer,
};

export function DesktopMessagingAppsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SlackLinkHostProvider ports={DESKTOP_SLACK_LINK_PORTS}>
      <MessagingAppsSlotsProvider slots={DESKTOP_MESSAGING_APPS_SLOTS}>
        <ListeningSync />
        {children}
      </MessagingAppsSlotsProvider>
    </SlackLinkHostProvider>
  );
}
