import 'server-only';
import type { CanopyClient } from '@canopy/app-core';
import { createIpcCanopyClient } from '@canopy/ipc-canopy-client';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type {
  HostedMessagingFirstPartyClient,
  RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import { MESSAGING_CHANNELS } from '@canopy/protocol/messaging-channels';
import {
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
  HOSTED_SLACK_AMBIENT_TURN,
  HOSTED_SLACK_RELEVANCE_CHANNEL,
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  hostedInvocationAllowed,
  parseHostedSlackRelevanceReply,
  parseHostedSlackTurnStatus,
  type HostedInvocationProfile,
  type HostedSlackThread,
  type HostedSlackTurnStatus,
} from '@canopy/protocol/remote-control/channels';
import {
  readChatWatcherFired,
  type RemoteControlChatHistoryChunk,
  type RemoteControlChatHistoryRequest,
  type RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import { HostUnsupportedError } from '@canopy/remote-session';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import {
  HOSTED_AUTHORIZED_CHANNELS,
  HostedChannelRefusedError,
  hostedCapabilities,
  type HostedChatCommandReply,
} from '@/lib/mcp-server/remotes/direct/hosted-tool-client';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import type {
  HostedPoolRefusalCode,
  HostedSessionPool,
} from '@/lib/mcp-server/remotes/direct/session-pool';

export interface ChannelOrchestratorRoute {
  readonly profile: {
    readonly firstPartyClient: HostedMessagingFirstPartyClient;
  };
  readonly conversationsTarget: string;
}

export function channelOrchestratorRoute(
  client: HostedMessagingFirstPartyClient,
): ChannelOrchestratorRoute {
  return {
    profile: { firstPartyClient: client },
    conversationsTarget: MESSAGING_CHANNELS[client].conversationsTarget,
  };
}

function turnStatusChannelFor(client: HostedMessagingFirstPartyClient): string {
  return client === 'slack'
    ? HOSTED_SLACK_TURN_STATUS_CHANNEL
    : HOSTED_MESSAGING_TURN_STATUS_CHANNEL;
}

export type ChannelTurnStatus = HostedSlackTurnStatus;

const MAX_REPLY_CHUNKS = 20;

export const CHANNEL_TURN_STATUS_POLL_MS = 2_000;

export function guardChannelTransport(
  transport: RemoteIpcTransport,
  profile: HostedInvocationProfile,
): RemoteIpcTransport {
  const allowed = (channel: string, args: readonly unknown[]): boolean =>
    HOSTED_AUTHORIZED_CHANNELS.has(channel) &&
    hostedInvocationAllowed(channel, args, profile);
  return {
    invoke(channel, ...args) {
      if (!allowed(channel, args))
        return Promise.reject(new HostedChannelRefusedError(channel));
      return transport.invoke(channel, ...args);
    },
    send(channel) {
      throw new HostedChannelRefusedError(channel);
    },
    on(channel, listener) {
      if (!HOSTED_AUTHORIZED_CHANNELS.has(channel))
        throw new HostedChannelRefusedError(channel);
      return transport.on(channel, listener);
    },
  };
}

export interface ChannelOrchestratorMessage {
  readonly commandId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly turn?: typeof HOSTED_SLACK_AMBIENT_TURN;
  readonly thread?: HostedSlackThread;
}

export interface ChannelOrchestratorSendReply extends HostedChatCommandReply {
  readonly worktreeId?: string;
}

export type ChannelOrchestratorWaitResult =
  | {
      readonly state: 'completed' | 'failed' | 'cancelled';
      readonly worktreeId: string;
      readonly reply: readonly RemoteControlChatMessage[];
      readonly watchers?: ChannelTurnStatus['watchers'];
    }
  | { readonly state: 'waiting_on_user'; readonly worktreeId?: string }
  | { readonly state: 'not_found' }
  | {
      readonly state: 'unavailable';
      readonly reason: 'no_entry' | 'reply_not_found';
      readonly worktreeId?: string;
    }
  | {
      readonly state: 'timed_out';
      readonly last: ChannelTurnStatus['state'];
    };

export interface ChannelOrchestratorSession {
  readonly takesAgentThreads?: boolean;
  send(
    message: ChannelOrchestratorMessage,
  ): Promise<ChannelOrchestratorSendReply>;
  turnStatus(target: {
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<ChannelTurnStatus>;
  readReply(target: {
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<readonly RemoteControlChatMessage[] | null>;
  readFollowing(target: {
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<readonly RemoteControlChatMessage[] | null>;
  scoreRelevance(text: string): Promise<number | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendReply(value: unknown): ChannelOrchestratorSendReply {
  if (
    !isRecord(value) ||
    typeof value.commandId !== 'string' ||
    typeof value.revision !== 'number' ||
    typeof value.outcome !== 'string'
  )
    throw new Error('The computer returned an unreadable chat command reply.');
  return {
    commandId: value.commandId,
    revision: value.revision,
    outcome: value.outcome,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.entityId === 'string' ? { entityId: value.entityId } : {}),
    ...(typeof value.messageId === 'string'
      ? { messageId: value.messageId }
      : {}),
    ...(value.delivery === 'accepted' || value.delivery === 'queued'
      ? { delivery: value.delivery }
      : {}),
    ...(typeof value.worktreeId === 'string'
      ? { worktreeId: value.worktreeId }
      : {}),
  };
}

function carriesToolCall(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some(
    (part) => part.kind === 'tool_use' || part.kind === 'tool_result',
  );
}

export function replyAfter(
  messages: readonly RemoteControlChatMessage[],
  userMessageId: string,
): readonly RemoteControlChatMessage[] | null {
  const start = messages.findIndex(
    (message) => message.role === 'user' && message.messageId === userMessageId,
  );
  if (start < 0) return null;
  const reply: RemoteControlChatMessage[] = [];
  for (const message of messages.slice(start + 1)) {
    if (message.role === 'user' && message.continuesTurn !== true) break;
    if (
      message.role === 'assistant' ||
      (message.role === 'system' && carriesToolCall(message))
    )
      reply.push(message);
  }
  return reply;
}

export function watcherResultCandidates(
  following: readonly RemoteControlChatMessage[],
): readonly string[] {
  return following
    .filter(
      (message) =>
        message.role === 'user' &&
        message.continuesTurn !== true &&
        readChatWatcherFired(message) !== undefined,
    )
    .map((message) => message.messageId);
}

export function createChannelOrchestratorSession(
  transport: RemoteIpcTransport,
  route: ChannelOrchestratorRoute,
  takesAgentThreads = false,
): ChannelOrchestratorSession {
  const guarded = guardChannelTransport(transport, route.profile);
  const client: CanopyClient = createIpcCanopyClient(guarded, {
    capabilities: hostedCapabilities(),
    authorizedChannels: new Set(HOSTED_CONTROLLER_CHANNELS),
    openExternalUrl: () => undefined,
  });
  const readThrough = async (target: {
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<RemoteControlChatMessage[] | null> => {
    let messages: RemoteControlChatMessage[] = [];
    let before: RemoteControlChatHistoryRequest['before'] = null;
    for (let chunk = 0; chunk < MAX_REPLY_CHUNKS; chunk += 1) {
      const page: RemoteControlChatHistoryChunk = await client.query(
        'chat.history',
        {
          scope: 'app_advisor',
          workspaceLocalId: APP_ADVISOR_PROJECT_ID,
          worktreeLocalId: target.worktreeId,
          chatId: target.chatId,
          before,
        },
      );
      messages = [...page.messages, ...messages];
      if (replyAfter(messages, target.userMessageId) !== null) return messages;
      if (!page.nextCursor) return null;
      before = page.nextCursor;
    }
    return null;
  };
  return {
    takesAgentThreads,
    send: async (message) =>
      sendReply(
        await guarded.invoke(HOSTED_CHAT_COMMAND_CHANNEL, {
          schemaVersion: 1,
          commandId: message.commandId,
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: route.conversationsTarget,
          command: {
            type: 'chat.send_message',
            chatId: message.chatId,
            userMessageId: message.userMessageId,
            text: message.text,
            ...(message.turn === undefined ? {} : { turn: message.turn }),
            ...(message.thread === undefined ? {} : { thread: message.thread }),
          },
        }),
      ),
    turnStatus: async (target) => {
      const status = parseHostedSlackTurnStatus(
        await guarded.invoke(
          turnStatusChannelFor(route.profile.firstPartyClient),
          {
            chatId: target.chatId,
            userMessageId: target.userMessageId,
          },
        ),
      );
      if (status === null)
        throw new Error('The computer returned an unreadable turn status.');
      return status;
    },
    readReply: async (target) => {
      const messages = await readThrough(target);
      return messages === null
        ? null
        : replyAfter(messages, target.userMessageId);
    },
    scoreRelevance: async (text) => {
      const reply = parseHostedSlackRelevanceReply(
        await guarded.invoke(HOSTED_SLACK_RELEVANCE_CHANNEL, { text }),
      );
      if (reply === null)
        throw new Error('The computer returned an unreadable relevance score.');
      return reply.score;
    },
    readFollowing: async (target) => {
      const messages = await readThrough(target);
      if (messages === null) return null;
      const start = messages.findIndex(
        (message) =>
          message.role === 'user' && message.messageId === target.userMessageId,
      );
      return start < 0 ? null : messages.slice(start + 1);
    },
  };
}

function settledState(
  state: ChannelTurnStatus['state'],
): 'completed' | 'failed' | 'cancelled' | null {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
    ? state
    : null;
}

export interface ChannelWaitOptions {
  readonly deadline: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
}

export async function waitForOrchestratorReply(
  session: ChannelOrchestratorSession,
  target: { readonly chatId: string; readonly userMessageId: string },
  options: ChannelWaitOptions,
): Promise<ChannelOrchestratorWaitResult> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const status = await session.turnStatus(target);
    if (status.state === 'not_found') return { state: 'not_found' };
    if (status.state === 'waiting_on_user')
      return {
        state: 'waiting_on_user',
        ...(status.worktreeId === undefined
          ? {}
          : { worktreeId: status.worktreeId }),
      };
    const settled = settledState(status.state);
    if (settled !== null) {
      const worktreeId = status.worktreeId;
      if (worktreeId === undefined)
        return { state: 'unavailable', reason: 'no_entry' };
      const reply = await session.readReply({ worktreeId, ...target });
      if (reply === null)
        return { state: 'unavailable', reason: 'reply_not_found', worktreeId };
      return {
        state: settled,
        worktreeId,
        reply,
        ...(status.watchers === undefined ? {} : { watchers: status.watchers }),
      };
    }
    const remaining = options.deadline - now();
    if (remaining <= 0) return { state: 'timed_out', last: status.state };
    await sleep(
      Math.min(options.pollMs ?? CHANNEL_TURN_STATUS_POLL_MS, remaining),
    );
  }
}

export type ChannelSessionRefusal =
  | HostedPoolRefusalCode
  | 'host_offline'
  | 'host_unreachable'
  | 'host_unsupported';

export type ChannelSessionOpenResult =
  | {
      readonly ok: true;
      readonly session: ChannelOrchestratorSession;
      readonly release: () => void;
    }
  | { readonly ok: false; readonly code: ChannelSessionRefusal };

export interface ChannelSessionDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  pool(): Pick<HostedSessionPool, 'checkout'>;
}

export const DEFAULT_CHANNEL_SESSION_DEPS: ChannelSessionDeps = {
  loadUser: loadHostedAdmissionUser,
  pool: () => getHostedRemoteRuntime().pool,
};

export interface ChannelSessionTarget {
  readonly userId: number;
  readonly relayDeviceId: string;
  readonly online: boolean;
}

export async function openChannelOrchestratorSession(
  input: ChannelSessionTarget,
  route: ChannelOrchestratorRoute,
  deps: ChannelSessionDeps = DEFAULT_CHANNEL_SESSION_DEPS,
): Promise<ChannelSessionOpenResult> {
  if (!input.online) return { ok: false, code: 'host_offline' };
  const user = await deps.loadUser(input.userId);
  if (user === null) return { ok: false, code: 'personal_account_required' };
  let checkout;
  try {
    checkout = await deps
      .pool()
      .checkout(user, input.relayDeviceId, route.profile.firstPartyClient);
  } catch (error) {
    return {
      ok: false,
      code:
        error instanceof HostUnsupportedError
          ? 'host_unsupported'
          : 'host_unreachable',
    };
  }
  if (!checkout.ok) return { ok: false, code: checkout.code };
  return {
    ok: true,
    session: createChannelOrchestratorSession(
      checkout.transport,
      route,
      checkout.hostFeatures?.slackAgentThreads === true,
    ),
    release: checkout.release,
  };
}
