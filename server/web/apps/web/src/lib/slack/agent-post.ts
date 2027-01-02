import 'server-only';
import { createHash } from 'node:crypto';
import {
  SLACK_MESSAGE_SEND_ERROR_CODES as CODES,
  SLACK_MESSAGE_THREAD_TS_PATTERN,
  type SlackMessageAgent,
  type SlackMessageSendErrorCode,
  type SlackMessageSendParams,
  type SlackMessageWorkspace,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import {
  isUnknownSlackReplyDelivery,
  slackTsOf,
} from '@/lib/messaging-channels/adapters/slack/egress';
import type { ChannelPostAgent } from '@/lib/messaging-channels/core/contract';
import { createSharedArtifactRateLimiter } from '@/lib/shared-artifacts/rate-limit';
import {
  claimSlackAgentPost,
  readSlackAgentPost,
  reclaimSlackAgentPost,
  settleSlackAgentPost,
  SLACK_AGENT_POST_LEASE_MS,
  type SlackAgentPost,
} from './agent-post-store';
import { slackAgentPostBody } from './agent-post-text';
import { slackAttributedMessage, type SlackAttribution } from './attribution';
import { slackAttributionResolver } from './attribution-composition';
import { getSlackBotToken, type SlackBotToken } from './bot-token';
import { slackChannelMembersAmong } from './channel-members';
import { slackRealm, slackRealmParts } from './channel-tables/keys';
import { readActiveChannelSlackLinks } from './channel-tables/links';
import { CHANNEL_SLACK_MEMBER_STORE } from './channel-tables/member-store';
import { readSlackForwardedTeamIds, readSlackLinkConfig } from './config';
import { evaluateSlackLink, type SlackLinkForEvaluation } from './link/resolve';
import { hasSlackMembershipScopes, SLACK_CUSTOMIZE_SCOPE } from './scopes';
import {
  conversationInfo,
  conversationMembers,
  findKeyedBotMessage,
  joinedConversations,
  postMessage,
  publicChannels,
  slackDispatchMetadata,
  userInfo,
  type SlackApiResult,
} from './web-api';

const log = loggerFor('slack/agent-post');

const JOINED_PAGE = { limit: 200, maxPages: 10 };
const PUBLIC_PAGE = { limit: 1_000, maxPages: 5 };
const ATTEMPTS_PER_MINUTE = 30;
const LOOKUP_SKEW_MS = 60_000;
const SLACK_RATE_LIMIT_DEFAULT_MS = 30_000;

export type SlackAgentPostOutcome =
  | {
      readonly kind: 'sent';
      readonly workspaceId: string;
      readonly channelId: string;
      readonly messageTs: string;
      readonly threadTs: string;
      readonly replayed: boolean;
    }
  | {
      readonly kind: 'refused';
      readonly code: SlackMessageSendErrorCode;
      readonly retryAfterMs?: number;
      readonly workspaces?: readonly SlackMessageWorkspace[];
    }
  | { readonly kind: 'unavailable'; readonly retryAfterMs?: number };

type Failure = Exclude<SlackAgentPostOutcome, { kind: 'sent' }>;

type Step<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: Failure };

export interface SlackAgentPostAuthor {
  readonly id: number;
  readonly name: string;
}

function refused(
  code: SlackMessageSendErrorCode,
  extra: Partial<Omit<Extract<Failure, { kind: 'refused' }>, 'kind'>> = {},
): { readonly ok: false; readonly failure: Failure } {
  return { ok: false, failure: { kind: 'refused', code, ...extra } };
}

function unavailable(retryAfterMs?: number): {
  readonly ok: false;
  readonly failure: Failure;
} {
  return {
    ok: false,
    failure: {
      kind: 'unavailable',
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function slackFailure(
  result: Extract<SlackApiResult, { ok: false }>,
): Exclude<Step<never>, { ok: true }> {
  switch (result.error) {
    case 'ratelimited':
      return refused(CODES.rateLimited, {
        retryAfterMs: result.retryAfterMs ?? SLACK_RATE_LIMIT_DEFAULT_MS,
      });
    case 'channel_not_found':
      return refused(CODES.channelUnavailable);
    case 'not_in_channel':
      return refused(CODES.appNotInChannel);
    case 'is_archived':
      return refused(CODES.channelArchived);
    case 'thread_not_found':
    case 'message_not_found':
    case 'cannot_reply_to_message':
      return refused(CODES.threadNotFound);
    case 'missing_scope':
      return refused(CODES.reinstallRequired);
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
    case 'account_inactive':
      return refused(CODES.notInstalled);
    default:
      return unavailable();
  }
}

function workspaceOf(link: SlackLinkForEvaluation): SlackMessageWorkspace {
  return {
    id: link.slackInstallTeamId,
    name: link.slackTeamName.slice(0, 120),
  };
}

function chooseLink(
  links: readonly SlackLinkForEvaluation[],
  named: string | undefined,
): Step<SlackLinkForEvaluation> {
  const [first, ...others] = links;
  if (first === undefined) return refused(CODES.notLinked);
  if (named === undefined && others.length === 0)
    return { ok: true, value: first };
  const wanted = named?.toLowerCase();
  const matches = links.filter(
    (link) =>
      link.slackInstallTeamId.toLowerCase() === wanted ||
      link.slackTeamName.trim().toLowerCase() === wanted,
  );
  const [match, ...ambiguous] = matches;
  if (match !== undefined && ambiguous.length === 0)
    return { ok: true, value: match };
  const code =
    wanted === undefined || matches.length > 1
      ? CODES.workspaceRequired
      : CODES.workspaceUnknown;
  return refused(code, { workspaces: links.slice(0, 50).map(workspaceOf) });
}

async function resolveLink(
  userId: number,
  named: string | undefined,
): Promise<
  Step<{ readonly link: SlackLinkForEvaluation; readonly bot: SlackBotToken }>
> {
  const config = readSlackLinkConfig();
  if (config === null) return refused(CODES.notInstalled);
  const links = (await readActiveChannelSlackLinks(userId)).filter(
    (link) => link.slackAppId === config.appId,
  );
  const chosen = chooseLink(links, named);
  if (!chosen.ok) return chosen;
  const link = chosen.value;
  if (readSlackForwardedTeamIds().has(link.slackInstallTeamId))
    return refused(CODES.workspaceElsewhere);
  const evaluation = await evaluateSlackLink(link);
  if (!evaluation.ok)
    return refused(
      evaluation.reason === 'connection_paused'
        ? CODES.connectionPaused
        : CODES.connectionEnded,
    );
  const bot = await getSlackBotToken(link.slackInstallTeamId, link.slackAppId);
  if (bot === null) return refused(CODES.notInstalled);
  if (!hasSlackMembershipScopes(bot.scopes))
    return refused(CODES.reinstallRequired);
  return { ok: true, value: { link, bot } };
}

interface SlackPostChannel {
  readonly id: string;
  readonly isPrivate: boolean;
  readonly isArchived: boolean;
  readonly appIsMember: boolean;
}

const CHANNEL_ID = /^[CG][A-Z0-9]{6,30}$/;
const CHANNEL_LINK = /^<#([CG][A-Z0-9]{6,30})(?:\|[^>]*)?>$/;
const PERSON_OR_DM = /^(?:@|<@|[DUW][A-Z0-9]{6,30}$)/;

function channelOf(value: unknown): SlackPostChannel | 'direct_message' | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  if (value.is_im === true || value.is_mpim === true) return 'direct_message';
  return {
    id: value.id,
    isPrivate: value.is_private !== false,
    isArchived: value.is_archived === true,
    appIsMember: value.is_member === true,
  };
}

async function channelById(
  bot: SlackBotToken,
  id: string,
): Promise<Step<SlackPostChannel>> {
  const result = await conversationInfo(bot.botToken, id);
  if (!result.ok) return slackFailure(result);
  const channel = channelOf(result.body.channel);
  if (channel === 'direct_message') return refused(CODES.directMessage);
  if (channel === null) return unavailable();
  return { ok: true, value: channel };
}

async function namedChannelIn(
  list: typeof joinedConversations,
  { limit, maxPages }: typeof JOINED_PAGE,
  bot: SlackBotToken,
  name: string,
): Promise<Step<SlackPostChannel | null>> {
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await list(bot.botToken, {
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!result.ok) return slackFailure(result);
    const { channels, response_metadata: metadata } = result.body;
    const found = (Array.isArray(channels) ? channels : []).find(
      (each) => isRecord(each) && each.name === name,
    );
    const channel = channelOf(found);
    if (channel !== null && channel !== 'direct_message')
      return { ok: true, value: channel };
    const next = isRecord(metadata) ? metadata.next_cursor : undefined;
    if (typeof next !== 'string' || next === '') break;
    cursor = next;
  }
  return { ok: true, value: null };
}

async function channelByName(
  bot: SlackBotToken,
  name: string,
): Promise<Step<SlackPostChannel>> {
  const joined = await namedChannelIn(
    joinedConversations,
    JOINED_PAGE,
    bot,
    name,
  );
  if (!joined.ok) return joined;
  if (joined.value !== null)
    return { ok: true, value: { ...joined.value, appIsMember: true } };
  const listed = await namedChannelIn(publicChannels, PUBLIC_PAGE, bot, name);
  if (!listed.ok) return listed;
  return listed.value === null
    ? refused(CODES.channelUnavailable)
    : { ok: true, value: { ...listed.value, appIsMember: false } };
}

async function isFullMember(
  bot: SlackBotToken,
  slackUserId: string,
): Promise<Step<boolean>> {
  const result = await userInfo(bot.botToken, slackUserId);
  if (!result.ok)
    return result.error === 'user_not_found' ||
      result.error === 'user_not_visible'
      ? { ok: true, value: false }
      : slackFailure(result);
  const { user } = result.body;
  return {
    ok: true,
    value:
      isRecord(user) &&
      user.deleted !== true &&
      user.is_stranger !== true &&
      user.is_restricted === false &&
      user.is_ultra_restricted === false,
  };
}

async function isInChannel(
  link: SlackLinkForEvaluation,
  bot: SlackBotToken,
  channelId: string,
): Promise<Step<boolean>> {
  const found = await slackChannelMembersAmong(
    {
      members: CHANNEL_SLACK_MEMBER_STORE,
      conversationMembers,
      now: () => Date.now(),
    },
    { teamId: link.slackInstallTeamId, appId: link.slackAppId, channelId },
    bot.botToken,
    [link.slackUserId],
  );
  if (!found.ok) {
    log.warn('slack.agent_post.members_unavailable', {
      failure: found.failure,
    });
    return unavailable();
  }
  return { ok: true, value: found.members.has(link.slackUserId) };
}

async function resolveChannel(
  link: SlackLinkForEvaluation,
  bot: SlackBotToken,
  asked: string,
): Promise<Step<SlackPostChannel>> {
  if (PERSON_OR_DM.test(asked)) return refused(CODES.directMessage);
  const id = CHANNEL_LINK.exec(asked)?.[1] ?? asked;
  const found = CHANNEL_ID.test(id)
    ? await channelById(bot, id)
    : await channelByName(bot, asked.replace(/^#/, '').toLowerCase());
  if (!found.ok) return found;
  const channel = found.value;
  if (!channel.isPrivate) {
    const full = await isFullMember(bot, link.slackUserId);
    if (!full.ok) return full;
    if (!full.value && !channel.appIsMember)
      return refused(CODES.channelUnavailable);
    if (full.value) return postable(channel);
  }
  if (!channel.appIsMember) return refused(CODES.channelUnavailable);
  const member = await isInChannel(link, bot, channel.id);
  if (!member.ok) return member;
  return member.value ? postable(channel) : refused(CODES.channelUnavailable);
}

function postable(channel: SlackPostChannel): Step<SlackPostChannel> {
  if (channel.isArchived) return refused(CODES.channelArchived);
  if (!channel.appIsMember) return refused(CODES.appNotInChannel);
  return { ok: true, value: channel };
}

function postAgentOf(agent: SlackMessageAgent): ChannelPostAgent {
  return agent.kind === 'agent'
    ? { kind: 'orchestrator' }
    : {
        kind: 'bot',
        name: agent.name,
        ...(agent.imageUrl === undefined ? {} : { imageUrl: agent.imageUrl }),
      };
}

type PostedMessage = { readonly ts: string; readonly threadTs: string };

type PostResult =
  | { readonly kind: 'posted'; readonly message: PostedMessage }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'failed'; readonly failure: Failure };

const POST_MAX_TRIES = 3;

async function post(
  bot: SlackBotToken,
  target: { readonly channel: string; readonly threadTs: string | null },
  line: SlackAttribution,
  body: string,
  key: string,
): Promise<PostResult> {
  let customize = bot.scopes.includes(SLACK_CUSTOMIZE_SCOPE);
  let withBlocks = true;
  let result: SlackApiResult = { ok: false, error: 'request_failed' };
  for (let tried = 0; tried < POST_MAX_TRIES; tried += 1) {
    const { text, blocks } = slackAttributedMessage(
      customize ? null : line,
      body,
    );
    result = await postMessage(bot.botToken, {
      channel: target.channel,
      text,
      ...(target.threadTs === null ? {} : { threadTs: target.threadTs }),
      ...(withBlocks && blocks !== undefined ? { blocks } : {}),
      ...(customize
        ? {
            username: line.name,
            ...(line.imageUrl === null ? {} : { iconUrl: line.imageUrl }),
          }
        : {}),
      metadata: slackDispatchMetadata(key),
    });
    if (result.ok) break;
    if (customize && result.error === 'missing_scope') customize = false;
    else if (withBlocks && result.error.startsWith('invalid_blocks'))
      withBlocks = false;
    else break;
  }
  if (result.ok) {
    const { ts, message } = result.body;
    if (typeof ts !== 'string' || !SLACK_MESSAGE_THREAD_TS_PATTERN.test(ts))
      return { kind: 'unknown' };
    const root = isRecord(message) ? message.thread_ts : undefined;
    return {
      kind: 'posted',
      message: {
        ts,
        threadTs: typeof root === 'string' ? root : (target.threadTs ?? ts),
      },
    };
  }
  if (isUnknownSlackDelivery(result.error)) return { kind: 'unknown' };
  log.warn('slack.agent_post.refused', { slackError: result.error });
  const { failure } = slackFailure(result);
  return {
    kind: 'failed',
    failure:
      failure.kind === 'unavailable'
        ? { kind: 'refused', code: CODES.postRefused }
        : failure,
  };
}

function isUnknownSlackDelivery(error: string): boolean {
  return (
    isUnknownSlackReplyDelivery(error) ||
    error === 'service_unavailable' ||
    error === 'request_timeout'
  );
}

async function findPosted(
  link: SlackLinkForEvaluation,
  bot: SlackBotToken,
  row: SlackAgentPost,
): Promise<PostedMessage | 'absent' | 'unknown'> {
  const found = await findKeyedBotMessage(bot.botToken, {
    channel: row.conversationId,
    ...(row.threadId === null ? {} : { threadTs: row.threadId }),
    botUserId: bot.botUserId,
    appId: link.slackAppId,
    key: row.externalId,
    oldest: slackTsOf(row.createdAt.getTime() - LOOKUP_SKEW_MS),
    latest: slackTsOf(row.sendStartedAt.getTime() + LOOKUP_SKEW_MS),
  });
  if (!('found' in found)) return 'unknown';
  if (!found.found) return 'absent';
  return found.ts === null
    ? 'unknown'
    : { ts: found.ts, threadTs: row.threadId ?? found.ts };
}

function sentOutcome(
  row: Pick<SlackAgentPost, 'realm' | 'conversationId'>,
  message: PostedMessage,
  replayed: boolean,
): SlackAgentPostOutcome {
  return {
    kind: 'sent',
    workspaceId: slackRealmParts(row.realm)?.teamId ?? '',
    channelId: row.conversationId,
    messageTs: message.ts,
    threadTs: message.threadTs,
    replayed,
  };
}

function storedOutcome(row: SlackAgentPost): SlackAgentPostOutcome {
  return row.messageId === null
    ? { kind: 'unavailable' }
    : sentOutcome(
        row,
        { ts: row.messageId, threadTs: row.threadId ?? row.messageId },
        true,
      );
}

async function settle(
  row: SlackAgentPost,
  outcome: Parameters<typeof settleSlackAgentPost>[1],
): Promise<void> {
  try {
    await settleSlackAgentPost(row.id, outcome);
  } catch (error) {
    log.error('slack.agent_post.record_failed', {
      state: outcome.state,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}

function settlePosted(
  row: SlackAgentPost,
  message: PostedMessage,
): Promise<void> {
  return settle(row, {
    state: 'POSTED',
    messageId: message.ts,
    threadId: message.threadTs,
    postedAt: new Date(),
  });
}

export const slackAgentPostAttempts = createSharedArtifactRateLimiter({
  limit: ATTEMPTS_PER_MINUTE,
  windowMs: 60_000,
  maxKeys: 10_000,
});

const DELIVERY_UNKNOWN: Failure = {
  kind: 'refused',
  code: CODES.deliveryUnknown,
  retryAfterMs: SLACK_AGENT_POST_LEASE_MS,
};

export async function sendSlackAgentPost(
  author: SlackAgentPostAuthor,
  params: SlackMessageSendParams,
): Promise<SlackAgentPostOutcome> {
  const keyHash = sha256(params._meta.idempotencyKey);
  const botId = params.agent.kind === 'bot' ? params.agent.botId : null;
  const requestDigest = sha256(
    JSON.stringify([
      params.workspace ?? null,
      params.channel,
      params.threadTs ?? null,
      params.text,
      botId,
      params.source.chatId,
    ]),
  );
  const earlier = await readSlackAgentPost(author.id, keyHash);
  if (earlier !== null && earlier.requestDigest !== requestDigest)
    return { kind: 'refused', code: CODES.keyReused };
  if (earlier?.state === 'POSTED') return storedOutcome(earlier);

  const body = slackAgentPostBody(params.text);
  if (body === '') return { kind: 'refused', code: CODES.emptyText };
  const attempt = slackAgentPostAttempts.consume(String(author.id));
  if (!attempt.ok)
    return {
      kind: 'refused',
      code: CODES.rateLimited,
      retryAfterMs: attempt.retryAfterSeconds * 1_000,
    };
  const resolved = await resolveLink(author.id, params.workspace);
  if (!resolved.ok) return resolved.failure;
  const { link, bot } = resolved.value;
  const channel = await resolveChannel(link, bot, params.channel);
  if (!channel.ok) return channel.failure;
  const line = await slackAttributionResolver().resolve({
    botToken: bot.botToken,
    botUserId: bot.botUserId,
    slackUserId: link.slackUserId,
    userId: author.id,
    agent: postAgentOf(params.agent),
  });
  if (line === null) return { kind: 'unavailable' };

  const target = {
    linkId: link.id,
    realm: slackRealm(link.slackInstallTeamId, link.slackAppId),
    conversationId: channel.value.id,
  };
  const claim = await claimSlackAgentPost(
    {
      ...target,
      userId: author.id,
      threadId: params.threadTs ?? null,
      botId,
      source: params.source,
      keyHash,
      requestDigest,
      text: body,
    },
    new Date(),
  );
  let row: SlackAgentPost;
  switch (claim.kind) {
    case 'key_reused':
      return { kind: 'refused', code: CODES.keyReused };
    case 'rate_limited':
      return {
        kind: 'refused',
        code: CODES.rateLimited,
        retryAfterMs: claim.retryAfterMs,
      };
    case 'in_flight':
      return { ...DELIVERY_UNKNOWN, retryAfterMs: claim.retryAfterMs };
    case 'posted':
      return storedOutcome(claim.post);
    case 'claimed':
      row = claim.post;
      break;
    case 'unresolved': {
      if (claim.post.realm !== target.realm)
        return { kind: 'refused', code: CODES.deliveryUnknown };
      const found = await findPosted(link, bot, claim.post);
      if (found === 'unknown') return DELIVERY_UNKNOWN;
      if (found !== 'absent') {
        await settlePosted(claim.post, found);
        return sentOutcome(claim.post, found, true);
      }
      const settledAt =
        claim.post.sendStartedAt.getTime() + SLACK_AGENT_POST_LEASE_MS;
      if (settledAt > Date.now()) return DELIVERY_UNKNOWN;
      const again = await reclaimSlackAgentPost(claim.post, target, new Date());
      if (again === null) return DELIVERY_UNKNOWN;
      row = again;
      break;
    }
  }

  const posted = await post(
    bot,
    { channel: row.conversationId, threadTs: row.threadId },
    line,
    body,
    row.externalId,
  );
  switch (posted.kind) {
    case 'posted':
      await settlePosted(row, posted.message);
      return sentOutcome(row, posted.message, false);
    case 'failed':
      await settle(row, { state: 'FAILED' });
      return posted.failure;
    case 'unknown': {
      const found = await findPosted(link, bot, row);
      if (found !== 'unknown' && found !== 'absent') {
        await settlePosted(row, found);
        return sentOutcome(row, found, false);
      }
      await settle(row, { state: 'UNKNOWN' });
      return DELIVERY_UNKNOWN;
    }
  }
}
