// ---------------------------------------------------------------------------
// Slack's egress for the channel core (CAN-9003): the contract's calls mapped
// onto the Slack Web API seams the workers already inject
// (`SlackDispatchSlackApi`, `SlackReplySlackApi`). Each call is made exactly
// as the Slack workers made it before the core existed, so the Slack goldens
// pin this mapping too.
//
// No Prisma, Pub/Sub or Remote Control here: the credential (the bot token)
// arrives already read, and every answer is a typed result.
//
// Every visible post and card edit starts with its author's attribution line
// (CAN-9800, `slack/attribution.ts`), and a keyed read-back returns the body
// without it, read from the blocks rather than Slack's flattened text
// (CAN-10211), so an edit never doubles it.
// ---------------------------------------------------------------------------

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
      : {
          found: true,
          ref: result.ts,
          text: slackPostedBody(result.text, result.blocks),
        };
  }
  return result;
}

/** The owner a post speaks for, as the attribution resolver reads them. */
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

/** How a send finds the owner's line. */
type LineLookup = (
  owner: SlackAttributionOwner,
) => Promise<SlackAttribution | null>;

/** Slack's answers for blocks it won't take. */
function isBlocksRefusal(error: string): boolean {
  return error === 'invalid_blocks' || error === 'invalid_blocks_format';
}

/**
 * Sends one attributed post or edit, once. When Slack refuses its blocks,
 * the call fails (a transient failure the core retries) and the resolver
 * remembers why, so the next attempt sends what Slack can take:
 * - blocks with a picture: the picture is the likeliest cause (Slack can't
 *   fetch it), so later posts show the line without it;
 * - blocks without a picture: later posts go out as the plain body, as posts
 *   were before the line existed, for a while.
 * Never resending inside the call keeps a send within the core's read-back
 * timing.
 */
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
  attribution: SlackAttributionResolver,
): ChannelDispatchEgress<SlackBotToken> {
  // The greeting has no send window to protect, so it may look the owner up.
  const resolveLine: LineLookup = (owner) => attribution.resolve(owner);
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
  attribution: SlackAttributionResolver,
): ChannelReplyEgress<SlackBotToken> {
  // The binding resolves the owner before any post is reserved; a send only
  // reads the cache, so it never waits on Slack or the database.
  const peekLine: LineLookup = async (owner) => attribution.peek(owner);
  // A card edit is outside any post's send window, so it may look the owner
  // up and keeps the line even after the cache entry lapsed.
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
    // The edit sends the whole message again, line included: Slack keeps
    // old blocks only when an edit sends none.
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
            // An edit without blocks would keep the old ones.
            blocks: message.blocks ?? [],
          }),
      ),
    markPending: async (credential, target) => {
      const result = await slack.addReaction(credential.botToken, {
        channel: target.conversationId,
        timestamp: target.messageId,
        name: SLACK_PENDING_REACTION,
      });
      // A follow-up handed off before CAN-9846 has its 👀 already.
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
