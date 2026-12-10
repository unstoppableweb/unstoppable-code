// ---------------------------------------------------------------------------
// The Slack dispatch worker's binding to the channel core (CAN-9003).
//
// Maps the Slack worker's injected dependencies (`SlackDispatchDeps`: the
// stores over `channel_events`, `channel_dispatches` and
// `channel_setup_notices`, the resolver, the bot token and the Slack Web API)
// onto the core's `ChannelDispatchBinding`. Slack keeps its own stores, tab
// IDs, log names and copy; the core decides everything else. Nothing here
// touches Prisma, Pub/Sub or Remote Control: those arrive inside the deps.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  HOSTED_SLACK_RELEVANCE_TEXT_MAX,
  SLACK_AMBIENT_MESSAGE_ID_PREFIX,
} from '@canopy/protocol/remote-control/channels';
import type { ChannelMessageKind } from '@/lib/messaging-channels/core/contract';
import {
  isChannelStopCommand,
  type ChannelDispatchBinding,
  type ChannelDispatchJob,
} from '@/lib/messaging-channels/core/dispatch';
import { CHANNEL_AMBIENT_LIMITS } from '@/lib/messaging-channels/core/ambient-limits';
import {
  RELEVANCE_WINDOW_MS,
  runRelevanceCompetition,
  type RelevanceCandidate,
} from '@/lib/messaging-channels/core/relevance';
import type {
  ChannelAmbientOwner,
  ChannelDispatchRow,
  ChannelSetupNotice,
} from '@/lib/messaging-channels/core/ports';
import {
  slackAmbientText,
  slackTaggedText,
  slackTopicText,
} from '@/lib/slack/ambient-copy';
import {
  isRetryableSlackMemberFailure,
  slackChannelMembersAmong,
} from '@/lib/slack/channel-members';
import type { SlackBotToken } from '@/lib/slack/bot-token';
import { withSlackContextNotes } from '@/lib/slack/context-copy';
import {
  slackDirectMessageText,
  slackSessionTitle,
} from '@/lib/slack/direct-message-copy';
import type { SlackDispatchDeps } from '@/lib/slack/dispatch';
import {
  desktopRefusedStatusText,
  gaveUpStatusText,
  greetingText,
  offlineStatusText,
  setupNoticeText,
  staleStatusText,
  threadRefusedStatusText,
} from '@/lib/slack/dispatch-copy';
import {
  slackDispatchCommandId,
  slackTabChatId,
  slackUserMessageId,
} from '@/lib/slack/dispatch-ids';
import type { SlackDispatchJob } from '@/lib/slack/dispatch-publisher';
import type {
  SlackDispatchEventRow,
  SlackEventKey,
} from '@/lib/slack/event-store';
import { slackFollowUpText } from '@/lib/slack/follow-up-copy';
import type { SlackMentionTarget } from '@/lib/slack/link/resolve';
import {
  hasSlackMembershipScopes,
  SLACK_USERS_READ_SCOPE,
} from '@/lib/slack/scopes';
import type { SlackApiResult } from '@/lib/slack/web-api';
import { slackDispatchEgress } from './egress';
import { prepareSlackMentionText } from './text';

/** Which kind of Slack message a stored `event_type` dispatches as. */
export function slackMessageKindOf(
  eventType: string,
): ChannelMessageKind | null {
  switch (eventType) {
    case 'app_mention':
      return 'mention';
    case 'message':
      return 'follow_up';
    case 'ambient':
    // A message that tags a linked person (CAN-9802) is handled as an
    // ambient message by that person's agent. Its own stored type keeps a
    // worker that predates it from sending it unchecked: that one acks it
    // unsent.
    case 'tagged':
    // An untagged post on a topic relevant to linked people (CAN-9803), the
    // same way: by the agent whose computer scores it most relevant, and
    // never by a worker that predates the competition.
    case 'topic':
      return 'ambient';
    case 'direct_message':
      return 'direct_message';
    default:
      return null;
  }
}

function conversationOf(row: SlackDispatchEventRow): {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly senderUserId: string;
} {
  return {
    teamId: row.teamId,
    appId: row.appId,
    channelId: row.channelId,
    threadTs: row.threadTs,
    senderUserId: row.senderUserId,
  };
}

/**
 * The person whose agent handles the row: an ambient row's owner (CAN-9801),
 * else its sender. Their link resolves, their tab takes the message.
 */
function ownerOf(row: SlackDispatchEventRow): {
  readonly userId: string;
  readonly teamId: string;
} {
  if (row.owner !== null) {
    return { userId: row.owner.userId, teamId: row.owner.teamId ?? row.teamId };
  }
  return {
    userId: row.senderUserId,
    teamId: row.senderTeamId ?? row.teamId,
  };
}

/**
 * Whether a `users.info` answer names a full member of the workspace: not a
 * guest (`is_restricted`, `is_ultra_restricted`), not a bot, not deleted. An
 * answer that doesn't say reads as not a member (CAN-9801).
 */
export function isSlackFullMember(result: SlackApiResult): boolean {
  if (!result.ok) return false;
  const user: unknown = result.body.user;
  if (typeof user !== 'object' || user === null) return false;
  return (
    Reflect.get(user, 'is_restricted') === false &&
    Reflect.get(user, 'is_ultra_restricted') === false &&
    Reflect.get(user, 'is_bot') !== true &&
    Reflect.get(user, 'deleted') !== true
  );
}

/**
 * The settlement's whole budget, from its start: the membership fill (at most
 * `SLACK_MEMBER_FILL_DEADLINE_MS`) and the relevance window together leave
 * the send its 20 seconds inside the dispatch work's 60.
 */
export const SLACK_AMBIENT_SETTLE_BUDGET_MS = 35_000;

/**
 * How much topic triage a channel and a person take in an hour, whether or
 * not a reply comes of it (CAN-9803): a channel's topic posts past the
 * first 20 ask nobody, and a person named a candidate in more than 30 of
 * the install's topic posts isn't asked. Rows count candidates, not asks,
 * so this errs toward asking less.
 */
export const SLACK_TOPIC_TRIAGE_LIMITS = {
  perChannel: 20,
  perPerson: 30,
  windowMs: 60 * 60_000,
} as const;

/** A relevance window shorter than this asks nobody. */
const SLACK_RELEVANCE_WINDOW_MIN_MS = 3_000;

/**
 * Whose agent a tagged or topic row goes to. A tagged row (CAN-9802): the
 * first of its candidates, in the message's order, who is a member of the
 * channel. A topic row (CAN-9803): the candidates who are members, in rank
 * order, compete on relevance (`runRelevanceCompetition`), and the winner,
 * if any, gets it once nobody answered in the thread meanwhile. The owner
 * the endpoint wrote (the first candidate) is rewritten under the claim
 * when it isn't the one picked; a topic row's winner is always written,
 * stamped settled, so a retry asks nobody again. Fails closed: no token, no membership
 * scopes, or a member list that can't be read finds nobody; a transient
 * Slack error asks for a retry.
 */
export async function settleSlackAmbientOwner(
  deps: SlackDispatchDeps,
  row: SlackDispatchEventRow,
  claimToken: string,
): Promise<ChannelAmbientOwner<SlackDispatchEventRow>> {
  // Only a tagged or topic row is settled here; one without candidates
  // never goes anywhere unchecked.
  if (row.eventType !== 'tagged' && row.eventType !== 'topic') {
    return { kind: 'owner', row };
  }
  if (row.ownerCandidates.length === 0) return { kind: 'none' };
  // A topic row settled before a retry keeps its winner: no computer is
  // asked again, and no other owner can be picked.
  if (row.eventType === 'topic' && row.ownerSettledAt !== null) {
    return row.owner === null ? { kind: 'none' } : { kind: 'owner', row };
  }
  const startedAt = deps.now().getTime();
  const ids = { teamId: row.teamId, appId: row.appId, eventId: row.eventId };
  const token = await deps.botToken(row.teamId, row.appId);
  if (token === null) return { kind: 'none' };
  if (!hasSlackMembershipScopes(token.scopes)) {
    deps.logger.warn('slack.tagged.membership_scopes_missing', ids);
    return { kind: 'none' };
  }
  const found = await slackChannelMembersAmong(
    {
      members: deps.members,
      conversationMembers: deps.slack.conversationMembers,
      now: () => deps.now().getTime(),
    },
    { teamId: row.teamId, appId: row.appId, channelId: row.channelId },
    token.botToken,
    row.ownerCandidates,
  );
  if (!found.ok) {
    // Another fill running, a cooldown or an overtaken fill are expected.
    const expected =
      found.failure === 'busy' ||
      found.failure === 'cooling' ||
      found.failure === 'changed';
    const meta = { ...ids, failure: found.failure };
    if (expected) deps.logger.info('slack.tagged.members_unavailable', meta);
    else deps.logger.warn('slack.tagged.members_unavailable', meta);
    // A transient Slack error, a fill another worker runs, or one a leave
    // overtook is retried; every other failure finds nobody.
    return isRetryableSlackMemberFailure(found.failure)
      ? { kind: 'retry' }
      : { kind: 'none' };
  }
  let userId: string | undefined;
  if (row.eventType === 'tagged') {
    userId = row.ownerCandidates.find((candidate) =>
      found.members.has(candidate),
    );
  } else {
    const winner = await relevanceWinner(
      deps,
      row,
      token,
      row.ownerCandidates
        .map((person, rank) => ({
          person,
          sum: row.ownerCandidateWeights[rank] ?? 0,
        }))
        .filter((candidate) => found.members.has(candidate.person)),
      startedAt,
    );
    if (winner === 'retry') return { kind: 'retry' };
    userId = winner ?? undefined;
  }
  if (userId === undefined) return { kind: 'none' };
  // A topic row's winner is always written, to stamp it settled.
  if (row.eventType === 'tagged' && row.owner?.userId === userId) {
    return { kind: 'owner', row };
  }
  // A tag or a profile names a user of the install's own team.
  const owner = { userId, teamId: row.teamId };
  const written = await deps.events.setOwner(ids, claimToken, owner);
  if (written === 'claim_lost') return { kind: 'claim_lost' };
  return { kind: 'owner', row: { ...row, owner, ownerSettledAt: deps.now() } };
}

/**
 * The post as a relevance check takes it: whole characters, at most
 * `HOSTED_SLACK_RELEVANCE_TEXT_MAX` UTF-16 code units, the unit the
 * computer and the session's profile count in.
 */
export function relevanceTextOf(text: string): string {
  let kept = '';
  for (const character of text) {
    if (kept.length + character.length > HOSTED_SLACK_RELEVANCE_TEXT_MAX) break;
    kept += character;
  }
  return kept;
}

/**
 * The topic row's relevance competition (CAN-9803): asks the candidates'
 * computers, in rank order, skipping those that can't be asked, and answers
 * the winner's Slack user id, null for nobody, or `retry` when the post's
 * text can't be read yet. A person who answered in the thread during the
 * window keeps every agent silent. Logs counts and timings only.
 */
async function relevanceWinner(
  deps: SlackDispatchDeps,
  row: SlackDispatchEventRow,
  token: SlackBotToken,
  candidates: readonly RelevanceCandidate<string>[],
  startedAt: number,
): Promise<string | null | 'retry'> {
  const ids = { teamId: row.teamId, appId: row.appId, eventId: row.eventId };
  const quiet = (asked: number): null => {
    deps.logger.info('slack.topic.triage', {
      ...ids,
      candidates: asked,
      contacted: 0,
      answered: 0,
      granted: false,
      latencyMs: 0,
    });
    return null;
  };
  // No computer is asked for a score whose reply the reservation would
  // refuse: the channel at its ambient limit asks nobody, and an owner at
  // theirs isn't asked.
  const budget = await deps.followUps.ambientBudget(
    { teamId: row.teamId, appId: row.appId, channelId: row.channelId },
    candidates.map((candidate) => candidate.person),
    CHANNEL_AMBIENT_LIMITS,
    deps.now(),
  );
  // Scoring itself is bounded too: a reply budget only counts replies.
  const load = await deps.followUps.topicTriageLoad(
    { teamId: row.teamId, appId: row.appId, channelId: row.channelId },
    candidates.map((candidate) => candidate.person),
    new Date(deps.now().getTime() - SLACK_TOPIC_TRIAGE_LIMITS.windowMs),
  );
  const open =
    budget.channelFull || load.channel > SLACK_TOPIC_TRIAGE_LIMITS.perChannel
      ? []
      : candidates.filter(
          (candidate) =>
            !budget.ownersFull.has(candidate.person) &&
            (load.people.get(candidate.person) ?? 0) <=
              SLACK_TOPIC_TRIAGE_LIMITS.perPerson,
        );
  const windowMs = Math.min(
    RELEVANCE_WINDOW_MS,
    startedAt + SLACK_AMBIENT_SETTLE_BUDGET_MS - deps.now().getTime(),
  );
  if (open.length === 0 || windowMs < SLACK_RELEVANCE_WINDOW_MIN_MS) {
    return quiet(open.length);
  }
  if (row.textEnc === null || row.keyVersion === null) return quiet(0);
  let text: string;
  try {
    text = relevanceTextOf(
      prepareSlackMentionText(
        deps.decryptText(ids, row.textEnc, row.keyVersion),
        token.botUserId,
      ),
    );
  } catch {
    return 'retry';
  }
  if (text.trim() === '') return quiet(0);
  const outcome = await runRelevanceCompetition(open, {
    reach: async (slackUserId) => {
      const target = await deps.resolve({
        appId: row.appId,
        installTeamId: row.teamId,
        userTeamId: row.teamId,
        slackUserId,
        enterpriseId: row.enterpriseId,
      });
      // An offline computer, or one whose link or connection refuses, is
      // skipped; the next candidate may be asked instead.
      if (!target.ok || !target.desktop.online) return null;
      return async () => {
        const opened = await deps.openSession({
          userId: target.userId,
          relayDeviceId: target.desktop.relayDeviceId,
          online: true,
        });
        if (!opened.ok) return null;
        try {
          return await opened.session.scoreRelevance(text);
        } finally {
          opened.release();
        }
      };
    },
    now: () => deps.now().getTime(),
    sleep: (ms, signal) => deps.sleep(ms, signal),
    windowMs,
  });
  // A person who answered meanwhile keeps every agent silent.
  const stillOpen =
    outcome.winner !== null &&
    (await deps.followUps.isAmbientEligible({
      teamId: row.teamId,
      appId: row.appId,
      channelId: row.channelId,
      threadTs: row.threadTs,
      eventId: row.eventId,
      messageTs: row.messageTs,
      senderUserId: row.senderUserId,
    }));
  deps.logger.info('slack.topic.triage', {
    ...ids,
    candidates: open.length,
    contacted: outcome.contacted,
    answered: outcome.answered,
    granted: stillOpen,
    latencyMs: outcome.latencyMs,
  });
  return stillOpen && outcome.winner !== null ? outcome.winner.person : null;
}

/** A Slack event row as the core reads it. */
export function slackDispatchRowOf(
  row: SlackDispatchEventRow,
): ChannelDispatchRow<SlackDispatchEventRow> {
  return {
    eventType: row.eventType,
    eventTime: row.eventTime,
    target: {
      conversationId: row.channelId,
      threadId: row.threadTs,
      messageId: row.messageTs,
      senderId: row.senderUserId,
    },
    textEnc: row.textEnc,
    keyVersion: row.keyVersion,
    fileCount: row.fileCount,
    abandonedAt: row.abandonedAt,
    dispatchAttempts: row.dispatchAttempts,
    dispatchSendStartedAt: row.dispatchSendStartedAt,
    statusPostedAt: row.statusPostedAt,
    dispatchCompletedAt: row.dispatchCompletedAt,
    native: row,
  };
}

/** The notice for a resolver refusal, or null when nothing is sent. */
export function slackNoticeForRefusal(
  target: Extract<SlackMentionTarget, { ok: false }>,
): ChannelSetupNotice | null {
  switch (target.reason) {
    case 'not_linked':
    case 'team_mismatch':
      return { kind: 'connect' };
    case 'connection_revoked':
    case 'connection_expired':
    case 'connection_invalid':
    case 'desktop_unpaired':
      return { kind: 'reconnect' };
    case 'connection_paused':
      return {
        kind: 'paused',
        connectionExternalId: target.connectionExternalId,
      };
    case 'not_enabled':
    case 'client_disabled':
      return { kind: 'not_available' };
    // No trusted app or install means no token to post with, and an
    // inactive account isn't told why.
    case 'slack_unavailable':
    case 'not_installed':
    case 'account_inactive':
      return null;
  }
}

/** The core job for a Slack dispatch job. */
export function slackChannelDispatchJob(
  job: SlackDispatchJob | null,
): ChannelDispatchJob<SlackEventKey> | null {
  if (job === null) return null;
  return {
    key: { teamId: job.teamId, appId: job.appId, eventId: job.eventId },
    eventType: job.eventType,
  };
}

/** The Slack worker's dependencies as the core's dispatch binding. */
export function slackDispatchBinding(
  deps: SlackDispatchDeps,
): ChannelDispatchBinding<
  SlackEventKey,
  SlackDispatchEventRow,
  SlackBotToken,
  SlackMentionTarget
> {
  return {
    channel: 'slack',
    logPrefix: 'slack_dispatch',
    errorField: 'slackError',
    logIds: (key) => ({
      teamId: key.teamId,
      appId: key.appId,
      eventId: key.eventId,
    }),
    kindOf: slackMessageKindOf,
    events: {
      load: async (key) => {
        const row = await deps.events.load(key);
        return row === null ? null : slackDispatchRowOf(row);
      },
      claim: (key, token, leaseMs) => deps.events.claim(key, token, leaseMs),
      release: (key, token) => deps.events.release(key, token),
      markSendStarted: (key, token, now) =>
        deps.events.markSendStarted(key, token, now),
      reserveStatusPost: (key, token, now) =>
        deps.events.reserveStatusPost(key, token, now),
      clearStatusPost: (key, token, stampedAt) =>
        deps.events.clearStatusPost(key, token, stampedAt),
      complete: (key, token, outcome, now) =>
        deps.events.complete(key, token, outcome, now),
    },
    dispatches: {
      hasMapping: async (key) =>
        (await deps.dispatches.findByEvent(key)) !== null,
      insertMapping: (key, token, insert) =>
        deps.dispatches.insertMapping(key, token, {
          userId: insert.userId,
          slackAccountLinkId: insert.linkId,
          remoteId: insert.remoteId,
          relayDeviceId: insert.relayDeviceId,
          chatId: insert.chatId,
          userMessageId: insert.userMessageId,
          worktreeId: insert.worktreeId,
          delivery: insert.delivery,
          sentAt: insert.sentAt,
          source: insert.source,
        }),
    },
    notices: {
      reserve: (row, reason, now) =>
        deps.notices.reserve(
          {
            teamId: row.teamId,
            appId: row.appId,
            slackUserId: row.senderUserId,
          },
          reason,
          now,
        ),
      revert: (row, sentAt, previous) =>
        deps.notices.revert(
          {
            teamId: row.teamId,
            appId: row.appId,
            slackUserId: row.senderUserId,
          },
          sentAt,
          previous,
        ),
    },
    followUps: {
      isEligible: (row) =>
        deps.followUps.isEligible(conversationOf(row), {
          messageTs: row.messageTs,
          eventTime: row.eventTime,
        }),
      // The store's claim, stop and newer-message checks, then the sender:
      // a guest never reaches someone else's agent (CAN-9801). A failed
      // lookup reads as a guest, so the message is dropped silently. An
      // install without `users:read` (from before CAN-7749, until it
      // reinstalls) can't check, so it drops every ambient message, and says
      // so in the log without any message detail.
      isAmbientEligible: async (row) => {
        const eligible = await deps.followUps.isAmbientEligible({
          teamId: row.teamId,
          appId: row.appId,
          channelId: row.channelId,
          threadTs: row.threadTs,
          eventId: row.eventId,
          messageTs: row.messageTs,
          senderUserId: row.senderUserId,
        });
        if (!eligible) return false;
        const token = await deps.botToken(row.teamId, row.appId);
        if (token === null) return false;
        if (!token.scopes.includes(SLACK_USERS_READ_SCOPE)) {
          deps.logger.warn('slack.ambient.users_read_missing');
          return false;
        }
        return isSlackFullMember(
          await deps.slack.userInfo(token.botToken, row.senderUserId),
        );
      },
      // A tagged message (CAN-9802) goes to the first tagged person who is a
      // member of the channel, from the cached list or a fill; a topic post
      // (CAN-9803) to the member whose computer scores it most relevant. A
      // failed fill or nobody finds no owner, and the message ends silently.
      // Any other ambient row keeps the owner the endpoint read from the
      // thread.
      settleAmbientOwner: (row, claimToken) =>
        settleSlackAmbientOwner(deps, row, claimToken),
      stopConversation: (row, now) =>
        deps.followUps.stopConversation(
          conversationOf(row),
          row.messageTs,
          now,
        ),
    },
    // The owner, never someone the message names: an ambient row's owner
    // comes from the endpoint's read of the thread's own posts (CAN-9801).
    resolve: (row) => {
      const owner = ownerOf(row.native);
      return deps.resolve({
        appId: row.native.appId,
        installTeamId: row.native.teamId,
        userTeamId: owner.teamId,
        slackUserId: owner.userId,
        enterpriseId: row.native.enterpriseId,
      });
    },
    noticeForRefusal: slackNoticeForRefusal,
    markConnectionUsed: (connectionId) => deps.markConnectionUsed(connectionId),
    openSession: (input) => deps.openSession(input),
    credential: (key) => deps.botToken(key.teamId, key.appId),
    isCredentialRefreshError: (error) =>
      error instanceof Error && error.name === 'SlackBotTokenRefreshError',
    egress: slackDispatchEgress(deps.slack, deps.attribution),
    prepareText: (raw, credential) =>
      prepareSlackMentionText(raw, credential.botUserId),
    isStopCommand: isChannelStopCommand,
    tab: (row) => ({
      chatId: slackTabChatId({
        teamId: row.native.teamId,
        channelId: row.native.channelId,
        threadTs: row.native.threadTs,
        // One conversation per owner per thread (CAN-9801).
        senderUserId: ownerOf(row.native).userId,
      }),
      // An ambient message's ID carries the prefix the computer reads the
      // turn's restriction from (CAN-9801).
      userMessageId: `${
        slackMessageKindOf(row.native.eventType) === 'ambient'
          ? SLACK_AMBIENT_MESSAGE_ID_PREFIX
          : ''
      }${slackUserMessageId({
        teamId: row.native.teamId,
        channelId: row.native.channelId,
        messageTs: row.native.messageTs,
      })}`,
    }),
    commandId: (key) => slackDispatchCommandId(key),
    greetingKey: (key) => `${key.teamId}/${key.appId}/${key.eventId}:greeting`,
    publishReply: (key) =>
      deps.publishReply({
        schemaVersion: 1,
        teamId: key.teamId,
        appId: key.appId,
        eventId: key.eventId,
      }),
    decryptText: (key, textEnc, keyVersion) =>
      deps.decryptText(key, textEnc, keyVersion),
    copy: {
      stale: staleStatusText,
      offline: (name, surface) => offlineStatusText(deps.copy, name, surface),
      threadRefused: threadRefusedStatusText,
      desktopRefused: (surface) => desktopRefusedStatusText(deps.copy, surface),
      gaveUp: gaveUpStatusText,
      greeting: (row) => greetingText(row.native.eventId),
      setupNotice: (notice, surface) =>
        setupNoticeText(deps.copy, notice, surface),
      compose: (prepared, input) => {
        const body = withSlackContextNotes(prepared, {
          threadReply: input.threadReply,
          fileCount: input.fileCount,
        });
        if (input.kind === 'follow_up') return slackFollowUpText(body);
        if (input.kind === 'ambient') {
          switch (input.row.native.eventType) {
            case 'tagged':
              return slackTaggedText(body);
            case 'topic':
              return slackTopicText(body);
            default:
              return slackAmbientText(body);
          }
        }
        if (input.kind === 'direct_message')
          return slackDirectMessageText(body);
        return body;
      },
      sessionTitle: slackSessionTitle,
    },
    logger: deps.logger,
    now: () => deps.now(),
    sleep: (ms, signal) => deps.sleep(ms, signal),
    newToken: () => deps.newToken(),
  };
}
