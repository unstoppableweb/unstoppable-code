// ---------------------------------------------------------------------------
// Slack's egress for the channel core (CAN-9003): the contract's calls mapped
// onto the Slack Web API seams the workers already inject
// (`SlackDispatchSlackApi`, `SlackReplySlackApi`). Each call is made exactly
// as the Slack workers made it before the core existed, so the Slack goldens
// pin this mapping too.
//
// No Prisma, Pub/Sub or Remote Control here: the credential (the bot token)
// arrives already read, and every answer is a typed result.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  ChannelCallResult,
  ChannelDispatchEgress,
  ChannelFindResult,
  ChannelReplyEgress,
} from '@/lib/messaging-channels/core/contract';
import type { SlackBotToken } from '@/lib/slack/bot-token';
import type { SlackDispatchSlackApi } from '@/lib/slack/dispatch';
import type { SlackReplySlackApi } from '@/lib/slack/reply';
import {
  isPermanentSlackEditError,
  isPermanentSlackError,
  isSlackAgentSessionUnavailable,
  isUnknownSlackDelivery,
  SLACK_AGENT_SESSION_ACTIVE,
  SLACK_AGENT_SESSION_PROCESSING,
  slackDispatchMetadata,
  type SlackApiResult,
  type SlackKeyedMessageResult,
} from '@/lib/slack/web-api';

/** The reaction a dispatched message gets while it waits for an answer. */
export const SLACK_PENDING_REACTION = 'eyes';
/** The reaction a stop command gets (CAN-7832). */
export const SLACK_STOP_REACTION = 'thumbsup';

function callResult(result: SlackApiResult): ChannelCallResult {
  if (result.ok) {
    return {
      ok: true,
      ref: typeof result.body.ts === 'string' ? result.body.ts : null,
    };
  }
  return result.retryAfterMs === undefined
    ? { ok: false, error: result.error }
    : { ok: false, error: result.error, retryAfterMs: result.retryAfterMs };
}

function findResult(result: SlackKeyedMessageResult): ChannelFindResult {
  if ('found' in result) {
    if (!result.found) return { found: false };
    return result.text === undefined
      ? { found: true, ref: result.ts }
      : { found: true, ref: result.ts, text: result.text };
  }
  return result;
}

/** A Slack `ts` for an epoch-milliseconds bound. */
export function slackTsOf(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(6);
}

/**
 * A post whose delivery is unknown: no answer, a refusal without an error
 * code (`unknown_error`), or one of the errors Slack documents as "it's
 * possible some aspect of the operation succeeded".
 */
export function isUnknownSlackReplyDelivery(error: string): boolean {
  return (
    isUnknownSlackDelivery(error) ||
    error === 'unknown_error' ||
    error === 'internal_error' ||
    error === 'fatal_error'
  );
}

/** The dispatch worker's Slack calls. */
export function slackDispatchEgress(
  slack: SlackDispatchSlackApi,
): ChannelDispatchEgress<SlackBotToken> {
  return {
    postPrivate: async (credential, target, text, surface) => {
      // Only the sender is in a DM, so a status there is an in-thread post.
      if (surface === 'dm') {
        return callResult(
          await slack.postMessage(credential.botToken, {
            channel: target.conversationId,
            threadTs: target.threadId,
            text,
          }),
        );
      }
      // An ephemeral goes in the thread only when the mention was in one.
      const threadTs =
        target.threadId !== target.messageId ? target.threadId : undefined;
      return callResult(
        await slack.postEphemeral(credential.botToken, {
          channel: target.conversationId,
          user: target.senderId,
          text,
          ...(threadTs === undefined ? {} : { threadTs }),
        }),
      );
    },
    postKeyed: async (credential, target, text, key) =>
      callResult(
        await slack.postMessage(credential.botToken, {
          channel: target.conversationId,
          threadTs: target.threadId,
          text,
          metadata: slackDispatchMetadata(key),
        }),
      ),
    findKeyed: (credential, target, key) =>
      slack.findBotMessageWithKey(credential.botToken, {
        channel: target.conversationId,
        threadTs: target.threadId,
        botUserId: credential.botUserId,
        key,
        oldest: target.messageId,
      }),
    mark: async (credential, target, mark) => {
      const result = await slack.addReaction(credential.botToken, {
        channel: target.conversationId,
        timestamp: target.messageId,
        name: mark === 'pending' ? SLACK_PENDING_REACTION : SLACK_STOP_REACTION,
      });
      // A redelivered stop finds its 👍 already there.
      if (
        mark === 'stopped' &&
        !result.ok &&
        result.error === 'already_reacted'
      ) {
        return { ok: true, ref: null };
      }
      return callResult(result);
    },
    setWorking: async (credential, target, title) =>
      callResult(
        await slack.setAgentSessionStatus(credential.botToken, {
          channel: target.conversationId,
          threadTs: target.threadId,
          status: SLACK_AGENT_SESSION_PROCESSING,
          ...(title === null ? {} : { title }),
        }),
      ),
    classifyFailure: (error) => {
      if (isUnknownSlackDelivery(error)) return 'unknown';
      if (isPermanentSlackError(error)) return 'permanent';
      return 'transient';
    },
    isWorkingUnavailable: isSlackAgentSessionUnavailable,
  };
}

/** The reply worker's Slack calls. */
export function slackReplyEgress(
  slack: SlackReplySlackApi,
): ChannelReplyEgress<SlackBotToken> {
  return {
    postKeyed: async (credential, target, text, key) =>
      callResult(
        await slack.postMessage(credential.botToken, {
          channel: target.conversationId,
          threadTs: target.threadId,
          text,
          metadata: slackDispatchMetadata(key),
        }),
      ),
    findPosted: async (credential, target, key, window) =>
      findResult(
        await slack.findKeyedBotMessage(credential.botToken, {
          channel: target.conversationId,
          threadTs: target.threadId,
          botUserId: credential.botUserId,
          key,
          oldest: slackTsOf(window.fromMs),
          latest: slackTsOf(window.toMs),
        }),
      ),
    editPosted: async (credential, target, ref, text) =>
      callResult(
        await slack.updateMessage(credential.botToken, {
          channel: target.conversationId,
          ts: ref,
          text,
        }),
      ),
    clearPending: async (credential, target) =>
      callResult(
        await slack.removeReaction(credential.botToken, {
          channel: target.conversationId,
          timestamp: target.messageId,
          name: SLACK_PENDING_REACTION,
        }),
      ),
    endWorking: async (credential, target) =>
      callResult(
        await slack.setAgentSessionStatus(credential.botToken, {
          channel: target.conversationId,
          threadTs: target.threadId,
          status: SLACK_AGENT_SESSION_ACTIVE,
        }),
      ),
    isUnknownDelivery: isUnknownSlackReplyDelivery,
    isPermanent: isPermanentSlackError,
    isPermanentEdit: isPermanentSlackEditError,
    isWorkingUnavailable: isSlackAgentSessionUnavailable,
  };
}
