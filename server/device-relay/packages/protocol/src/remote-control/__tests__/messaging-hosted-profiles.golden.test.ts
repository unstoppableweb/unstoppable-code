/**
 * Who may send messages to a computer through each messaging channel's
 * hosted session (CAN-9004). Every first-party client is held to its own
 * reviewed profile: one plain message to the Orchestrator through that
 * channel's own reserved conversations target, a transcript read in the
 * Orchestrator project that never names a reserved target, and one turn
 * status read. Slack keeps the calls it shipped with (CAN-7604), including
 * the Slack turn status name; every later channel uses the neutral name
 * only. No session reaches another channel's target, and an ordinary hosted
 * session reaches none of it. A break lets one app's messages land in
 * another app's conversations, or lets a session call anything beyond the
 * reviewed three.
 */
import { APP_ADVISOR_PROJECT_ID } from '../../chat-targets';
import {
  MESSAGING_CHANNEL_IDS,
  MESSAGING_CHANNELS,
} from '../../messaging-channels';
import {
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_DIRECT_CHANNELS,
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
  HOSTED_SLACK_CONVERSATIONS_TARGET,
  HOSTED_SLACK_REQUESTS_OFF_REFUSAL,
  HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  hostedInvocationAllowed,
} from '../hosted-channels';
import {
  HOSTED_FIRST_PARTY_CLIENTS,
  hostedDelegationSigningBytes,
  type HostedFirstPartyClient,
} from '../security';

const CHAT = 'chat-1';
const MESSAGE = 'message-1';
const SESSION_KEY = 'A'.repeat(43);

function send(worktreeId: string): unknown {
  return {
    schemaVersion: 1,
    commandId: 'command-1',
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId,
    command: {
      type: 'chat.send_message',
      chatId: CHAT,
      userMessageId: MESSAGE,
      text: 'What is failing on my PR?',
    },
  };
}

function transcript(worktreeId: string): unknown {
  return { projectId: APP_ADVISOR_PROJECT_ID, worktreeId, chatId: CHAT };
}

const STATUS = { chatId: CHAT, userMessageId: MESSAGE };

function allowed(
  client: HostedFirstPartyClient | undefined,
  channel: string,
  arg: unknown,
): boolean {
  return hostedInvocationAllowed(
    channel,
    [arg],
    client === undefined ? {} : { firstPartyClient: client },
  );
}

const LATER: readonly HostedFirstPartyClient[] = [
  'telegram',
  'discord',
  'webhook',
];

describe('one first-party client per messaging channel', () => {
  it('covers exactly the messaging channels', () => {
    expect([...HOSTED_FIRST_PARTY_CLIENTS].sort()).toEqual(
      [...MESSAGING_CHANNEL_IDS].sort(),
    );
  });

  it('signs a v2 delegation for every client', () => {
    for (const client of HOSTED_FIRST_PARTY_CLIENTS)
      expect(
        hostedDelegationSigningBytes(SESSION_KEY, 1_000, client).length,
      ).toBeGreaterThan(0);
  });
});

describe("Slack's profile is unchanged", () => {
  it('sends only to the Slack conversations target', () => {
    expect(HOSTED_SLACK_CONVERSATIONS_TARGET).toBe('slack-conversations');
    expect(
      allowed(
        'slack',
        HOSTED_CHAT_COMMAND_CHANNEL,
        send('slack-conversations'),
      ),
    ).toBe(true);
    for (const channel of LATER)
      expect(
        allowed(
          'slack',
          HOSTED_CHAT_COMMAND_CHANNEL,
          send(MESSAGING_CHANNELS[channel].conversationsTarget),
        ),
      ).toBe(false);
  });

  it('reads its turn status by either name', () => {
    expect(allowed('slack', HOSTED_SLACK_TURN_STATUS_CHANNEL, STATUS)).toBe(
      true,
    );
    expect(allowed('slack', HOSTED_MESSAGING_TURN_STATUS_CHANNEL, STATUS)).toBe(
      true,
    );
  });

  it('keeps its shipped refusal strings', () => {
    expect(HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS.slack).toBe(
      HOSTED_SLACK_REQUESTS_OFF_REFUSAL,
    );
    expect(HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS.slack).toBe(
      HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
    );
  });
});

describe.each(LATER)('%s has its own reviewed profile', (client) => {
  const own = MESSAGING_CHANNELS[client].conversationsTarget;

  it('sends only to its own conversations target', () => {
    expect(allowed(client, HOSTED_CHAT_COMMAND_CHANNEL, send(own))).toBe(true);
    for (const other of MESSAGING_CHANNEL_IDS.filter((id) => id !== client))
      expect(
        allowed(
          client,
          HOSTED_CHAT_COMMAND_CHANNEL,
          send(MESSAGING_CHANNELS[other].conversationsTarget),
        ),
      ).toBe(false);
  });

  it('sends a plain message only: no model, plan mode or extra field', () => {
    const withModel = send(own) as { command: Record<string, unknown> };
    withModel.command.model = 'claude-opus-5-5';
    expect(allowed(client, HOSTED_CHAT_COMMAND_CHANNEL, withModel)).toBe(false);
    const otherProject = {
      ...(send(own) as Record<string, unknown>),
      projectId: 'my-project',
    };
    expect(allowed(client, HOSTED_CHAT_COMMAND_CHANNEL, otherProject)).toBe(
      false,
    );
  });

  it('reads its turn status by the neutral name only', () => {
    expect(allowed(client, HOSTED_MESSAGING_TURN_STATUS_CHANNEL, STATUS)).toBe(
      true,
    );
    expect(allowed(client, HOSTED_SLACK_TURN_STATUS_CHANNEL, STATUS)).toBe(
      false,
    );
    expect(
      allowed(client, HOSTED_MESSAGING_TURN_STATUS_CHANNEL, {
        ...STATUS,
        worktreeId: own,
      }),
    ).toBe(false);
  });

  it('never reads a transcript by a reserved target', () => {
    expect(
      allowed(client, 'chat:get-transcript-page', transcript('entry-1')),
    ).toBe(true);
    for (const id of MESSAGING_CHANNEL_IDS)
      expect(
        allowed(
          client,
          'chat:get-transcript-page',
          transcript(MESSAGING_CHANNELS[id].conversationsTarget),
        ),
      ).toBe(false);
  });

  it('calls nothing else', () => {
    for (const channel of [
      'chat:get-state',
      'worktree:list',
      'chat:cancel',
      'file:read-content',
    ])
      expect(allowed(client, channel, {})).toBe(false);
  });

  it('has its own refusal strings', () => {
    expect(HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[client]).toContain(
      'Settings → Connections',
    );
    expect(HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[client]).not.toBe(
      HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
    );
  });
});

describe('an ordinary hosted session', () => {
  it('reads no turn status by either name', () => {
    expect(allowed(undefined, HOSTED_SLACK_TURN_STATUS_CHANNEL, STATUS)).toBe(
      false,
    );
    expect(
      allowed(undefined, HOSTED_MESSAGING_TURN_STATUS_CHANNEL, STATUS),
    ).toBe(false);
  });

  it('lists the neutral turn status among the reviewed direct channels', () => {
    expect(HOSTED_MESSAGING_TURN_STATUS_CHANNEL).toBe(
      'app-advisor:messaging-turn-status',
    );
    expect(HOSTED_DIRECT_CHANNELS).toContain(
      HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
    );
    expect(HOSTED_DIRECT_CHANNELS).toContain(HOSTED_SLACK_TURN_STATUS_CHANNEL);
  });
});
