import type { AgentActionResponse } from '@canopy/agent-actions';
import type { ConversationAction } from '@canopy/agent-actions/families/conversation/actions';
import {
  dispatchConversationAction,
  type ConversationPort,
} from '@canopy/agent-actions/families/conversation/dispatch';
import {
  MESSAGING_CHANNELS,
  messagingChannelReadsHistory,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { createDiscordConversationReader } from '../canopy-cloud/discord-conversation-client';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { conversationsChannelOf } from '../remote-control/host/hosted-orchestrator-desktop';
import { messagingChannelEnabled } from '../remote-control/messaging-channel-enabled';

export const CONVERSATION_PORT_TEXTS = Object.freeze({
  notChannelTab:
    "The conversation can only be read from a messaging app's own conversations tab.",
  slackTab: 'In a Slack conversation, use slack_thread.read instead.',
  noHistory: (label: string): string =>
    `${label} has no earlier conversation to read. Answer from the message.`,
  notAvailable: (label: string): string =>
    `Earlier ${label} messages aren't available to read on this computer yet. Answer from the message and say so.`,
});

export interface DesktopConversationCall {
  readonly requestId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly signal?: AbortSignal;
}

export type ConversationReader = (
  input: { readonly chatId: string; readonly cursor?: string },
  signal?: AbortSignal,
) => Promise<AgentActionResponse<string>['result']>;

export interface DesktopConversationDeps {
  channelOf(
    worktreeId: string,
    chatId: string,
  ): Promise<MessagingChannelId | null>;
  flagEnabled(channel: MessagingChannelId): boolean;
  readonly readers: Partial<Record<MessagingChannelId, ConversationReader>>;
  logOutcome(outcome: string): void;
}

export function conversationReadOffered(
  channel: MessagingChannelId | null,
  flagEnabled: (channel: MessagingChannelId) => boolean,
): boolean {
  return (
    channel !== null &&
    channel !== 'slack' &&
    messagingChannelReadsHistory(channel) &&
    flagEnabled(channel)
  );
}

export function createDesktopConversation(deps: DesktopConversationDeps): {
  dispatch(
    action: ConversationAction,
    call: DesktopConversationCall,
  ): Promise<AgentActionResponse<string>>;
} {
  const fail = (
    requestId: string,
    code: 'surface_unavailable' | 'missing_capability',
    message: string,
    outcome: string,
  ): AgentActionResponse<string> => {
    deps.logOutcome(outcome);
    return { requestId, ok: false, error: { code, message } };
  };

  const port: ConversationPort<DesktopConversationCall> = {
    async read(input, { host: call }) {
      const channel = await deps
        .channelOf(call.worktreeId, call.chatId)
        .catch((): null => null);
      if (channel === null)
        return fail(
          call.requestId,
          'surface_unavailable',
          CONVERSATION_PORT_TEXTS.notChannelTab,
          'not_channel_tab',
        );
      if (channel === 'slack')
        return fail(
          call.requestId,
          'surface_unavailable',
          CONVERSATION_PORT_TEXTS.slackTab,
          'slack_tab',
        );
      const { label } = MESSAGING_CHANNELS[channel];
      if (!deps.flagEnabled(channel))
        return fail(
          call.requestId,
          'surface_unavailable',
          CONVERSATION_PORT_TEXTS.notChannelTab,
          'flag_off',
        );
      if (!messagingChannelReadsHistory(channel))
        return fail(
          call.requestId,
          'missing_capability',
          CONVERSATION_PORT_TEXTS.noHistory(label),
          'no_history',
        );
      const reader = deps.readers[channel];
      if (reader === undefined)
        return fail(
          call.requestId,
          'missing_capability',
          CONVERSATION_PORT_TEXTS.notAvailable(label),
          'no_reader',
        );
      const result = await reader(
        {
          chatId: call.chatId,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        },
        call.signal,
      );
      deps.logOutcome('ok');
      return {
        requestId: call.requestId,
        ok: true,
        ...(result === undefined ? {} : { result }),
      };
    },
  };

  return {
    dispatch: (action, call) =>
      dispatchConversationAction(action, port, {
        host: call,
        ...(call.signal ? { signal: call.signal } : {}),
      }),
  };
}

let defaultConversation: ReturnType<typeof createDesktopConversation> | null =
  null;

export function dispatchDesktopConversation(
  action: ConversationAction,
  call: DesktopConversationCall,
): Promise<AgentActionResponse<string>> {
  defaultConversation ??= createDesktopConversation({
    channelOf: conversationsChannelOf,
    flagEnabled: messagingChannelEnabled,
    readers: { discord: createDiscordConversationReader() },
    logOutcome: (outcome) =>
      logMainProcessInfo('Conversation read action', { outcome }),
  });
  return defaultConversation.dispatch(action, call);
}

export async function conversationReadOfferedIn(
  worktreeId: string,
  chatId: string,
): Promise<boolean> {
  const channel = await conversationsChannelOf(worktreeId, chatId).catch(
    (): null => null,
  );
  return conversationReadOffered(channel, messagingChannelEnabled);
}
