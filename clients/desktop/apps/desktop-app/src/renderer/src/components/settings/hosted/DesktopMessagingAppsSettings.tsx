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

// ---------------------------------------------------------------------------
// Desktop pieces of Settings → Connections → Messaging apps (CAN-7606,
// CAN-9004).
//
// - Slack's host port: Connect runs desktop main's one-click flow
//   (`slack:connect-this-computer`): the setup below, for Slack, then the
//   browser signed in straight at Slack's sign-in.
// - This computer's setup for any channel
//   (`messaging:prepare-this-computer`): turns on listening for that channel
//   and Allow incoming, pairs this computer for agents with no prompt when
//   needed (or repairs it), and answers its agent remote id. Telegram's
//   Connect and the webhook's Create await it when they name this computer;
//   Connect Slack runs the same setup in main.
// - This computer for the shared section: its relay device, whether it
//   listens for each channel's messages, and a way to turn that on, which
//   the section uses for each channel row's Turn on and when this
//   computer's last link of a channel is disconnected. That Turn on is the
//   only listening control on desktop (the design review, 2026-12-03); the
//   old "Listen for Slack mentions" fallback switch is gone.
// ---------------------------------------------------------------------------

/**
 * The saved listening preferences as this page last read or saved them, so
 * the section can say when this computer's own link won't get messages.
 * `null` until read; a failed read leaves them unknown, and the section then
 * offers no Turn on.
 */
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

/**
 * Saves one channel's listening value. Desktop main merges it into the
 * per-channel map inside its preferences write queue, with Slack's old key
 * (CAN-9039), so another window's or a paired computer's save is kept.
 * Turning it on also lets other devices control this computer, which every
 * channel's request needs; turning it off leaves that setting alone. The
 * saved value is published before the Allow incoming step, so a failure
 * there never leaves a row showing the old value.
 */
function saveListening(
  channel: MessagingChannelId,
  next: boolean,
): Promise<void> {
  // One save at a time in this window, so its toggles land in order.
  const run = listeningSaves.then(() => saveListeningNow(channel, next));
  // The caller reports a failed save from `run`; the queue only moves on.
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

/**
 * Main's merge (CAN-9039). A computer released before it refuses the
 * channel when this window controls it; that computer still gets the
 * read-and-save every window used before, whose map is read one round trip
 * before the write.
 */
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

/**
 * Reads the saved listening preferences into the store; `isLive` drops an
 * answer that lands after its reader went away.
 */
function loadListening(isLive: () => boolean): void {
  void window.api
    .loadPreferences({ view: 'persisted' })
    .then((preferences) => {
      if (isLive()) publish(preferences);
    })
    .catch((cause: unknown) => {
      // Classified for diagnostics; the value stays unknown, so the
      // section offers no Turn on.
      toAppError(resolveClientAppError(cause));
    });
}

/**
 * Keeps the saved listening preferences in the store while the settings
 * pages are mounted: read again whenever preferences change (Connect Slack
 * and a full desktop controller can change them too). The first read is the
 * section's own, each time it shows (`useDesktopThisComputer`).
 */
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

/** Rejects only when the bridge fails; the shared section reports that. */
function connectThisComputer(): Promise<SlackConnectThisComputerResult> {
  const api = getRemoteControlApi();
  if (api === null) return Promise.resolve({ ok: false, reason: 'failed' });
  return api.connectSlackThisComputer();
}

/**
 * Sets this computer up for one channel in main. Rejects only when the
 * bridge fails; the shared section reports that.
 */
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

/**
 * This computer for the shared section: its relay device id, matched against
 * each link's computer, whether it listens for each channel, and how to
 * change that. Nothing is reported for a channel while its flag is off.
 */
function useDesktopThisComputer(): MessagingThisComputerState {
  // A channel without a flag (Telegram, Discord) is offered wherever the
  // hosted account is (`cloudAccount`, off in a local-only build).
  const cloudAccount = useCloudAccountAvailable();
  // One string, so the hook re-renders when any channel's flag changes.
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
  // Read again each time the section shows: a save this window made through
  // another path isn't announced back to it.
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

/** The desktop messaging ports and slots for the shared settings pages. */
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
