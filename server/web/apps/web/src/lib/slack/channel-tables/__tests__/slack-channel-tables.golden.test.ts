/**
 * Golden: Slack on the shared channel tables (CAN-9008).
 *
 * Pins: Slack's keys encode reversibly onto the channel columns and nothing
 * else decodes as Slack's; Slack's event types are stored in the channel
 * vocabulary; and the channel sweeper never sweeps Slack's rows, which
 * Slack's own sweeper owns.
 *
 * What it does not prove: the SQL against Postgres (the generated client is
 * mocked here).
 */

import { inspect } from 'node:util';

interface Recorded {
  readonly kind: string;
  readonly detail: string;
}
const mockCalls: Recorded[] = [];

function mockModel(name: string) {
  const record =
    (op: string) =>
    async (args: unknown): Promise<unknown> => {
      mockCalls.push({ kind: `${name}.${op}`, detail: inspect(args) });
      return { count: 1 };
    };
  return {
    updateMany: record('updateMany'),
    deleteMany: record('deleteMany'),
  };
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    channelEvent: mockModel('channelEvent'),
    channelSetupNotice: mockModel('channelSetupNotice'),
  },
}));

import {
  channelEventTypeOfSlack,
  slackChannelEventKey,
  slackEventKeyOf,
  slackEventTypeOfChannel,
  slackLinkIdentity,
  slackLinkIdentityParts,
  slackRealm,
  slackRealmParts,
} from '../keys';
import { PRISMA_CHANNEL_EVENT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';

// Made-up fixtures; never real Slack ids.
const KEY = {
  teamId: 'T0TESTAAAA',
  appId: 'A0TESTAPP1',
  eventId: 'Ev0TEST001',
};

beforeEach(() => {
  mockCalls.length = 0;
});

describe('the channel sweeper', () => {
  it("keeps off Slack's rows", async () => {
    await PRISMA_CHANNEL_EVENT_STORE.abandonStale(new Date(0), new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.clearText(new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.deleteExpired(new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.pruneNotices(new Date(0), 5);
    expect(mockCalls).toHaveLength(4);
    for (const sweep of mockCalls) {
      expect(sweep.detail).toContain("channel: { not: 'slack' }");
    }
  });
});

describe("Slack's keys on the channel tables", () => {
  it('encode reversibly, and nothing else decodes as Slack', () => {
    expect(slackRealm('T1', 'A1')).toBe('T1:A1');
    expect(slackRealmParts('T1:A1')).toEqual({ teamId: 'T1', appId: 'A1' });
    expect(slackRealmParts('bot-123')).toBeNull();
    expect(slackRealmParts('T1:A1:X')).toBeNull();
    expect(slackLinkIdentityParts(slackLinkIdentity('T2', 'U1'))).toEqual({
      userTeamId: 'T2',
      slackUserId: 'U1',
    });
    expect(slackLinkIdentityParts('U1')).toBeNull();
    const channelKey = slackChannelEventKey(KEY);
    expect(channelKey).toEqual({
      channel: 'slack',
      realm: 'T0TESTAAAA:A0TESTAPP1',
      eventKey: 'Ev0TEST001',
    });
    expect(slackEventKeyOf(channelKey)).toEqual(KEY);
    expect(slackEventKeyOf({ ...channelKey, channel: 'telegram' })).toBeNull();
  });

  it('store event types in the channel vocabulary', () => {
    for (const type of ['app_mention', 'message', 'direct_message']) {
      expect(slackEventTypeOfChannel(channelEventTypeOfSlack(type))).toBe(type);
    }
    expect(channelEventTypeOfSlack('app_mention')).toBe('mention');
    expect(channelEventTypeOfSlack('message')).toBe('follow_up');
  });
});
