import 'server-only';
import type { CanopyClient } from '@canopy/app-core';
import { createIpcCanopyClient } from '@canopy/ipc-canopy-client';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import {
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  HOSTED_SLACK_CONVERSATIONS_TARGET,
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  hostedInvocationAllowed,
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
import { loadHostedAdmissionUser } from './admission-user';
import {
  HOSTED_AUTHORIZED_CHANNELS,
  HostedChannelRefusedError,
  hostedCapabilities,
  type HostedChatCommandReply,
} from './hosted-tool-client';
import { getHostedRemoteRuntime } from './runtime';
import type { HostedPoolRefusalCode, HostedSessionPool } from './session-pool';

/**
 * The web's first-party Slack worker on a paired computer's Orchestrator
 * (CAN-7604). Its sessions carry a signed v2 delegation naming `slack`, are
 * pooled apart from the hosted MCP tools' sessions, and are held to the Slack
 * profile alone: one plain message to the Orchestrator, reads of the Slack
 * conversations entries' transcripts, and one message's turn status. The
 * computer refuses the message while its Slack gate is off, and refuses the
 * whole session when it predates the v2 delegation.
 */

const SLACK_PROFILE: HostedInvocationProfile = { firstPartyClient: 'slack' };

/** Transcript chunks read back to find the message a reply follows. */
const MAX_REPLY_CHUNKS = 20;

/** How often a wait reads the turn status, at most. */
export const SLACK_TURN_STATUS_POLL_MS = 2_000;

function allowed(channel: string, args: readonly unknown[]): boolean {
  return (
    HOSTED_AUTHORIZED_CHANNELS.has(channel) &&
    hostedInvocationAllowed(channel, args, SLACK_PROFILE)
  );
}

/**
 * Holds a Slack session's transport to the Slack profile before anything
 * reaches the wire. The computer enforces the same profile.
 */
export function guardSlackTransport(
  transport: RemoteIpcTransport,
): RemoteIpcTransport {
  return {
    invoke(channel, ...args) {
      if (!allowed(channel, args))
        return Promise.reject(new HostedChannelRefusedError(channel));
      return transport.invoke(channel, ...args);
    },
    send(channel) {
      // Every Slack call reads its reply; nothing is fire and forget.
      throw new HostedChannelRefusedError(channel);
    },
    on(channel, listener) {
      if (!HOSTED_AUTHORIZED_CHANNELS.has(channel))
        throw new HostedChannelRefusedError(channel);
      return transport.on(channel, listener);
    },
  };
}

/** A message to the Orchestrator, keyed by the Slack thread, sender and event. */
export interface SlackOrchestratorMessage {
  /** One per attempt; a retry may reuse it or take a new one. */
  readonly commandId: string;
  /**
   * The sender's tab for the thread, derived from the Slack workspace,
   * channel, root thread and the sender's Slack user ID.
   */
  readonly chatId: string;
  /** The Slack event's message; a resend never starts a second turn. */
  readonly userMessageId: string;
  readonly text: string;
}

export interface SlackOrchestratorSendReply extends HostedChatCommandReply {
  /** The Work Entry the tab is in, for reading its transcript. */
  readonly worktreeId?: string;
}

export type SlackOrchestratorWaitResult =
  | {
      readonly state: 'completed' | 'failed' | 'cancelled';
      readonly worktreeId: string;
      /** The turn's assistant messages, after the Slack message only. */
      readonly reply: readonly RemoteControlChatMessage[];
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
      readonly last: HostedSlackTurnStatus['state'];
    };

export interface SlackOrchestratorSession {
  send(message: SlackOrchestratorMessage): Promise<SlackOrchestratorSendReply>;
  turnStatus(target: {
    readonly chatId: string;
    readonly userMessageId: string;
  }): Promise<HostedSlackTurnStatus>;
  /**
   * The assistant messages after `userMessageId`, up to the next prompt, or
   * null when the history read holds no such message.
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendReply(value: unknown): SlackOrchestratorSendReply {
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

/** The assistant messages after `userMessageId`, up to the next prompt. */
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
    // Timer and other system rows sit between a prompt and its reply.
    if (message.role === 'assistant') reply.push(message);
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

/** The Slack calls over one guarded session transport. */
export function createSlackOrchestratorSession(
  transport: RemoteIpcTransport,
): SlackOrchestratorSession {
  const guarded = guardSlackTransport(transport);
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
          worktreeId: HOSTED_SLACK_CONVERSATIONS_TARGET,
          command: {
            type: 'chat.send_message',
            chatId: message.chatId,
            userMessageId: message.userMessageId,
            text: message.text,
          },
        }),
      ),
    turnStatus: async (target) => {
      const status = parseHostedSlackTurnStatus(
        await guarded.invoke(HOSTED_SLACK_TURN_STATUS_CHANNEL, {
          chatId: target.chatId,
          userMessageId: target.userMessageId,
        }),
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
  state: HostedSlackTurnStatus['state'],
): 'completed' | 'failed' | 'cancelled' | null {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
    ? state
    : null;
}

export interface SlackWaitOptions {
  /** Epoch milliseconds the wait gives up at. */
  readonly deadline: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
}

/**
 * Waits for the turn a Slack message started and returns its reply: never an
 * earlier turn's (the reply follows our own message ID) and never an empty
 * running one (only a settled turn is read). Returns at once when the
 * Orchestrator waits on the person, who answers on their computer.
 */
export async function waitForOrchestratorReply(
  session: SlackOrchestratorSession,
  target: { readonly chatId: string; readonly userMessageId: string },
  options: SlackWaitOptions,
): Promise<SlackOrchestratorWaitResult> {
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
      return { state: settled, worktreeId, reply };
    }
    const remaining = options.deadline - now();
    if (remaining <= 0) return { state: 'timed_out', last: status.state };
    await sleep(
      Math.min(options.pollMs ?? SLACK_TURN_STATUS_POLL_MS, remaining),
    );
  }
}

export type SlackSessionRefusal =
  | HostedPoolRefusalCode
  | 'host_offline'
  | 'host_unreachable'
  /**
   * The computer answered but its protocol or features don't match. A
   * computer that predates Slack requests never gets this far: it refuses
   * the v2 delegation during the handshake, which reads as
   * `host_unreachable`.
   */
  | 'host_unsupported';

export type SlackSessionOpenResult =
  | {
      readonly ok: true;
      readonly session: SlackOrchestratorSession;
      readonly release: () => void;
    }
  | { readonly ok: false; readonly code: SlackSessionRefusal };

export interface SlackSessionDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  pool(): Pick<HostedSessionPool, 'checkout'>;
}

const DEFAULT_DEPS: SlackSessionDeps = {
  loadUser: loadHostedAdmissionUser,
  pool: () => getHostedRemoteRuntime().pool,
};

/**
 * Opens the Slack worker's session to one paired computer. A computer that
 * predates the v2 delegation refuses the handshake, which reads as
 * `host_unreachable`: the worker reports it as a computer that can't take
 * Slack requests yet. The caller releases the session when it is done.
 */
export async function openSlackOrchestratorSession(
  input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  },
  deps: SlackSessionDeps = DEFAULT_DEPS,
): Promise<SlackSessionOpenResult> {
  if (!input.online) return { ok: false, code: 'host_offline' };
  const user = await deps.loadUser(input.userId);
  if (user === null) return { ok: false, code: 'personal_account_required' };
  let checkout;
  try {
    checkout = await deps
      .pool()
      .checkout(user, input.relayDeviceId, SLACK_PROFILE.firstPartyClient);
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
    session: createSlackOrchestratorSession(checkout.transport),
    release: checkout.release,
  };
}
