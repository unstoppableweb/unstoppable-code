/**
 * Messaging channels on the protocol side (CAN-9004): each channel's reserved
 * Orchestrator target, its capabilities, its flag, and the per-channel
 * listening preference that replaces Slack's one switch.
 *
 * The listening rule is a consent boundary: a computer answers a channel's
 * messages only while its person turned that channel on. Slack keeps its
 * shipped key (`slackOrchestratorRequestsEnabled`), which every writer still
 * sets beside the new map, and listens only while both agree, so an older
 * desktop sharing the preferences file can turn Slack off but never on
 * behind the new map's back. Every other channel is off until its own entry
 * turns it on. A break lets a channel reach a computer nobody turned on for
 * it, or silently changes Slack's value for people who set it before.
 */
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS,
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
} from '../../feature-flags';
import {
  MESSAGING_CHANNEL_FLAG_KEYS,
  MESSAGING_CHANNEL_IDS,
  MESSAGING_CHANNELS,
  messagingChannelForTarget,
  messagingChannelListening,
  messagingChannelListeningPatch,
  messagingChannelReadsHistory,
  normalizeMessagingChannelListening,
  parseMessagingChannelListeningRequest,
} from '..';

describe('Slack listening keeps its shipped value', () => {
  it('reads the old key alone, as before', () => {
    expect(
      messagingChannelListening(
        { slackOrchestratorRequestsEnabled: true },
        'slack',
      ),
    ).toBe(true);
    expect(
      messagingChannelListening(
        { slackOrchestratorRequestsEnabled: false },
        'slack',
      ),
    ).toBe(false);
    expect(messagingChannelListening({}, 'slack')).toBe(false);
  });

  it('listens only while the old key and the map agree', () => {
    expect(
      messagingChannelListening(
        {
          slackOrchestratorRequestsEnabled: true,
          messagingChannelRequestsEnabled: { slack: true },
        },
        'slack',
      ),
    ).toBe(true);
    // An older desktop turned it off: off.
    expect(
      messagingChannelListening(
        {
          slackOrchestratorRequestsEnabled: false,
          messagingChannelRequestsEnabled: { slack: true },
        },
        'slack',
      ),
    ).toBe(false);
    // An older desktop turned it on after this one turned it off: still off.
    expect(
      messagingChannelListening(
        {
          slackOrchestratorRequestsEnabled: true,
          messagingChannelRequestsEnabled: { slack: false },
        },
        'slack',
      ),
    ).toBe(false);
  });

  it('writes both keys for Slack and only the map for other channels', () => {
    expect(
      messagingChannelListeningPatch(
        {
          slackOrchestratorRequestsEnabled: false,
          messagingChannelRequestsEnabled: { telegram: true },
        },
        'slack',
        true,
      ),
    ).toEqual({
      slackOrchestratorRequestsEnabled: true,
      messagingChannelRequestsEnabled: { telegram: true, slack: true },
    });
    expect(
      messagingChannelListeningPatch(
        { slackOrchestratorRequestsEnabled: true },
        'telegram',
        true,
      ),
    ).toEqual({ messagingChannelRequestsEnabled: { telegram: true } });
  });
});

describe('other channels are off until turned on', () => {
  it.each(['telegram', 'discord', 'webhook'] as const)(
    '%s ignores the Slack key and listens only on its own entry',
    (channel) => {
      expect(
        messagingChannelListening(
          { slackOrchestratorRequestsEnabled: true },
          channel,
        ),
      ).toBe(false);
      expect(
        messagingChannelListening(
          {
            slackOrchestratorRequestsEnabled: true,
            messagingChannelRequestsEnabled: { slack: true },
          },
          channel,
        ),
      ).toBe(false);
      expect(
        messagingChannelListening(
          { messagingChannelRequestsEnabled: { [channel]: true } },
          channel,
        ),
      ).toBe(true);
    },
  );

  it('keeps only known channels with a boolean when normalizing', () => {
    expect(
      normalizeMessagingChannelListening({
        slack: true,
        telegram: 'yes',
        whatsapp: true,
        discord: false,
      }),
    ).toEqual({ slack: true, discord: false });
    expect(normalizeMessagingChannelListening(null)).toEqual({});
    expect(normalizeMessagingChannelListening(['slack'])).toEqual({});
  });
});

describe("a request to set one channel's listening value (CAN-9039)", () => {
  it('accepts exactly one known channel and one boolean', () => {
    for (const channel of MESSAGING_CHANNEL_IDS) {
      expect(
        parseMessagingChannelListeningRequest({ channel, listening: false }),
      ).toEqual({ channel, listening: false });
    }
    expect(
      parseMessagingChannelListeningRequest({
        listening: true,
        channel: 'telegram',
      }),
    ).toEqual({ channel: 'telegram', listening: true });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an array', ['slack', true]],
    ['a channel only', { channel: 'slack' }],
    ['an unknown channel', { channel: 'whatsapp', listening: true }],
    ['a string value', { channel: 'slack', listening: 'true' }],
    ['a number value', { channel: 'slack', listening: 1 }],
    ['another key', { channel: 'slack', listening: true, extra: true }],
    ['a map instead', { listening: true, map: { slack: true } }],
  ])('refuses %s', (_label, request) => {
    expect(parseMessagingChannelListeningRequest(request)).toBeNull();
  });
});

describe('reserved conversations targets', () => {
  it("keeps Slack's shipped target, a contract with older desktops", () => {
    expect(MESSAGING_CHANNELS.slack.conversationsTarget).toBe(
      'slack-conversations',
    );
    expect(MESSAGING_CHANNELS.slack.conversationsTitle).toBe(
      'Slack conversations',
    );
  });

  it('gives every channel its own target, which maps back to it', () => {
    const targets = MESSAGING_CHANNEL_IDS.map(
      (id) => MESSAGING_CHANNELS[id].conversationsTarget,
    );
    expect(new Set(targets).size).toBe(MESSAGING_CHANNEL_IDS.length);
    for (const id of MESSAGING_CHANNEL_IDS)
      expect(
        messagingChannelForTarget(MESSAGING_CHANNELS[id].conversationsTarget),
      ).toBe(id);
    expect(messagingChannelForTarget('my-worktree')).toBeNull();
  });
});

describe('capabilities', () => {
  it('offers the conversation read only where the bot has history', () => {
    expect(messagingChannelReadsHistory('slack')).toBe(true);
    expect(messagingChannelReadsHistory('discord')).toBe(true);
    // Telegram's bot can't read history: the read is hidden and the agent
    // answers from the messages the core received (CAN-9005).
    expect(messagingChannelReadsHistory('telegram')).toBe(false);
    expect(messagingChannelReadsHistory('webhook')).toBe(false);
    expect(MESSAGING_CHANNELS.telegram.capabilities.history).toBe(
      'received_window',
    );
  });
});

describe('one flag per channel', () => {
  it("keeps Slack's shipped flag", () => {
    expect(MESSAGING_CHANNEL_FLAG_KEYS.slack).toBe(
      'canopy-desktop-slack-orchestrator-requests',
    );
  });

  it.each([
    [
      'telegram',
      CLIENT_FEATURE_FLAGS.canopyDesktopTelegramOrchestratorRequests,
    ],
    ['discord', CLIENT_FEATURE_FLAGS.canopyDesktopDiscordOrchestratorRequests],
    ['webhook', CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests],
  ] as const)(
    '%s has its own flag, off unconfigured, unavailable and local-only',
    (channel, flag) => {
      expect(MESSAGING_CHANNEL_FLAG_KEYS[channel]).toBe(flag.key);
      expect(flag.launchDarklyDisabledDefaultValue).toBe(false);
      expect(flag.launchDarklyEnabledUnavailableValue).toBe(false);
      expect(flag.localOnlyDefaultValue).toBe(false);
      expect(CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[flag.key]).toBe(
        false,
      );
      expect(
        CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[flag.key],
      ).toBe(false);
      expect(CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS[flag.key]).toBe(false);
    },
  );

  it('uses a distinct flag for every channel', () => {
    const keys = MESSAGING_CHANNEL_IDS.map(
      (id) => MESSAGING_CHANNEL_FLAG_KEYS[id],
    );
    expect(new Set(keys).size).toBe(keys.length);
  });
});
