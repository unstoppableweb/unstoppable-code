/**
 * A messaging channel's listening value is merged in desktop main (CAN-9039),
 * inside the preferences write queue, from the preferences that queue just
 * read. Two windows, a paired computer or Slack's Connect saving at the same
 * moment never drop each other's channel, Slack's old key is written with
 * the map (and only for Slack), and a malformed request is refused before
 * anything is read or written. A break silently turns a channel back off,
 * or lets a request that isn't one channel and one boolean change listening.
 */
type Stored = Record<string, unknown>;
type Updater = (current: Stored) => Stored | null | Promise<Stored | null>;

let mockStored: Stored = {};
let mockQueue: Promise<unknown> = Promise.resolve();
let mockReads = 0;

// The real queue's contract: one updater at a time, each given the latest
// stored preferences, its patch merged over them.
jest.mock('../preferences-store', () => ({
  updatePreferencesFile: (updater: Updater): Promise<Stored> => {
    const run = mockQueue.then(async () => {
      mockReads += 1;
      const patch = await updater({ ...mockStored });
      if (patch !== null) mockStored = { ...mockStored, ...patch };
      return mockStored;
    });
    mockQueue = run.catch(() => undefined);
    return run;
  },
}));

import { updatePreferencesFile } from '../preferences-store';
import {
  saveMessagingChannelListening,
  setMessagingChannelListening,
} from '../messaging-channel-listening';

const broadcast = jest.fn();

beforeEach(() => {
  mockStored = {
    slackOrchestratorRequestsEnabled: false,
    messagingChannelRequestsEnabled: {},
  };
  mockQueue = Promise.resolve();
  mockReads = 0;
  broadcast.mockReset();
});

it('keeps both of two channels turned on at the same moment', async () => {
  await Promise.all([
    setMessagingChannelListening(
      { channel: 'telegram', listening: true },
      broadcast,
    ),
    setMessagingChannelListening(
      { channel: 'slack', listening: true },
      broadcast,
    ),
    saveMessagingChannelListening({ channel: 'discord', listening: true }),
  ]);
  expect(mockStored).toEqual({
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: {
      telegram: true,
      slack: true,
      discord: true,
    },
  });
});

it("keeps another save's change that landed before it in the queue", async () => {
  // As a paired computer's full preferences save, queued first.
  const other = updatePreferencesFile(() => ({
    messagingChannelRequestsEnabled: { webhook: true },
  }));
  const own = setMessagingChannelListening(
    { channel: 'telegram', listening: true },
    broadcast,
  );
  await Promise.all([other, own]);
  expect(mockStored.messagingChannelRequestsEnabled).toEqual({
    webhook: true,
    telegram: true,
  });
});

it("writes Slack's old key with the map, and only for Slack", async () => {
  mockStored = {
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: { slack: true },
  };
  await setMessagingChannelListening(
    { channel: 'telegram', listening: false },
    broadcast,
  );
  expect(mockStored).toEqual({
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: { slack: true, telegram: false },
  });
  await setMessagingChannelListening(
    { channel: 'slack', listening: false },
    broadcast,
  );
  expect(mockStored).toEqual({
    slackOrchestratorRequestsEnabled: false,
    messagingChannelRequestsEnabled: { slack: false, telegram: false },
  });
});

it.each([
  ['nothing', undefined],
  ['null', null],
  ['an array', ['telegram', true]],
  ['an unknown channel', { channel: 'whatsapp', listening: true }],
  ['a string value', { channel: 'telegram', listening: 'true' }],
  ['a missing value', { channel: 'telegram' }],
  ['another key', { channel: 'telegram', listening: true, slack: true }],
])('refuses %s before reading or writing anything', async (_label, request) => {
  const before = { ...mockStored };
  await expect(
    setMessagingChannelListening(request, broadcast),
  ).rejects.toThrow('Invalid messaging channel listening request.');
  expect(mockReads).toBe(0);
  expect(mockStored).toEqual(before);
  expect(broadcast).not.toHaveBeenCalled();
});

it('announces the saved preferences and answers both listening keys', async () => {
  mockStored = { ...mockStored, theme: 'dark' };
  const answer = await setMessagingChannelListening(
    { channel: 'telegram', listening: true },
    broadcast,
  );
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith({
    theme: 'dark',
    slackOrchestratorRequestsEnabled: false,
    messagingChannelRequestsEnabled: { telegram: true },
  });
  expect(answer).toEqual({
    slackOrchestratorRequestsEnabled: false,
    messagingChannelRequestsEnabled: { telegram: true },
  });
});
