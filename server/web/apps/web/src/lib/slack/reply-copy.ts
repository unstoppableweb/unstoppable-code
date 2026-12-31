import 'server-only';
import { isSlackId } from './bot-installs';
import {
  escapeSlackText,
  type SlackCopyContext,
  type SlackCopySurface,
} from './dispatch-copy';

export function senderMention(senderUserId: string): string {
  return isSlackId(senderUserId) ? `<@${senderUserId}> ` : '';
}

export function attentionPrefix(
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return surface === 'dm' ? '' : senderMention(senderUserId);
}

function product(context: SlackCopyContext): string {
  return escapeSlackText(context.product);
}

export function approvalStatusText(
  context: SlackCopyContext,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  return `${attentionPrefix(senderUserId, surface)}Waiting for your approval in ${product(context)} on your computer.`;
}

export function deadlineStatusText(context: SlackCopyContext): string {
  return `Still running. Check ${product(context)} on your computer for the reply.`;
}

export function turnStoppedStatusText(context: SlackCopyContext): string {
  return `The Bot stopped before it replied. Check ${product(context)} on your computer.`;
}

export function notFoundStatusText(surface: SlackCopySurface): string {
  const again = surface === 'dm' ? 'Message me again' : 'Mention me again';
  return `Couldn't find this request on your computer anymore. ${again} if you still need help.`;
}

export function truncationNoteText(context: SlackCopyContext): string {
  return `_The rest of this reply is in ${product(context)} on your computer._`;
}

export function handoffNoteText(
  context: SlackCopyContext,
  title: string | null,
): string {
  return title === null
    ? `Started a task in ${product(context)} on your computer.`
    : `Started a task in ${product(context)} on your computer: *${title}*`;
}

export const SLACK_STATUS_LABEL = '*Status:*';

export function statusLineText(line: string): string {
  return `${SLACK_STATUS_LABEL} ${line}`;
}

export function trackingStoppedLine(): string {
  return 'Stopped following this work, as you asked.';
}

export function trackingFinishedLine(): string {
  return 'No longer following this work.';
}

export function trackingSupersededLine(): string {
  return 'A newer request in this thread is following this work now.';
}

export function trackingExpiredLine(context: SlackCopyContext): string {
  return `Stopped following this work after 72 hours. Check ${product(context)} on your computer for updates.`;
}

export function trackingApprovalLine(context: SlackCopyContext): string {
  return `Waiting for your approval in ${product(context)} on your computer.`;
}

export function trackingOverCapLine(context: SlackCopyContext): string {
  return `More updates are in ${product(context)} on your computer.`;
}

export function trackingExpiredPostText(context: SlackCopyContext): string {
  return `Stopped following this work after 72 hours. Check ${product(context)} on your computer for updates.`;
}

export function trackingTurnStoppedText(context: SlackCopyContext): string {
  return `The Bot stopped before it finished an update on this work. Check ${product(context)} on your computer.`;
}
