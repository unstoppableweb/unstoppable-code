// ---------------------------------------------------------------------------
// What the core posts in Telegram (CAN-9005), worded for Telegram and escaped
// as Telegram HTML. Every value from outside this file is escaped first, and
// the only markup is built here.
//
// Telegram has no message only one person sees, so the adapter sends a
// status or setup notice for a group mention to the sender's private chat
// with the bot instead (`adapter.ts`). In a private chat only the sender is
// there; the wording says "message me" there and "mention me" in a group.
// Replies in a group answer the person's message as a Telegram reply, so no
// post needs a mention prefix.
//
// The setup notice for an unlinked sender is the approved F2 copy
// (CAN-9002 mockups): it names Settings → Connections and the Connect button
// on the Telegram row, which exist.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import {
  CHANNEL_UNNAMED_COMPUTER,
  type ChannelCopy,
  type ChannelSurface,
} from '@/lib/messaging-channels/core/contract';
import { escapeTelegramHtml, markdownToTelegramHtml } from './format';

/** Settings → Connections, where the Telegram row lives. */
export const TELEGRAM_CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

/** Three messages' worth: `postKeyed` splits a reply at Telegram's limit. */
export const TELEGRAM_REPLY_BODY_MAX = 12_000;
/** The longest status line a card shows. */
const STATUS_LINE_MAX = 200;
/** The longest computer name a status shows. */
const COMPUTER_NAME_MAX = 80;
/** The label in front of a card's status line; fixed, `cardBase` cuts at it. */
const STATUS_LABEL = '<b>Status:</b>';

export interface TelegramCopyContext {
  /** The brand's display name. */
  readonly product: string;
  /** The brand's web origin, without a trailing slash. */
  readonly origin: string;
}

function link(url: string, text: string): string {
  return `<a href="${escapeTelegramHtml(url).replaceAll('"', '&quot;')}">${escapeTelegramHtml(text)}</a>`;
}

function again(surface: ChannelSurface): string {
  return surface === 'dm' ? 'message me again' : 'mention me again';
}

function againSentence(surface: ChannelSurface): string {
  return surface === 'dm' ? 'Message me again' : 'Mention me again';
}

/** A computer's name for a status: one line, cut and escaped. */
export function telegramComputerLabel(name: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (cleaned === '' || name === CHANNEL_UNNAMED_COMPUTER)
    return 'Your computer';
  return escapeTelegramHtml(
    Array.from(cleaned).slice(0, COMPUTER_NAME_MAX).join(''),
  );
}

/** Greetings for a message with nothing to do in it. */
export const TELEGRAM_GREETINGS: readonly string[] = [
  '👋 Hi! What can I do for you?',
  '👋 Hey, what are we working on today?',
  "👋 Hi there. Ask me anything and I'll get your computer on it.",
  '👋 Hello! What should I look into?',
];

/** The note a file the bot can't read is sent with. */
export const TELEGRAM_ATTACHMENT_NOTE =
  "[Telegram attachment: their message has a file attached, such as a photo, and only the text reaches you. You can't open it. If the request depends on it, ask them to describe it or paste the text.]";

/** The note a group mention is sent with. */
export const TELEGRAM_GROUP_NOTE =
  '[Telegram group: they mentioned you in a group chat, and everyone in it reads your reply. Never post secrets or file contents they did not ask for.]';

/** Model Markdown as Telegram HTML, cut to `budget` source characters. */
export function renderTelegramReply(
  markdown: string,
  budget: number,
): { readonly body: string; readonly truncated: boolean } {
  if (markdown.length <= budget)
    return { body: markdownToTelegramHtml(markdown), truncated: false };
  const cut = markdown.slice(0, budget);
  const line = cut.lastIndexOf('\n');
  const source = line > budget / 2 ? cut.slice(0, line) : cut;
  return { body: markdownToTelegramHtml(source), truncated: true };
}

export function createTelegramCopy(context: TelegramCopyContext): ChannelCopy {
  const product = escapeTelegramHtml(context.product);
  const connections = `${context.origin}${TELEGRAM_CONNECTIONS_PATH}`;
  const settingsLink = link(connections, 'Settings → Connections');
  return {
    stale: (surface) =>
      `I missed this message. ${againSentence(surface)} if you still need help.`,
    offline: (name, surface) =>
      `${telegramComputerLabel(name)} is offline, so I can't answer yet. It's the computer connected to Telegram. Open ${product} on it, then ${again(surface)}, or change the computer in ${settingsLink}.`,
    threadRefused: (surface) =>
      surface === 'dm'
        ? "Couldn't pick up this conversation on your computer. Send me a new message to start over."
        : "Couldn't pick up this conversation on your computer. Mention me in a new message to start over.",
    desktopRefused: (surface) =>
      `Your computer couldn't start this request. Open ${product} on it and check that the ${ORCHESTRATOR_LABEL} can run, then ${again(surface)}.`,
    gaveUp: (surface) =>
      `Couldn't reach your computer just now. ${againSentence(surface)} in a few minutes.`,
    greeting: (eventKey) => {
      const digest = createHash('sha256').update(eventKey, 'utf8').digest();
      return (
        TELEGRAM_GREETINGS[
          digest.readUInt32BE(0) % TELEGRAM_GREETINGS.length
        ] ??
        TELEGRAM_GREETINGS[0] ??
        ''
      );
    },
    setupNotice: (notice, surface) => {
      switch (notice.kind) {
        case 'connect':
          return `This Telegram account isn't connected to a computer yet. In ${product}, go to ${settingsLink} and select Connect next to Telegram.`;
        case 'reconnect':
          return `Telegram was disconnected from your computer. In ${product}, go to ${settingsLink} and select Connect next to Telegram, then ${again(surface)}.`;
        case 'paused':
          return `Telegram is paused for your account. Select Resume on the Telegram row in ${settingsLink}, then ${again(surface)}.`;
        case 'gate_off':
          return `Your computer isn't listening for Telegram messages. In ${product} on that computer, go to Settings → Connections and select Turn on next to Telegram.`;
        case 'update':
          return `Your computer needs the latest version of ${product} to answer Telegram messages. Update the app, then ${again(surface)}.`;
        case 'not_available':
          return "Telegram requests aren't available for your account yet.";
      }
    },
    compose: (prepared, input) => {
      const parts: string[] = [];
      if (input.kind === 'mention') parts.push(TELEGRAM_GROUP_NOTE);
      if (input.fileCount > 0) parts.push(TELEGRAM_ATTACHMENT_NOTE);
      if (prepared !== '') parts.push(prepared);
      return parts.join('\n\n');
    },
    // Telegram has no session title.
    sessionTitle: () => null,
    replyBodyMax: TELEGRAM_REPLY_BODY_MAX,
    statusLineMax: STATUS_LINE_MAX,
    render: renderTelegramReply,
    truncationNote: () =>
      `<i>The rest of this reply is in ${product} on your computer.</i>`,
    handoffNote: (title) =>
      title === null
        ? `Started a task in ${product} on your computer.`
        : `Started a task in ${product} on your computer: <b>${title}</b>`,
    handoffTitle: (title) => escapeTelegramHtml(title),
    mentionPrefix: () => '',
    approval: () => `Waiting for your approval in ${product} on your computer.`,
    status: (_target, surface, kind) => {
      switch (kind) {
        case 'deadline':
          return `Still running. Check ${product} on your computer for the reply.`;
        case 'turn_stopped':
          return `The ${ORCHESTRATOR_LABEL} stopped before it replied. Check ${product} on your computer.`;
        case 'not_found':
          return `Couldn't find this request on your computer anymore. ${againSentence(surface)} if you still need help.`;
      }
    },
    statusLine: (raw) => {
      const line = raw.replace(/\s+/g, ' ').trim();
      return escapeTelegramHtml(
        Array.from(line).slice(0, STATUS_LINE_MAX).join(''),
      );
    },
    cardText: (base, line) =>
      line === undefined ? base : `${base}\n\n${STATUS_LABEL} ${line}`,
    cardBase: (text, edited) => {
      if (!edited) return text;
      const at = text.lastIndexOf(`\n\n${STATUS_LABEL} `);
      if (at < 0 || text.indexOf('\n', at + 2) >= 0) return text;
      return text.slice(0, at);
    },
    trackingLine: (kind) => {
      switch (kind) {
        case 'stopped':
          return 'Stopped following this work, as you asked.';
        case 'finished':
          return 'No longer following this work.';
        case 'superseded':
          return 'A newer request here is following this work now.';
        case 'expired':
          return `Stopped following this work after 72 hours. Check ${product} on your computer for updates.`;
        case 'approval':
          return `Waiting for your approval in ${product} on your computer.`;
        case 'over_cap':
          return `More updates are in ${product} on your computer.`;
      }
    },
    trackingExpiredPost: () =>
      `Stopped following this work after 72 hours. Check ${product} on your computer for updates.`,
    trackingTurnStopped: () =>
      `The ${ORCHESTRATOR_LABEL} stopped before it finished an update on this work. Check ${product} on your computer.`,
  };
}
