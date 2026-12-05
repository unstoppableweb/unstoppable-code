// ---------------------------------------------------------------------------
// What the Slack dispatch worker (CAN-7607) says in Slack. In a channel
// thread, setup notices and statuses are ephemeral: only the sender sees
// them, and the greeting for a bare mention is the worker's only in-thread
// post. In a direct message to the bot (CAN-8124) only the sender is there,
// so everything is an in-thread message without the `<@sender>` prefix, and
// the wording says "message me" instead of "mention me". Links use Slack's
// `<url|text>` form; every value from outside this file is escaped first.
//
// The product name and origin are the bot's fixed brand (`SLACK_BOT_BRAND_ID`
// in `dispatch-composition.ts`): the worker has no request to read a host from.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { DESKTOP_DOWNLOAD_PATH } from '@canopy/ui-app/external-agents/paths';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { SLACK_UNNAMED_COMPUTER } from './link/computer-name';

/**
 * Where the bot sends people to link Slack. Without an intent this opens
 * Settings → Connections in its connect state (`app/slack/connect/route.ts`).
 */
export const SLACK_CONNECT_PATH = '/slack/connect';
/** Connections with Change computer open on the link (see the route). */
export const SLACK_CHANGE_COMPUTER_PATH = `${SLACK_CONNECT_PATH}?change=1`;

/** Settings → Connections, where Slack's row has Pause, Resume and Turn on. */
const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

/** The longest computer name a status shows. */
const MAX_COMPUTER_NAME_LENGTH = 80;

export interface SlackCopyContext {
  /** The brand's display name. */
  readonly product: string;
  /** The brand's web origin, without a trailing slash. */
  readonly origin: string;
}

/** Escapes the three characters Slack's text format reserves. */
export function escapeSlackText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function link(url: string, text: string): string {
  return `<${url}|${escapeSlackText(text)}>`;
}

/**
 * Where the text is read: a channel thread (`thread`) or a direct message to
 * the bot (`dm`, CAN-8124).
 */
export type SlackCopySurface = 'thread' | 'dm';

/** "mention me again" in a thread, "message me again" in a DM. */
function againPhrase(surface: SlackCopySurface): string {
  return surface === 'dm' ? 'message me again' : 'mention me again';
}

/** Why a sender gets a setup notice; one copy each. */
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
    // Pause and Resume live on the Slack row in Settings → Connections
    // (CAN-9004), so the link goes there.
    case 'paused':
      return `Slack is paused for your account. ${link(
        `${context.origin}${CONNECTIONS_PATH}`,
        'Resume Slack',
      )} in Settings → Connections, then ${again}.`;
    // The real control (CAN-9004): the Turn on button on the Slack row in
    // Settings → Connections, on that computer. There is no switch.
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

/**
 * A computer's name as a status shows it: control characters removed, cut to
 * 80 characters and escaped. The resolver's fallback name reads "Your computer".
 */
export function computerLabel(name: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (cleaned === '' || name === SLACK_UNNAMED_COMPUTER) return 'Your computer';
  return escapeSlackText(
    Array.from(cleaned).slice(0, MAX_COMPUTER_NAME_LENGTH).join(''),
  );
}

/** The sender's linked computer is offline. */
export function offlineStatusText(
  context: SlackCopyContext,
  computerName: string,
  surface: SlackCopySurface,
): string {
  return `${computerLabel(computerName)} is offline, so I can't answer yet. It's the computer linked to Slack. Open ${escapeSlackText(context.product)} on it, then ${againPhrase(surface)}, or ${link(`${context.origin}${SLACK_CHANGE_COMPUTER_PATH}`, 'switch to another computer')}.`;
}

/** The message waited too long to be sent. */
export function staleStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? 'I missed this message. Message me again if you still need help.'
    : 'I missed this message. Mention me again if you still need help.';
}

/** The computer couldn't continue this thread's conversation. */
export function threadRefusedStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? "Couldn't pick up this conversation on your computer. Send me a new message to start over."
    : "Couldn't pick up this thread on your computer. Start a new thread and mention me there.";
}

/** The computer refused the message for a reason that isn't the thread. */
export function desktopRefusedStatusText(
  context: SlackCopyContext,
  surface: SlackCopySurface,
): string {
  return `Your computer couldn't start this request. Open ${escapeSlackText(context.product)} on it and check that the Orchestrator can run, then ${againPhrase(surface)}.`;
}

/** Every attempt to reach the computer failed. */
export function gaveUpStatusText(surface: SlackCopySurface): string {
  return surface === 'dm'
    ? "Couldn't reach your computer just now. Message me again in a few minutes."
    : "Couldn't reach your computer just now. Mention me again in a few minutes.";
}

/** Greetings for a mention, or a DM, with nothing to do in it. */
export const SLACK_GREETINGS: readonly string[] = [
  '👋 Hello there, how can I help you?',
  '👋 Hi! What can I do for you?',
  '👋 Hey, what are we working on today?',
  "👋 Hi there. Ask me anything and I'll get your computer on it.",
  '👋 Hello! What should I look into?',
  "👋 Hey there. What's on your mind?",
];

/**
 * The greeting for one event: addressed to the sender in a thread, plain in a
 * DM. The pick is a hash of the event ID, so a retry posts the same line.
 */
export function greetingText(
  eventId: string,
  senderUserId: string,
  surface: SlackCopySurface,
): string {
  const digest = createHash('sha256').update(eventId, 'utf8').digest();
  const line =
    SLACK_GREETINGS[digest.readUInt32BE(0) % SLACK_GREETINGS.length] ??
    SLACK_GREETINGS[0];
  return surface === 'dm' ? line : `<@${senderUserId}> ${line}`;
}
