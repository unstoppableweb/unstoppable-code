import 'server-only';
import { createHash } from 'node:crypto';
import { DESKTOP_DOWNLOAD_PATH } from '@canopy/ui-app/external-agents/paths';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { SLACK_UNNAMED_COMPUTER } from './link/computer-name';

export const SLACK_CONNECT_PATH = '/slack/connect';
export const SLACK_CHANGE_COMPUTER_PATH = `${SLACK_CONNECT_PATH}?change=1`;

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

const MAX_COMPUTER_NAME_LENGTH = 80;

export interface SlackCopyContext {
  readonly product: string;
  readonly origin: string;
}

export function escapeSlackText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function link(url: string, text: string): string {
  return `<${url}|${escapeSlackText(text)}>`;
}

export type SlackCopySurface = 'thread' | 'dm';

function againPhrase(surface: SlackCopySurface): string {
  return surface === 'dm' ? 'message me again' : 'mention me again';
}

export type SlackSetupNoticeKind =
  | 'connect'
  | 'reconnect'
  | 'paused'
  | 'gate_off'
  | 'update'
  | 'not_available';

export function setupNoticeText(
  context: SlackCopyContext,
  notice:
    | { readonly kind: Exclude<SlackSetupNoticeKind, 'paused'> }
    | { readonly kind: 'paused'; readonly connectionExternalId: string },
  surface: SlackCopySurface,
): string {
  const product = escapeSlackText(context.product);
  const again = againPhrase(surface);
  const connect = `${context.origin}${SLACK_CONNECT_PATH}`;
  switch (notice.kind) {
    case 'connect':
      return [
        `To ask me things, connect Slack to ${product}.`,
        `1. ${link(`${context.origin}${DESKTOP_DOWNLOAD_PATH}`, `Download ${context.product}`)} and log in.`,
        `2. ${link(connect, 'Connect Slack')} and choose your computer.`,
        `Then ${again}.`,
      ].join('\n');
    case 'reconnect':
      return `Slack was disconnected from ${product}. ${link(connect, 'Connect Slack')} again and choose your computer, then ${again}.`;
    case 'paused':
      return `Slack is paused for your account. ${link(
        `${context.origin}${CONNECTIONS_PATH}`,
        'Resume Slack',
      )} in Settings → Connections, then ${again}.`;
    case 'gate_off':
      return `Your computer isn't listening for Slack mentions. In ${product} on that computer, go to Settings → Connections and select Turn on next to your Slack workspace.`;
    case 'update':
      return surface === 'dm'
        ? `Your computer needs the latest version of ${product} to answer Slack messages. Update the app, then message me again.`
        : `Your computer needs the latest version of ${product} to answer Slack mentions. Update the app, then mention me again.`;
    case 'not_available':
      return "Slack requests aren't available for your account yet.";
  }
}

export function computerLabel(name: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (cleaned === '' || name === SLACK_UNNAMED_COMPUTER) return 'Your computer';
  return escapeSlackText(
    Array.from(cleaned).slice(0, MAX_COMPUTER_NAME_LENGTH).join(''),
  );
}

export function offlineStatusText(
  context: SlackCopyContext,
  computerName: string,
  surface: SlackCopySurface,
): string {
  return `${computerLabel(computerName)} is offline, so I can't answer yet. It's the computer linked to Slack. Open ${escapeSlackText(context.product)} on it, then ${againPhrase(surface)}, or ${link(`${context.origin}${SLACK_CHANGE_COMPUTER_PATH}`, 'switch to another computer')}.`;
}

export function staleStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? 'I missed this message. Message me again if you still need help.'
    : 'I missed this message. Mention me again if you still need help.';
}

export function threadRefusedStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? "Couldn't pick up this conversation on your computer. Send me a new message to start over."
    : "Couldn't pick up this thread on your computer. Start a new thread and mention me there.";
}

export function desktopRefusedStatusText(
  context: SlackCopyContext,
  surface: SlackCopySurface,
): string {
  return `Your computer couldn't start this request. Open ${escapeSlackText(context.product)} on it and check that the Bot can run, then ${againPhrase(surface)}.`;
}

export function busyStatusText(): string {
  return "I'm still working on an earlier request, so messages you send here won't reach me until I'm done. Send them again then.";
}

export function gaveUpStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? "Couldn't reach your computer just now. Message me again in a few minutes."
    : "Couldn't reach your computer just now. Mention me again in a few minutes.";
}

export const SLACK_GREETINGS: readonly string[] = [
  '👋 Hello there, how can I help you?',
  '👋 Hi! What can I do for you?',
  '👋 Hey, what are we working on today?',
  "👋 Hi there. Ask me anything and I'll get your computer on it.",
  '👋 Hello! What should I look into?',
  "👋 Hey there. What's on your mind?",
];

export function greetingText(eventId: string): string {
  const digest = createHash('sha256').update(eventId, 'utf8').digest();
  return (
    SLACK_GREETINGS[digest.readUInt32BE(0) % SLACK_GREETINGS.length] ??
    SLACK_GREETINGS[0]
  );
}
