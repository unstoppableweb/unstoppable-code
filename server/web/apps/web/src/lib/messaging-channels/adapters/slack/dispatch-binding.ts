// ---------------------------------------------------------------------------
// The Slack dispatch worker's binding to the channel core (CAN-9003).
//
// Maps the Slack worker's injected dependencies (`SlackDispatchDeps`: the
// stores over `slack_events`, `slack_mention_dispatches` and
// `slack_setup_notices`, the resolver, the bot token and the Slack Web API)
// onto the core's `ChannelDispatchBinding`. Slack keeps its own tables, tab
// IDs, log names and copy; the core decides everything else. Nothing here
// touches Prisma, Pub/Sub or Remote Control: those arrive inside the deps.
// ---------------------------------------------------------------------------

import 'server-only';
import type { ChannelMessageKind } from '@/lib/messaging-channels/core/contract';
import {
  isChannelStopCommand,
  type ChannelDispatchBinding,
  type ChannelDispatchJob,
} from '@/lib/messaging-channels/core/dispatch';
import type {
  ChannelDispatchRow,
  ChannelSetupNotice,
} from '@/lib/messaging-channels/core/ports';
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
      stopConversation: (row, now) =>
        deps.followUps.stopConversation(
          conversationOf(row),
          row.messageTs,
          now,
        ),
    },
    resolve: (row) =>
      deps.resolve({
        appId: row.native.appId,
        installTeamId: row.native.teamId,
        userTeamId: row.native.senderTeamId ?? row.native.teamId,
        slackUserId: row.native.senderUserId,
        enterpriseId: row.native.enterpriseId,
      }),
    noticeForRefusal: slackNoticeForRefusal,
    markConnectionUsed: (connectionId) => deps.markConnectionUsed(connectionId),
    openSession: (input) => deps.openSession(input),
    credential: (key) => deps.botToken(key.teamId, key.appId),
    isCredentialRefreshError: (error) =>
      error instanceof Error && error.name === 'SlackBotTokenRefreshError',
    egress: slackDispatchEgress(deps.slack),
    prepareText: (raw, credential) =>
      prepareSlackMentionText(raw, credential.botUserId),
    isStopCommand: isChannelStopCommand,
    tab: (row) => ({
      chatId: slackTabChatId({
        teamId: row.native.teamId,
        channelId: row.native.channelId,
        threadTs: row.native.threadTs,
        senderUserId: row.native.senderUserId,
      }),
      userMessageId: slackUserMessageId({
        teamId: row.native.teamId,
        channelId: row.native.channelId,
        messageTs: row.native.messageTs,
      }),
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
      greeting: (row, surface) =>
        greetingText(row.native.eventId, row.native.senderUserId, surface),
      setupNotice: (notice, surface) =>
        setupNoticeText(deps.copy, notice, surface),
      compose: (prepared, input) => {
        const body = withSlackContextNotes(prepared, {
          threadReply: input.threadReply,
          fileCount: input.fileCount,
        });
        if (input.kind === 'follow_up') return slackFollowUpText(body);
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
