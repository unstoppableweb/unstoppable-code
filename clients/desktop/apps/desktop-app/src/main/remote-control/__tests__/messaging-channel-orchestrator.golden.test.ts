/**
 * A messaging channel's message reaching this computer's Orchestrator
 * (CAN-9004). Each first-party session sends only through its own channel's
 * route: that channel's flag and listening preference, its own
 * conversations entry and tab. A session can't send through another
 * channel's target, a channel this computer doesn't serve is refused, and a
 * gate that is off refuses with that channel's own text, which the web
 * reads. Slack's route is the one it shipped with. The turn guidance comes
 * from the tab's channel: Slack's own text, or text built from the channel's
 * capabilities, and the conversation read is offered only where the channel
 * has earlier messages. A break sends one app's message into another app's
 * conversations, runs it while the person turned that app off, or offers a
 * read that would claim messages the bot never saw.
 */
import {
  MESSAGING_CHANNELS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
} from '@canopy/protocol/remote-control/channels';
import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { validateChatCommandRequest } from '../../ipc/chat-state';
import {
  HOSTED_CHAT_COMMAND_REFUSAL,
  createHostedChatDispatcher,
  type HostedChatAttribution,
  type HostedOrchestratorDeps,
  type HostedSlackRequestsState,
} from '../host/hosted-chat-dispatch';
import {
  buildMessagingTurnGuidance,
  messagingTurnGuidanceFor,
  type MessagingTurnGuidanceDeps,
} from '../../app-advisor/messaging-turn-guidance';
import {
  conversationReadOffered,
  createDesktopConversation,
} from '../../agent-actions/desktop-conversation-port';
import {
  createDiscordConversationReader,
  DISCORD_CONVERSATION_TEXTS,
} from '../../canopy-cloud/discord-conversation-client';

jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => true,
  }),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessInfo: (): void => undefined,
  logMainProcessWarn: (): void => undefined,
}));
jest.mock('../host/hosted-orchestrator-desktop', () => ({
  conversationsChannelOf: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../app-advisor/slack-turn-guidance', () => ({
  slackTurnGuidanceFor: (): Promise<string> =>
    Promise.resolve('SLACK GUIDANCE'),
}));

interface Route {
  readonly gates: Partial<Record<MessagingChannelId, HostedSlackRequestsState>>;
  readonly opened: { channel: MessagingChannelId; entryId: string }[];
  readonly dispatched: ChatCommandRequest[];
}

function harness(withChannels = true): {
  route: Route;
  dispatcher: ReturnType<typeof createHostedChatDispatcher>;
} {
  const route: Route = { gates: {}, opened: [], dispatched: [] };
  const entryOf = (channel: MessagingChannelId): string => `${channel}-entry`;
  const open = async (
    channel: MessagingChannelId,
    target: { entryId: string },
    send: () => Promise<ChatCommandResult>,
  ): Promise<{ status: 'dispatched'; result: ChatCommandResult }> => {
    route.opened.push({ channel, entryId: target.entryId });
    return { status: 'dispatched' as const, result: await send() };
  };
  const orchestrator: HostedOrchestratorDeps = {
    slackRequests: () => Promise.resolve(route.gates.slack ?? 'on'),
    slackConversationsEntry: () => Promise.resolve(entryOf('slack')),
    openSlackTab: (target, _attribution, send) => open('slack', target, send),
    ...(withChannels
      ? {
          channels: {
            requests: (channel) =>
              Promise.resolve(route.gates[channel] ?? 'on'),
            conversationsEntry: (channel) => Promise.resolve(entryOf(channel)),
            openTab: (channel, target, _attribution, send) =>
              open(channel, target, send),
          },
        }
      : {}),
  };
  const dispatcher = createHostedChatDispatcher({
    validate: (value) => validateChatCommandRequest(value),
    isWorkEntryScope: () => false,
    dispatch: (value) => {
      route.dispatched.push(value);
      return Promise.resolve({
        commandId: value.commandId,
        revision: 1,
        outcome: 'applied',
      });
    },
    createSeed: () => Promise.resolve({ model: 'default-model' }),
    modelRefusal: () => Promise.resolve(null),
    modelProvider: () => undefined,
    pendingQuestion: () => Promise.resolve(undefined),
    answerQuestion: () => Promise.reject(new Error('not answered here')),
    orchestrator,
  });
  return { route, dispatcher };
}

function attribution(client: MessagingChannelId): HostedChatAttribution {
  return {
    sender: {
      kind: 'external_agent',
      connectionId: '00000000-0000-4000-8000-000000000009',
      clientName: MESSAGING_CHANNELS[client].label,
      verified: true,
      userId: 'user-1',
    },
    rootDeviceId: 'root-device',
    sessionDeviceId: 'session-device',
    firstPartyClient: client,
  };
}

function send(worktreeId: string): unknown {
  return {
    schemaVersion: 1,
    commandId: 'command-1',
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId,
    command: {
      type: 'chat.send_message',
      chatId: 'chat-1',
      userMessageId: 'message-1',
      text: 'What is failing on my PR?',
    },
  };
}

const target = (channel: MessagingChannelId): string =>
  MESSAGING_CHANNELS[channel].conversationsTarget;

describe('each channel sends through its own route', () => {
  it.each(['slack', 'telegram', 'discord', 'webhook'] as const)(
    '%s lands in its own conversations entry',
    async (channel) => {
      const { route, dispatcher } = harness();
      const result = await dispatcher(
        send(target(channel)),
        attribution(channel),
      );
      expect(result).toMatchObject({
        outcome: 'applied',
        worktreeId: `${channel}-entry`,
      });
      expect(route.opened).toEqual([{ channel, entryId: `${channel}-entry` }]);
      expect(route.dispatched[0]).toMatchObject({
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: `${channel}-entry`,
        command: { type: 'chat.send_message', chatId: 'chat-1' },
      });
    },
  );

  it("refuses a send through another channel's target", async () => {
    const { route, dispatcher } = harness();
    for (const [client, other] of [
      ['telegram', 'slack'],
      ['slack', 'telegram'],
      ['discord', 'webhook'],
    ] as const) {
      expect(
        await dispatcher(send(target(other)), attribution(client)),
      ).toMatchObject({
        outcome: 'rejected',
        reason: HOSTED_CHAT_COMMAND_REFUSAL,
      });
    }
    expect(route.opened).toEqual([]);
    expect(route.dispatched).toEqual([]);
  });

  it('refuses every later channel where this computer serves none', async () => {
    const { route, dispatcher } = harness(false);
    expect(
      await dispatcher(send(target('telegram')), attribution('telegram')),
    ).toMatchObject({
      outcome: 'rejected',
      reason: HOSTED_CHAT_COMMAND_REFUSAL,
    });
    expect(
      await dispatcher(send(target('slack')), attribution('slack')),
    ).toMatchObject({ outcome: 'applied' });
    expect(route.opened.map((each) => each.channel)).toEqual(['slack']);
  });

  it("refuses with the channel's own text while its gate is off", async () => {
    const { route, dispatcher } = harness();
    route.gates.telegram = 'off';
    route.gates.discord = 'unavailable';
    expect(
      await dispatcher(send(target('telegram')), attribution('telegram')),
    ).toMatchObject({
      outcome: 'rejected',
      reason: HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS.telegram,
    });
    expect(
      await dispatcher(send(target('discord')), attribution('discord')),
    ).toMatchObject({
      outcome: 'rejected',
      reason: HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS.discord,
    });
    expect(route.opened).toEqual([]);
  });
});

describe('turn guidance from the tab’s channel', () => {
  const deps = (
    channel: MessagingChannelId | null,
    flagOn = true,
  ): MessagingTurnGuidanceDeps => ({
    channelOf: () => Promise.resolve(channel),
    flagEnabled: () => flagOn,
    slack: () => Promise.resolve('SLACK GUIDANCE'),
  });

  it("keeps Slack's own text", async () => {
    expect(await messagingTurnGuidanceFor('e', 'c', deps('slack'))).toBe(
      'SLACK GUIDANCE',
    );
  });

  it('adds nothing outside a channel tab or while its flag is off', async () => {
    expect(await messagingTurnGuidanceFor('e', 'c', deps(null))).toBeNull();
    expect(
      await messagingTurnGuidanceFor('e', 'c', deps('telegram', false)),
    ).toBeNull();
  });

  it('builds a later channel’s text from its capabilities', async () => {
    const telegram = await messagingTurnGuidanceFor('e', 'c', deps('telegram'));
    expect(telegram).toBe(buildMessagingTurnGuidance('telegram'));
    expect(telegram).toContain('<telegram_turn>');
    // Telegram's bot can't read history (CAN-9005): no conversation.read,
    // only the messages the core received, which are already in the tab.
    expect(telegram).not.toContain('conversation.read');
    expect(telegram).toContain(
      'this tab holds the messages the bot received from them',
    );
    const webhook = buildMessagingTurnGuidance('webhook');
    expect(webhook).toContain('only they read your reply');
    expect(webhook).not.toContain('conversation.read');
    expect(webhook).toContain('Write plain text');
    expect(buildMessagingTurnGuidance('discord')).toContain(
      'earlier messages in the conversation',
    );
  });
});

describe('the conversation read', () => {
  it('is offered only in a later channel’s tab with a platform history', () => {
    const on = (): boolean => true;
    // Telegram's bot can't read history; its tab is the window (CAN-9005).
    expect(conversationReadOffered('telegram', on)).toBe(false);
    expect(conversationReadOffered('discord', on)).toBe(true);
    expect(conversationReadOffered('webhook', on)).toBe(false);
    expect(conversationReadOffered('slack', on)).toBe(false);
    expect(conversationReadOffered(null, on)).toBe(false);
    expect(conversationReadOffered('discord', () => false)).toBe(false);
  });

  it('takes the channel from the tab and reads only through its reader', async () => {
    const reads: unknown[] = [];
    const port = (
      channel: MessagingChannelId | null,
    ): ReturnType<typeof createDesktopConversation> =>
      createDesktopConversation({
        channelOf: () => Promise.resolve(channel),
        flagEnabled: () => true,
        readers: {
          discord: (input) => {
            reads.push(input);
            return Promise.resolve({ messages: [] });
          },
        },
        logOutcome: () => undefined,
      });
    const call = { requestId: 'r1', worktreeId: 'entry-1', chatId: 'chat-1' };
    const action = { type: 'conversation.read' as const };
    expect(await port(null).dispatch(action, call)).toMatchObject({
      ok: false,
      error: { code: 'surface_unavailable' },
    });
    expect(await port('slack').dispatch(action, call)).toMatchObject({
      ok: false,
      error: { code: 'surface_unavailable' },
    });
    expect(await port('webhook').dispatch(action, call)).toMatchObject({
      ok: false,
      error: { code: 'missing_capability' },
    });
    expect(await port('telegram').dispatch(action, call)).toMatchObject({
      ok: false,
      error: { code: 'missing_capability' },
    });
    expect(await port('discord').dispatch(action, call)).toMatchObject({
      ok: true,
      result: { messages: [] },
    });
    expect(reads).toEqual([{ chatId: 'chat-1' }]);
  });

  it('reads a Discord tab through the hosted read, with only its chat and cursor', async () => {
    const calls: { pathname: string; body: unknown }[] = [];
    const read = createDiscordConversationReader((pathname, init) => {
      calls.push({ pathname, body: JSON.parse(init.body) });
      return Promise.resolve({
        text: '[2026-12-04T12:00] aquirk: hi',
        cursor: '42',
      });
    });
    expect(await read({ chatId: 'chat-1' })).toContain('aquirk: hi');
    expect(await read({ chatId: 'chat-1', cursor: '42' })).toContain(
      'cursor "42"',
    );
    expect(calls).toEqual([
      { pathname: '/api/v1/discord/conversation', body: { chatId: 'chat-1' } },
      {
        pathname: '/api/v1/discord/conversation',
        body: { chatId: 'chat-1', cursor: '42' },
      },
    ]);
    const failing = createDiscordConversationReader(() =>
      Promise.reject(new Error('network down')),
    );
    expect(await failing({ chatId: 'chat-1' })).toBe(
      DISCORD_CONVERSATION_TEXTS.failed,
    );
    const malformed = createDiscordConversationReader(() =>
      Promise.resolve({ text: 1 }),
    );
    expect(await malformed({ chatId: 'chat-1' })).toBe(
      DISCORD_CONVERSATION_TEXTS.failed,
    );
  });
});
