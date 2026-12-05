/** @jest-environment jsdom */
/**
 * A channel's Turn on in Settings → Connections → Messaging apps on desktop
 * (CAN-9039): the window asks main to set that one channel's listening
 * value, which main merges inside its preferences write queue, instead of
 * saving a map it read a round trip earlier. Only a computer released
 * before that channel existed, which refuses it as unavailable while this
 * window controls it, gets the old read-and-save. Any other failure is
 * reported, never retried as a full save. A break brings back the race that
 * drops another window's channel, or breaks Turn on for older computers.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  useMessagingThisComputer,
  type MessagingThisComputerState,
} from '@canopy/ui-app/settings/messaging';
import { RemoteChannelUnavailableError } from '@canopy/protocol/remote-control';
import { DesktopMessagingAppsProvider } from '../DesktopMessagingAppsSettings';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface FlagsState {
  readonly isEnabled: (key: string) => boolean;
}
interface RemoteState {
  readonly state: {
    readonly allowIncoming: boolean;
    readonly thisDevice: { readonly deviceId: string };
  };
  readonly setAllowIncoming: (allow: boolean) => Promise<void>;
}

jest.mock('@/stores/featureFlagsStore', () => {
  const flags: FlagsState = { isEnabled: () => true };
  return {
    useFeatureFlagsStore: <T,>(select: (state: FlagsState) => T): T =>
      select(flags),
  };
});
jest.mock('@/stores/remoteControlStore', () => {
  const remote: RemoteState = {
    state: { allowIncoming: true, thisDevice: { deviceId: 'device-1' } },
    setAllowIncoming: () => Promise.resolve(),
  };
  return {
    useRemoteControlStore: Object.assign(
      <T,>(select: (state: RemoteState) => T): T => select(remote),
      { getState: (): RemoteState => remote },
    ),
    getRemoteControlApi: (): null => null,
  };
});

const SET_LISTENING = 'preferences:set-messaging-channel-listening';

const api = {
  loadPreferences: jest.fn(),
  savePreferences: jest.fn(),
  setMessagingChannelListening: jest.fn(),
  onPreferencesChanged: jest.fn(() => (): void => undefined),
};
Object.defineProperty(window, 'api', { value: api, configurable: true });

let computer: MessagingThisComputerState | null = null;
function Probe(): JSX.Element | null {
  computer = useMessagingThisComputer();
  return null;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount(): Promise<MessagingThisComputerState> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <DesktopMessagingAppsProvider>
        <Probe />
      </DesktopMessagingAppsProvider>,
    );
    // The section's first read of the saved listening preferences.
    await Promise.resolve();
  });
  if (computer === null) throw new Error('The section never rendered.');
  return computer;
}

async function turnOn(state: MessagingThisComputerState): Promise<void> {
  const setListening = state.setListening;
  if (setListening === undefined) throw new Error('No Turn on on desktop.');
  await act(async () => {
    await setListening('telegram', true);
  });
}

beforeEach(() => {
  computer = null;
  api.loadPreferences.mockReset().mockResolvedValue({
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: { discord: true },
  });
  api.savePreferences
    .mockReset()
    .mockImplementation((patch: Record<string, unknown>) =>
      Promise.resolve(patch),
    );
  api.setMessagingChannelListening.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it("asks main to set the one channel's value, and shows what main saved", async () => {
  api.setMessagingChannelListening.mockResolvedValue({
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: { discord: true, telegram: true },
  });
  await turnOn(await mount());
  expect(api.setMessagingChannelListening).toHaveBeenCalledTimes(1);
  expect(api.setMessagingChannelListening).toHaveBeenCalledWith({
    channel: 'telegram',
    listening: true,
  });
  expect(api.savePreferences).not.toHaveBeenCalled();
  expect(computer?.listening('telegram')).toBe(true);
  expect(computer?.listening('discord')).toBe(true);
});

it('falls back to the read-and-save for a computer that refuses the channel', async () => {
  api.setMessagingChannelListening.mockRejectedValue(
    new RemoteChannelUnavailableError(SET_LISTENING),
  );
  await turnOn(await mount());
  expect(api.savePreferences).toHaveBeenCalledTimes(1);
  expect(api.savePreferences).toHaveBeenCalledWith(
    { messagingChannelRequestsEnabled: { discord: true, telegram: true } },
    { view: 'persisted' },
  );
  expect(computer?.listening('telegram')).toBe(true);
});

it('reports any other failure without saving the whole map', async () => {
  api.setMessagingChannelListening.mockRejectedValue(
    new Error('The disk is full.'),
  );
  const state = await mount();
  const setListening = state.setListening;
  if (setListening === undefined) throw new Error('No Turn on on desktop.');
  let failure: unknown = null;
  await act(async () => {
    failure = await setListening('telegram', true).then(
      () => null,
      (cause: unknown) => cause,
    );
  });
  expect(failure).toEqual(new Error('The disk is full.'));
  expect(api.savePreferences).not.toHaveBeenCalled();
});
