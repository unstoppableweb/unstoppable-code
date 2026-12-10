// ---------------------------------------------------------------------------
// A messaging channel's session to a paired computer's Orchestrator
// (CAN-7604, moved into the channel core by CAN-9003).
//
// The web's first-party channel worker reaches the Orchestrator over a hosted
// Remote Control session whose signed v2 delegation names the channel's
// first-party client. Sessions are pooled apart from the hosted MCP tools'
// sessions, and held to the channel's reviewed profile alone: one plain
// message to the Orchestrator, reads of the channel's conversations entries'
// transcripts, and one message's turn status. The computer enforces the same
// profile, refuses the message while its channel gate is off, and refuses the
// whole session when it predates the v2 delegation.
//
// The route (profile and conversations target) is the channel's, from its
// protocol definition (`channelOrchestratorRoute`, CAN-9004). Slack reads its
// turn status by the Slack name every Slack desktop serves; every later
// channel reads it by the neutral name, which its profile alone admits: a
// computer that accepted that channel's delegation knows the channel.
// ---------------------------------------------------------------------------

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

/** A channel's reviewed route to the Orchestrator. */
export interface ChannelOrchestratorRoute {
  /** The first-party client the delegation and the call profile name. */
  readonly profile: {
    readonly firstPartyClient: HostedMessagingFirstPartyClient;
  };
  /** The reserved work entry the channel's tabs live in. */
  readonly conversationsTarget: string;
}

/** A first-party channel's reviewed route, from its protocol definition. */
export function channelOrchestratorRoute(
  client: HostedMessagingFirstPartyClient,
): ChannelOrchestratorRoute {
  return {
    profile: { firstPartyClient: client },
    conversationsTarget: MESSAGING_CHANNELS[client].conversationsTarget,
  };
}

/**
 * The turn status name a channel's session reads: Slack's own, which every
 * Slack desktop serves, or the neutral one, the only name a later channel's
 * profile admits.
 */
function turnStatusChannelFor(client: HostedMessagingFirstPartyClient): string {
  return client === 'slack'
    ? HOSTED_SLACK_TURN_STATUS_CHANNEL
    : HOSTED_MESSAGING_TURN_STATUS_CHANNEL;
}

/** The turn status a channel's session reads. */
export type ChannelTurnStatus = HostedSlackTurnStatus;

/** Transcript chunks read back to find the message a reply follows. */
const MAX_REPLY_CHUNKS = 20;

/** How often a wait reads the turn status, at most. */
export const CHANNEL_TURN_STATUS_POLL_MS = 2_000;

/**
 * Holds a channel session's transport to the channel's profile before
 * anything reaches the wire. The computer enforces the same profile.
 */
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
      // Every channel call reads its reply; nothing is fire and forget.
      throw new HostedChannelRefusedError(channel);
    },
    on(channel, listener) {
      if (!HOSTED_AUTHORIZED_CHANNELS.has(channel))
        throw new HostedChannelRefusedError(channel);
      return transport.on(channel, listener);
    },
  };
}

/** A message to the Orchestrator, keyed by the conversation, sender and event. */
export interface ChannelOrchestratorMessage {
  /** One per attempt; a retry may reuse it or take a new one. */
  readonly commandId: string;
  /** The sender's tab for the conversation, derived from its address. */
  readonly chatId: string;
  /** The app message's id; a resend never starts a second turn. */
  readonly userMessageId: string;
  readonly text: string;
  /**
   * An ambient turn (CAN-9801): the computer runs it restricted, or refuses
   * it. Only Slack's profile admits it.
   */
  readonly turn?: typeof HOSTED_SLACK_AMBIENT_TURN;
}

export interface ChannelOrchestratorSendReply extends HostedChatCommandReply {
  /** The Work Entry the tab is in, for reading its transcript. */
  readonly worktreeId?: string;
}

export type ChannelOrchestratorWaitResult =
  | {
      readonly state: 'completed' | 'failed' | 'cancelled';
      readonly worktreeId: string;
      /**
       * The turn's messages after the app message only: its assistant
       * messages and the system rows that carry tool calls (Codex persists
       * its tool calls as system rows).
       */
      readonly reply: readonly RemoteControlChatMessage[];
      /** The tab's watcher facts, when the computer reports them. */
      readonly watchers?: ChannelTurnStatus['watchers'];
    }
  /** The Orchestrator asked the person something on their computer. */
  | { readonly state: 'waiting_on_user'; readonly worktreeId?: string }
  | { readonly state: 'not_found' }
  /**
   * The turn settled but its reply can't be read: the computer named no
   * entry, or the thread's history no longer holds the message.
   */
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
  send(
    message: ChannelOrchestratorMessage,
  ): Promise<ChannelOrchestratorSendReply>;
  turnStatus(target: {
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<ChannelTurnStatus>;
  /**
   * The reply messages after `userMessageId` (see `replyAfter`), up to the
   * next prompt, or null when the history read holds no such message.
   */
  readReply(target: {
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<readonly RemoteControlChatMessage[] | null>;
  /**
   * Every message after `userMessageId`, oldest first, or null when the
   * history read holds no such message.
   */
  readFollowing(target: {
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<readonly RemoteControlChatMessage[] | null>;
  /**
   * How relevant an untagged post is to the computer's owner (CAN-9803), 0
   * to 100, or null when it can't score. Only Slack's profile admits it; a
   * computer that predates it refuses the call, which rejects.
   */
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

/** Whether a system row carries a tool call or its result. */
function carriesToolCall(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some(
    (part) => part.kind === 'tool_use' || part.kind === 'tool_result',
  );
}

/**
 * The reply messages after `userMessageId`, up to the next prompt: the
 * assistant messages, plus the system rows that carry a tool call or its
 * result. Codex persists its tool calls as `system` rows, so a reply read
 * without them can never show a DispatchAction handoff. Callers that want
 * the answer text filter to assistant messages themselves.
 */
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
    // Timer and other system rows sit between a prompt and its reply; only
    // tool-call system rows belong to it.
    if (
      message.role === 'assistant' ||
      (message.role === 'system' && carriesToolCall(message))
    )
      reply.push(message);
  }
  return reply;
}

/**
 * The prompts a fired watcher posted to the tab after `userMessageId`'s
 * turn, oldest first: the turns that may carry the result an acknowledgment
 * promised. Prompts the person sent are skipped, not stops: a "thanks" in
 * the thread between the acknowledgment and the result is its own turn.
 */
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

/** The channel calls over one guarded session transport. */
export function createChannelOrchestratorSession(
  transport: RemoteIpcTransport,
  route: ChannelOrchestratorRoute,
): ChannelOrchestratorSession {
  const guarded = guardChannelTransport(transport, route.profile);
  const client: CanopyClient = createIpcCanopyClient(guarded, {
    capabilities: hostedCapabilities(),
    authorizedChannels: new Set(HOSTED_CONTROLLER_CHANNELS),
    openExternalUrl: () => undefined,
  });
  /**
   * The tab's history from `userMessageId` on, oldest first: newest chunk
   * first, older chunks prepended until the prompt shows. Null when the
   * history holds no such prompt within the chunk cap.
   */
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
  /** Epoch milliseconds the wait gives up at. */
  readonly deadline: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
}

/**
 * Waits for the turn an app message started and returns its reply: never an
 * earlier turn's (the reply follows our own message ID) and never an empty
 * running one (only a settled turn is read). Returns at once when the
 * Orchestrator waits on the person, who answers on their computer.
 */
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
  /**
   * The computer answered but its protocol or features don't match. That
   * includes a v2 desktop released before CAN-9004 opening a later channel's
   * session: it refuses the delegation's unknown client at the handshake,
   * which `olderComputerRefusal` reads as unsupported ("update your app"). A
   * computer that predates the v2 delegation itself reads as
   * `host_unreachable`.
   */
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

/** Who the session is for: the linked account and its computer. */
export interface ChannelSessionTarget {
  readonly userId: number;
  readonly relayDeviceId: string;
  readonly online: boolean;
}

/**
 * Opens a channel worker's session to one paired computer. A v2 desktop
 * released before CAN-9004 refuses a later channel's client at the
 * handshake, which reads as `host_unsupported`, so the worker tells the
 * sender to update the app. A computer that predates the v2 delegation
 * refuses every handshake, which reads as `host_unreachable`. The caller
 * releases the session when done.
 */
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
    session: createChannelOrchestratorSession(checkout.transport, route),
    release: checkout.release,
  };
}
