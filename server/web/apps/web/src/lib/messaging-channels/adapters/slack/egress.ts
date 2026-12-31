import 'server-only';
import type {
  ChannelCallResult,
  ChannelDispatchEgress,
  ChannelFindResult,
  ChannelPostAuthor,
  ChannelReplyEgress,
  ChannelReplyTarget,
} from '@/lib/messaging-channels/core/contract';
import {
  slackAttributedMessage,
  slackPostedBody,
  type SlackAttributedMessage,
  type SlackAttribution,
  type SlackAttributionOwner,
  type SlackAttributionResolver,
} from '@/lib/slack/attribution';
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

export const SLACK_PENDING_REACTION = 'eyes';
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
      : {
          found: true,
          ref: result.ts,
          text: slackPostedBody(result.text, result.blocks),
        };
  }
  return result;
}

export function slackAttributionOwner(
  credential: SlackBotToken,
  target: Pick<ChannelReplyTarget, 'senderId'>,
  author: ChannelPostAuthor,
): SlackAttributionOwner {
  return {
    botToken: credential.botToken,
    botUserId: credential.botUserId,
    slackUserId: target.senderId,
    userId: author.userId,
    agent: author.agent,
  };
}

type LineLookup = (
  owner: SlackAttributionOwner,
) => Promise<SlackAttribution | null>;

function isBlocksRefusal(error: string): boolean {
  return error === 'invalid_blocks' || error === 'invalid_blocks_format';
}

async function sendAttributed(
  attribution: SlackAttributionResolver,
  lookUp: LineLookup,
  owner: SlackAttributionOwner,
  body: string,
  send: (message: SlackAttributedMessage) => Promise<SlackApiResult>,
): Promise<ChannelCallResult> {
  const line = await lookUp(owner);
  const message = attribution.blocksRefused(owner)
    ? { text: body }
    : slackAttributedMessage(line, body);
  const result = await send(message);
  if (
    !result.ok &&
    isBlocksRefusal(result.error) &&
    message.blocks !== undefined
  ) {
    if (line !== null && line.imageUrl !== null) {
      attribution.forgetImage(owner, line.imageUrl);
    } else {
      attribution.refuseBlocks(owner);
    }
  }
  return callResult(result);
}

export function slackTsOf(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(6);
}

export function isUnknownSlackReplyDelivery(error: string): boolean {
  return (
    isUnknownSlackDelivery(error) ||
    error === 'unknown_error' ||
    error === 'internal_error' ||
    error === 'fatal_error'
  );
}

export function slackDispatchEgress(
  slack: SlackDispatchSlackApi,
  attribution: SlackAttributionResolver,
): ChannelDispatchEgress<SlackBotToken> {
  const resolveLine: LineLookup = (owner) => attribution.resolve(owner);
  return {
    postPrivate: async (credential, target, text, surface) => {
      if (surface === 'dm') {
        return callResult(
          await slack.postMessage(credential.botToken, {
            channel: target.conversationId,
            threadTs: target.threadId,
            text,
          }),
        );
      }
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
    postKeyed: (credential, target, text, key, author) =>
      sendAttributed(
        attribution,
        resolveLine,
        slackAttributionOwner(credential, target, author),
        text,
        (message) =>
          slack.postMessage(credential.botToken, {
            channel: target.conversationId,
            threadTs: target.threadId,
            text: message.text,
            blocks: message.blocks,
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

export function slackReplyEgress(
  slack: SlackReplySlackApi,
  attribution: SlackAttributionResolver,
): ChannelReplyEgress<SlackBotToken> {
  const peekLine: LineLookup = async (owner) => attribution.peek(owner);
  const resolveLine: LineLookup = (owner) => attribution.resolve(owner);
  return {
    postKeyed: (credential, target, text, key, author) =>
      sendAttributed(
        attribution,
        peekLine,
        slackAttributionOwner(credential, target, author),
        text,
        (message) =>
          slack.postMessage(credential.botToken, {
            channel: target.conversationId,
            threadTs: target.threadId,
            text: message.text,
            blocks: message.blocks,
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
    editPosted: (credential, target, ref, text, author) =>
      sendAttributed(
        attribution,
        resolveLine,
        slackAttributionOwner(credential, target, author),
        text,
        (message) =>
          slack.updateMessage(credential.botToken, {
            channel: target.conversationId,
            ts: ref,
            text: message.text,
            blocks: message.blocks ?? [],
          }),
      ),
    markPending: async (credential, target) => {
      const result = await slack.addReaction(credential.botToken, {
        channel: target.conversationId,
        timestamp: target.messageId,
        name: SLACK_PENDING_REACTION,
      });
      if (!result.ok && result.error === 'already_reacted') {
        return { ok: true, ref: null };
      }
      return callResult(result);
    },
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
