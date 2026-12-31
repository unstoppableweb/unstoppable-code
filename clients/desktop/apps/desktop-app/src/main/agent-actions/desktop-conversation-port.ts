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

// ---------------------------------------------------------------------------
// The Orchestrator's `conversation.read` (CAN-9004): earlier messages of the
// conversation behind a messaging channel tab's request, for every channel
// after Slack (Slack tabs keep `slack_thread.read`). The tab and its channel
// come from the turn, never from the model. It is offered only in a tab of a
// channel this computer serves (`messagingChannelEnabled`: Telegram and
// Discord are off in a local-only build) and whose platform keeps a history
// to read (`history` is `platform`). The webhook has none, and Telegram's bot can't
// read one (CAN-9005): its tab already holds every message the core received.
//
// Where a channel's earlier messages come from is that channel's own hosted
// read (the platform's history for Discord); each channel ticket adds its
// reader here. Until a
// channel has one, the read answers that its earlier messages aren't
// available, so the turn answers from the message and says so.
// ---------------------------------------------------------------------------

/** Every model-visible sentence this port returns; none holds content. */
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

/** One channel's reader of earlier messages; a channel ticket adds its own. */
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
  /** The channels with a hosted reader: Discord (CAN-9007); Telegram next. */
  readonly readers: Partial<Record<MessagingChannelId, ConversationReader>>;
  /** Logs one outcome code; never content or cursors. */
  logOutcome(outcome: string): void;
}

/**
 * Whether `conversation.read` is offered in a tab of this channel: any
 * channel but Slack that this computer serves, with earlier messages to read.
 */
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

/** The Orchestrator's `conversation.read`, through the default port. */
export function dispatchDesktopConversation(
  action: ConversationAction,
  call: DesktopConversationCall,
): Promise<AgentActionResponse<string>> {
  defaultConversation ??= createDesktopConversation({
    channelOf: conversationsChannelOf,
    // Telegram and Discord are refused here, before any hosted read, in a
    // local-only build (docs/local-only-build.md).
    flagEnabled: messagingChannelEnabled,
    // Discord reads the platform's own history through the hosted bot
    // (CAN-9007).
    readers: { discord: createDiscordConversationReader() },
    logOutcome: (outcome) =>
      logMainProcessInfo('Conversation read action', { outcome }),
  });
  return defaultConversation.dispatch(action, call);
}

/** Whether to list `conversation.read` for this tab. A failed read hides it. */
export async function conversationReadOfferedIn(
  worktreeId: string,
  chatId: string,
): Promise<boolean> {
  const channel = await conversationsChannelOf(worktreeId, chatId).catch(
    (): null => null,
  );
  return conversationReadOffered(channel, messagingChannelEnabled);
}
