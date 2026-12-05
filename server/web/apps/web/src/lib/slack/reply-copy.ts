// ---------------------------------------------------------------------------
// What the Slack reply worker (CAN-7608) says in the thread. Every post is
// visible to everyone in the thread and starts with a mention of the sender:
// CAN-7607's ephemeral statuses can't carry metadata or be read back, so a
// replay-safe post has to be a thread message. In a direct message to the
// bot (CAN-8124) only the sender is there, so nothing starts with a mention.
//
// The product name is the bot's fixed brand (`SLACK_BOT_BRAND_ID` in
// `dispatch-composition.ts`). Every value from outside this file is escaped.
// ---------------------------------------------------------------------------

import 'server-only';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { isSlackId } from './bot-installs';
import {
  escapeSlackText,
  type SlackCopyContext,
  type SlackCopySurface,
} from './dispatch-copy';

/**
 * The sender's mention, with its trailing space; empty when the stored ID
 * isn't a Slack ID, so nothing unchecked is ever interpolated.
 */
export function senderMention(senderUserId: string): string {
  return isSlackId(senderUserId) ? `<@${senderUserId}> ` : '';
}

/**
 * What a post starts with: the sender's mention in a thread, nothing in a DM
 * (CAN-8124).
 */
export function replyPrefix(
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return surface === 'dm' ? '' : senderMention(senderUserId);
}

function product(context: SlackCopyContext): string {
  return escapeSlackText(context.product);
}

/** The Orchestrator waits on an approval or an answer on the computer. */
export function approvalStatusText(
  context: SlackCopyContext,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return `${replyPrefix(senderUserId, surface)}Waiting for your approval in ${product(context)} on your computer.`;
}

/** The 2-hour deadline passed before a reply could be read. */
export function deadlineStatusText(
  context: SlackCopyContext,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return `${replyPrefix(senderUserId, surface)}Still running. Check ${product(context)} on your computer for the reply.`;
}

/** The turn failed, was cancelled, or ended with nothing to post. */
export function turnStoppedStatusText(
  context: SlackCopyContext,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return `${replyPrefix(senderUserId, surface)}The ${ORCHESTRATOR_LABEL} stopped before it replied. Check ${product(context)} on your computer.`;
}

/** The computer no longer has the request. */
export function notFoundStatusText(
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  const again = surface === 'dm' ? 'Message me again' : 'Mention me again';
  return `${replyPrefix(senderUserId, surface)}Couldn't find this request on your computer anymore. ${again} if you still need help.`;
}

/** Appended when the reply was cut to fit Slack. */
export function truncationNoteText(context: SlackCopyContext): string {
  return `_The rest of this reply is in ${product(context)} on your computer._`;
}

/** Appended when the turn started a task; `title` is already escaped. */
export function handoffNoteText(
  context: SlackCopyContext,
  title: string | null,
): string {
  return title === null
    ? `Started a task in ${product(context)} on your computer.`
    : `Started a task in ${product(context)} on your computer: *${title}*`;
}

// ---------------------------------------------------------------------------
// Work tracking (slack work tracking): the acknowledgment is a status card the
// worker edits in place. Card lines carry no mention: an edit notifies no one,
// and a mention in an edited message would read as a fresh ping in some
// clients. Every line here is fixed copy; a model's status line is escaped
// before it reaches `statusLineText`.
// ---------------------------------------------------------------------------

/**
 * The label in front of the card's status line. Once the card has been
 * edited, the worker finds its base text by cutting Slack's copy at the last
 * blank line followed by this label (`cardBase` in `reply.ts`), so it must
 * stay fixed.
 */
export const SLACK_STATUS_LABEL = '*Status:*';

/** The card's labelled status line; `line` is already escaped. */
export function statusLineText(line: string): string {
  return `${SLACK_STATUS_LABEL} ${line}`;
}

/** The card's last line after the asker reacted ✋. */
export function trackingStoppedLine(): string {
  return 'Stopped following this work, as you asked.';
}

/**
 * The card's last line once nothing is left to follow. It reads correctly
 * right after a final result and when no update ever arrived.
 */
export function trackingFinishedLine(): string {
  return 'No longer following this work.';
}

/** The card's last line after a newer request in the thread took over. */
export function trackingSupersededLine(): string {
  return 'A newer request in this thread is following this work now.';
}

/**
 * The card's last line after the 72-hour limit. The hours match
 * `SLACK_TRACKING_MAX_MS` in `reply.ts`; this file stays free of that import.
 */
export function trackingExpiredLine(context: SlackCopyContext): string {
  return `Stopped following this work after 72 hours. Check ${product(context)} on your computer for updates.`;
}

/** The card's line while an update turn waits on the asker's computer. */
export function trackingApprovalLine(context: SlackCopyContext): string {
  return `Waiting for your approval in ${product(context)} on your computer.`;
}

/** The card's line once the thread has used its update posts. */
export function trackingOverCapLine(context: SlackCopyContext): string {
  return `More updates are in ${product(context)} on your computer.`;
}

/**
 * The one post after the 72-hour limit. No mention: the limit isn't news the
 * asker needs to act on.
 */
export function trackingExpiredPostText(context: SlackCopyContext): string {
  return `Stopped following this work after 72 hours. Check ${product(context)} on your computer for updates.`;
}

/** The final post when the update turn that ended tracking failed. */
export function trackingTurnStoppedText(
  context: SlackCopyContext,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return `${replyPrefix(senderUserId, surface)}The ${ORCHESTRATOR_LABEL} stopped before it finished an update on this work. Check ${product(context)} on your computer.`;
}
