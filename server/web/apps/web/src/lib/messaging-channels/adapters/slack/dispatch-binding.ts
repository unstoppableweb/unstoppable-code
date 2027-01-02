import 'server-only';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  HOSTED_SLACK_RELEVANCE_TEXT_MAX,
  HOSTED_SLACK_THREAD_MESSAGE_MAX,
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
  ChannelAgentThread,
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
import type { SlackAgentThreadPost } from '@/lib/slack/agent-thread-store';
import type { SlackDispatchDeps } from '@/lib/slack/dispatch';
import {
  busyStatusText,
  desktopRefusedStatusText,
  gaveUpStatusText,
  greetingText,
  offlineStatusText,
  setupNoticeText,
  staleStatusText,
  threadRefusedStatusText,
} from '@/lib/slack/dispatch-copy';
import {
  slackAgentThreadChatId,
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

export function slackMessageKindOf(
  eventType: string,
): ChannelMessageKind | null {
  switch (eventType) {
    case 'app_mention':
      return 'mention';
    case 'message':
      return 'follow_up';
    case 'ambient':
    case 'tagged':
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

function threadChatId(row: SlackDispatchEventRow): string {
  return slackTabChatId({
    teamId: row.teamId,
    channelId: row.channelId,
    threadTs: row.threadTs,
    senderUserId: ownerOf(row).userId,
  });
}

function agentPostText(
  deps: SlackDispatchDeps,
  row: SlackDispatchEventRow,
  post: SlackAgentThreadPost,
): string {
  if (post.textEnc === null || post.keyVersion === null) return '';
  try {
    return deps.decryptAgentPost({
      userId: post.userId,
      keyHash: post.keyHash,
      textEnc: post.textEnc,
      keyVersion: post.keyVersion,
    });
  } catch (error) {
    deps.logger.warn('slack.agent_thread.text_unreadable', {
      teamId: row.teamId,
      appId: row.appId,
      eventId: row.eventId,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return '';
  }
}

async function slackAgentThreadOf(
  deps: SlackDispatchDeps,
  row: SlackDispatchEventRow,
  kind: ChannelMessageKind,
  userId: number,
): Promise<ChannelAgentThread | null> {
  if (kind === 'direct_message') return null;
  const ownerUserId = ownerOf(row).userId;
  const owner = { ...conversationOf(row), senderUserId: ownerUserId };
  const post = await deps.agentThreads.findStarter(
    owner,
    userId,
    row.messageTs,
  );
  const started = await deps.agentThreads.findOwnerChat(owner, row.messageTs);
  const botId = post?.botId ?? APP_ADVISOR_BOT_ID;
  if (kind === 'ambient') {
    const chatId = threadChatId(row);
    return post === null || started === chatId
      ? null
      : { chatId, thread: { botId } };
  }
  const agentChatId =
    post === null
      ? null
      : slackAgentThreadChatId({
          teamId: row.teamId,
          channelId: row.channelId,
          threadTs: row.threadTs,
          ownerUserId,
          sourceChatId: post.sourceChatId,
        });
  if (
    post === null ||
    agentChatId === null ||
    (started !== null && started !== agentChatId)
  ) {
    return started === null ? null : { chatId: started, thread: null };
  }
  const message = agentPostText(deps, row, post);
  return {
    chatId: agentChatId,
    thread: {
      botId,
      source: {
        projectId: post.sourceProjectId,
        worktreeId: post.sourceWorktreeId,
        chatId: post.sourceChatId,
        ...(message === ''
          ? {}
          : { message: message.slice(0, HOSTED_SLACK_THREAD_MESSAGE_MAX) }),
      },
    },
  };
}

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

export const SLACK_AMBIENT_SETTLE_BUDGET_MS = 35_000;

export const SLACK_TOPIC_TRIAGE_LIMITS = {
  perChannel: 20,
  perPerson: 30,
  windowMs: 60 * 60_000,
} as const;

const SLACK_RELEVANCE_WINDOW_MIN_MS = 3_000;

export async function settleSlackAmbientOwner(
  deps: SlackDispatchDeps,
  row: SlackDispatchEventRow,
  claimToken: string,
): Promise<ChannelAmbientOwner<SlackDispatchEventRow>> {
  if (row.eventType !== 'tagged' && row.eventType !== 'topic') {
    return { kind: 'owner', row };
  }
  if (row.ownerCandidates.length === 0) return { kind: 'none' };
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
    const expected =
      found.failure === 'busy' ||
      found.failure === 'cooling' ||
      found.failure === 'changed';
    const meta = { ...ids, failure: found.failure };
    if (expected) deps.logger.info('slack.tagged.members_unavailable', meta);
    else deps.logger.warn('slack.tagged.members_unavailable', meta);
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
  if (row.eventType === 'tagged' && row.owner?.userId === userId) {
    return { kind: 'owner', row };
  }
  const owner = { userId, teamId: row.teamId };
  const written = await deps.events.setOwner(ids, claimToken, owner);
  if (written === 'claim_lost') return { kind: 'claim_lost' };
  return { kind: 'owner', row: { ...row, owner, ownerSettledAt: deps.now() } };
}

export function relevanceTextOf(text: string): string {
  let kept = '';
  for (const character of text) {
    if (kept.length + character.length > HOSTED_SLACK_RELEVANCE_TEXT_MAX) break;
    kept += character;
  }
  return kept;
}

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
  const budget = await deps.followUps.ambientBudget(
    { teamId: row.teamId, appId: row.appId, channelId: row.channelId },
    candidates.map((candidate) => candidate.person),
    CHANNEL_AMBIENT_LIMITS,
    deps.now(),
  );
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
    case 'slack_unavailable':
    case 'not_installed':
    case 'account_inactive':
      return null;
  }
}

export function slackChannelDispatchJob(
  job: SlackDispatchJob | null,
): ChannelDispatchJob<SlackEventKey> | null {
  if (job === null) return null;
  return {
    key: { teamId: job.teamId, appId: job.appId, eventId: job.eventId },
    eventType: job.eventType,
  };
}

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
      reserveBusyStatusPost: (key, token, now) =>
        deps.events.reserveBusyStatusPost(key, token, now),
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
      settleAmbientOwner: (row, claimToken) =>
        settleSlackAmbientOwner(deps, row, claimToken),
      stopConversation: (row, now) =>
        deps.followUps.stopConversation(
          conversationOf(row),
          row.messageTs,
          now,
        ),
    },
    agentThreads: {
      find: (row, kind, userId) => slackAgentThreadOf(deps, row, kind, userId),
      reserveOfflineNote: (row, now) =>
        deps.agentThreads.reserveOfflineNote(conversationOf(row), now),
      revertOfflineNote: (row, notedAt) =>
        deps.agentThreads.revertOfflineNote(conversationOf(row), notedAt),
    },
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
    tab: (row, agentChatId) => ({
      chatId: agentChatId ?? threadChatId(row.native),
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
      busy: busyStatusText,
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
