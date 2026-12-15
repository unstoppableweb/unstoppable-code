// ---------------------------------------------------------------------------
// The Slack reply worker's binding to the channel core (CAN-9003).
//
// Maps the Slack worker's injected dependencies (`SlackReplyDeps`: the store
// over `channel_dispatches` and its tracked updates, the resolver, the
// bot token and the Slack Web API) onto the core's `ChannelReplyBinding`.
// Slack keeps its own stores, post keys, log names and copy, and tracks its
// work while its waker runs. Nothing here touches Prisma, Pub/Sub or Remote
// Control: those arrive inside the deps.
// ---------------------------------------------------------------------------

import 'server-only';
import { SLACK_OWNER_MENTION_TOKEN } from '@canopy/protocol/remote-control/channels';
import type { ChannelReplyRow } from '@/lib/messaging-channels/core/ports';
import type { ChannelReplyBinding } from '@/lib/messaging-channels/core/reply';
import type { SlackBotToken } from '@/lib/slack/bot-token';
import type { SlackEventKey } from '@/lib/slack/event-store';
import type { SlackMentionTarget } from '@/lib/slack/link/resolve';
import type { SlackReplyDeps } from '@/lib/slack/reply';
import {
  approvalStatusText,
  deadlineStatusText,
  handoffNoteText,
  notFoundStatusText,
  attentionPrefix,
  trackingApprovalLine,
  trackingExpiredLine,
  trackingExpiredPostText,
  trackingFinishedLine,
  trackingOverCapLine,
  trackingStoppedLine,
  trackingSupersededLine,
  trackingTurnStoppedText,
  truncationNoteText,
  turnStoppedStatusText,
} from '@/lib/slack/reply-copy';
import {
  findTaskHandoff,
  formatSlackReplyBody,
  formatSlackStatusLine,
  SLACK_REPLY_BODY_MAX,
  SLACK_STATUS_LINE_MAX,
} from '@/lib/slack/reply-format';
import type { SlackReplyJob } from '@/lib/slack/reply-publisher';
import type { SlackReplyRow } from '@/lib/slack/reply-store';
import { slackAttributionOwner, slackReplyEgress } from './egress';
import { cardBase, cardText } from './text';

/** A Slack mapping row as the core reads it. */
export function slackReplyRowOf(
  row: SlackReplyRow,
): ChannelReplyRow<SlackReplyRow> {
  return {
    id: row.id,
    target: {
      conversationId: row.channelId,
      threadId: row.threadTs,
      messageId: row.messageTs,
      senderId: row.owner?.userId ?? row.senderUserId,
    },
    userId: row.userId,
    linkId: row.slackAccountLinkId,
    remoteId: row.remoteId,
    relayDeviceId: row.relayDeviceId,
    chatId: row.chatId,
    userMessageId: row.userMessageId,
    sentAt: row.sentAt,
    source: row.source,
    finalKind: row.finalKind,
    finalReservedAt: row.finalReservedAt,
    finalPostedAt: row.finalPostedAt,
    finalMessageRef: row.finalMessageTs,
    finalCardBase: row.finalCardBase,
    approvalReservedAt: row.approvalReservedAt,
    pendingMarkedAt: row.pendingMarkedAt,
    resultExpectedAt: row.resultExpectedAt,
    resultMessageId: row.resultMessageId,
    resultKind: row.resultKind,
    resultReservedAt: row.resultReservedAt,
    resultPostedAt: row.resultPostedAt,
    platformRetryAt: row.slackRetryAt,
    replyCompletedAt: row.replyCompletedAt,
    trackingState: row.trackingState,
    trackingStartedAt: row.trackingStartedAt,
    trackingCardEditedAt: row.trackingCardEditedAt,
    trackingPostCount: row.trackingPostCount,
    native: row,
  };
}

/** The core key for a Slack reply job. */
export function slackReplyKeyOf(
  job: SlackReplyJob | null,
): SlackEventKey | null {
  return job === null
    ? null
    : { teamId: job.teamId, appId: job.appId, eventId: job.eventId };
}

function surfaceOf(row: SlackReplyRow): 'thread' | 'dm' {
  return row.source === 'direct_message' ? 'dm' : 'thread';
}

/** The Slack worker's dependencies as the core's reply binding. */
export function slackReplyBinding(
  deps: SlackReplyDeps,
): ChannelReplyBinding<
  SlackEventKey,
  SlackReplyRow,
  SlackBotToken,
  SlackMentionTarget
> {
  const { store } = deps;
  return {
    channel: 'slack',
    logPrefix: 'slack_reply',
    errorField: 'slackError',
    clearErrorField: 'removeError',
    logIds: (key) => ({
      teamId: key.teamId,
      appId: key.appId,
      eventId: key.eventId,
    }),
    store: {
      load: async (key) => {
        const row = await store.load(key);
        return row === null ? null : slackReplyRowOf(row);
      },
      claim: (key, token, leaseMs) => store.claim(key, token, leaseMs),
      release: (key, token) => store.release(key, token),
      reserveFinal: (key, token, kind, now) =>
        store.reserveFinal(key, token, kind, now),
      reserveAmbientFinal: (key, token, limits, now) =>
        store.reserveAmbientFinal(key, token, limits, now),
      restampFinal: (key, token, now) => store.restampFinal(key, token, now),
      confirmFinal: (key, token, ref, now, base) =>
        store.confirmFinal(key, token, ref, now, base),
      clearFinal: (key, token, reservedAt) =>
        store.clearFinal(key, token, reservedAt),
      reserveApproval: (key, token, now) =>
        store.reserveApproval(key, token, now),
      confirmApproval: (key, token, now) =>
        store.confirmApproval(key, token, now),
      clearApproval: (key, token, reservedAt) =>
        store.clearApproval(key, token, reservedAt),
      reservePendingMark: (key, token, now) =>
        store.reservePendingMark(key, token, now),
      expectResult: (key, token, now) => store.expectResult(key, token, now),
      claimResultMessage: (key, token, messageId) =>
        store.claimResultMessage(key, token, messageId),
      reserveResult: (key, token, kind, now) =>
        store.reserveResult(key, token, kind, now),
      restampResult: (key, token, now) => store.restampResult(key, token, now),
      confirmResult: (key, token, ref, now) =>
        store.confirmResult(key, token, ref, now),
      clearResult: (key, token, reservedAt) =>
        store.clearResult(key, token, reservedAt),
      setPlatformRetryAt: (key, token, at) =>
        store.setSlackRetryAt(key, token, at),
      hasOtherWorkingHolder: (key, row, sentAfter) =>
        store.hasOtherStatusHolder(
          key,
          { channelId: row.native.channelId, threadTs: row.native.threadTs },
          sentAfter,
        ),
      complete: (key, token, outcome, now, trackingEnd) =>
        store.complete(key, token, outcome, now, trackingEnd),
    },
    tracking: {
      startTracking: (key, token, now) => store.startTracking(key, token, now),
      park: (key, token) => store.park(key, token),
      claimUpdate: (key, token, row, messageId) =>
        store.claimUpdate(key, token, row, messageId),
      reserveUpdate: (key, token, updateId, now, anyState) =>
        store.reserveUpdate(key, token, updateId, now, anyState),
      confirmUpdate: (key, token, updateId, ref, now) =>
        store.confirmUpdate(key, token, updateId, ref, now),
      clearUpdate: (key, token, updateId, reservedAt) =>
        store.clearUpdate(key, token, updateId, reservedAt),
      setUpdateKind: (key, token, updateId, kind, statusKind) =>
        store.setUpdateKind(key, token, updateId, kind, statusKind),
      markCardEdited: (key, token, updateId, now) =>
        store.markCardEdited(key, token, updateId, now),
      bumpUpdateAttempts: (key, token, updateId) =>
        store.bumpUpdateAttempts(key, token, updateId),
      finishUpdate: (key, token, updateId, kind, now) =>
        store.finishUpdate(key, token, updateId, kind, now),
      loadUpdates: (rowId) => store.loadUpdates(rowId),
      nextTrackedBoundary: (chatId, sentAt) =>
        store.nextTrackedBoundary(chatId, sentAt),
    },
    trackingEnabled: deps.trackingEnabled === true,
    // An ambient row's owner (CAN-9801), else the sender.
    resolve: (row) =>
      deps.resolve({
        appId: row.native.appId,
        installTeamId: row.native.teamId,
        userTeamId:
          row.native.owner === null
            ? (row.native.senderTeamId ?? row.native.teamId)
            : (row.native.owner.teamId ?? row.native.teamId),
        slackUserId: row.native.owner?.userId ?? row.native.senderUserId,
        enterpriseId: row.native.enterpriseId,
      }),
    // The gate reads off or unavailable: retry, never read the computer.
    isGateRefusal: (reason) =>
      reason === 'not_enabled' || reason === 'slack_unavailable',
    openSession: (input) => deps.openSession(input),
    // The owner's line is looked up here, before any post is reserved, so
    // a post's send never waits on Slack for a name (CAN-9800).
    credential: async (row) => {
      const token = await deps.botToken(row.native.teamId, row.native.appId);
      if (token !== null) {
        await deps.attribution.resolve(
          slackAttributionOwner(token, row.target, {
            userId: row.userId,
            agent: { kind: 'orchestrator' },
          }),
        );
      }
      return token;
    },
    egress: slackReplyEgress(deps.slack, deps.attribution),
    postKey: (key, slot) => `${key.teamId}/${key.appId}/${key.eventId}:${slot}`,
    findHandoff: (reply) =>
      findTaskHandoff(reply, deps.dispatchActionToolNames),
    dispatchActionToolNames: deps.dispatchActionToolNames,
    copy: {
      replyBodyMax: SLACK_REPLY_BODY_MAX,
      statusLineMax: SLACK_STATUS_LINE_MAX,
      render: (markdown, budget) => formatSlackReplyBody(markdown, budget),
      truncationNote: () => truncationNoteText(deps.copy),
      handoffNote: (title) => handoffNoteText(deps.copy, title),
      // The attribution line names whose agent answers, so only a post
      // that needs the sender to act mentions them.
      prefix: () => '',
      attentionPrefix: (row) =>
        attentionPrefix(row.native.senderUserId, surfaceOf(row.native)),
      // The owner's id comes from the row, never from the answer: only the
      // token is replaced, so the answer can't mention anyone else. Only its
      // first use pings the owner; a token echoed again stays plain text. On
      // a row that isn't ambient the sender is the owner.
      addressOwner: (row, text) =>
        text.replace(
          SLACK_OWNER_MENTION_TOKEN,
          `<@${row.native.owner?.userId ?? row.native.senderUserId}>`,
        ),
      approval: (row) =>
        approvalStatusText(
          deps.copy,
          row.native.senderUserId,
          surfaceOf(row.native),
        ),
      status: (row, kind) => {
        switch (kind) {
          case 'deadline':
            return deadlineStatusText(deps.copy);
          case 'turn_stopped':
            return turnStoppedStatusText(deps.copy);
          case 'not_found':
            return notFoundStatusText(surfaceOf(row.native));
        }
      },
      statusLine: formatSlackStatusLine,
      cardText,
      cardBase,
      trackingLine: (kind) => {
        switch (kind) {
          case 'stopped':
            return trackingStoppedLine();
          case 'finished':
            return trackingFinishedLine();
          case 'superseded':
            return trackingSupersededLine();
          case 'expired':
            return trackingExpiredLine(deps.copy);
          case 'approval':
            return trackingApprovalLine(deps.copy);
          case 'over_cap':
            return trackingOverCapLine(deps.copy);
        }
      },
      trackingExpiredPost: () => trackingExpiredPostText(deps.copy),
      trackingTurnStopped: () => trackingTurnStoppedText(deps.copy),
    },
    logger: deps.logger,
    now: () => deps.now(),
    sleep: (ms, signal) => deps.sleep(ms, signal),
    newToken: () => deps.newToken(),
  };
}
