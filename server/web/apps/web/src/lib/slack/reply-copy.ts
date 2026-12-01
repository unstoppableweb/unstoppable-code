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
