// ---------------------------------------------------------------------------
// What the Discord bot says (CAN-9007), worded for the channel core.
//
// In a server, statuses and setup notices are for the sender alone: the
// egress sends them as a DM (or an ephemeral follow-up for `/ask`), so they
// don't start with a mention. Visible posts in a thread start with the
// sender's mention; in a DM nothing does. Links use Discord's Markdown, and
// every value from outside this file is escaped first.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import {
  CHANNEL_UNNAMED_COMPUTER,
  type ChannelCopy,
  type ChannelReplyTarget,
  type ChannelSurface,
  type ChannelTrackingLine,
} from '@/lib/messaging-channels/core/contract';
import type { ChannelSetupNotice } from '@/lib/messaging-channels/core/ports';
import {
  DISCORD_MESSAGE_MAX,
  escapeDiscordText,
  renderDiscordMarkdown,
  senderMention,
} from './text';

/** The product a post names and the origin its links open. */
export interface DiscordCopyContext {
  readonly product: string;
  /** The web origin, without a trailing slash. */
  readonly origin: string;
}

/** Settings → Connections, where the Discord row is. */
export const DISCORD_CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

const MAX_COMPUTER_NAME_LENGTH = 80;

/** The status label a tracked card's line starts with. */
export const DISCORD_STATUS_LABEL = '**Status:**';

/** Replies keep their body under this, so prefix and notes fit in 2,000. */
const REPLY_BODY_MAX = 1_800;
const STATUS_LINE_MAX = 200;

const GREETINGS: readonly string[] = [
  '👋 Hello there, how can I help you?',
  '👋 Hi! What can I do for you?',
  '👋 Hey, what are we working on today?',
  "👋 Hi there. Ask me anything and I'll get your computer on it.",
  '👋 Hello! What should I look into?',
  "👋 Hey there. What's on your mind?",
];

function againPhrase(surface: ChannelSurface): string {
  return surface === 'dm' ? 'message me again' : 'mention me again';
}

function againSentence(surface: ChannelSurface): string {
  return surface === 'dm' ? 'Message me again' : 'Mention me again';
}

/** A computer's name as a status shows it: cleaned, cut and escaped. */
export function discordComputerLabel(name: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (cleaned === '' || name === CHANNEL_UNNAMED_COMPUTER)
    return 'Your computer';
  return escapeDiscordText(
    Array.from(cleaned).slice(0, MAX_COMPUTER_NAME_LENGTH).join(''),
  );
}

/** One line, cleaned and cut, for a tracked card. */
function oneLine(raw: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return escapeDiscordText(Array.from(cleaned).slice(0, max).join(''));
}

function prefixFor(
  target: ChannelReplyTarget,
  surface: ChannelSurface,
): string {
  return surface === 'dm' ? '' : senderMention(target.senderId);
}

/** The note for a mention inside an existing thread. */
export const DISCORD_THREAD_REPLY_NOTE =
  "[Discord thread reply: they mentioned you inside an existing thread. Earlier messages in the thread aren't in this tab; use conversation.read if the request depends on them.]";

/** The note for a message with `fileCount` (at least 1) attachments. */
export function discordAttachmentNote(
  fileCount: number,
  hasText: boolean,
): string {
  const files = fileCount === 1 ? '1 file' : `${fileCount} files`;
  return hasText
    ? `[They attached ${files} to this message. You can't open attachments from Discord.]`
    : `[They sent ${files} and no text. You can't open attachments from Discord, so ask what they need.]`;
}

/** The Discord adapter's copy for one product and origin. */
export function createDiscordCopy(context: DiscordCopyContext): ChannelCopy {
  const product = escapeDiscordText(context.product);
  const connections = `${context.origin}${DISCORD_CONNECTIONS_PATH}`;
  const settingsLink = `[Settings → Connections](<${connections}>)`;
  return {
    stale: (surface) =>
      `I missed this message. ${againSentence(surface)} if you still need help.`,
    offline: (computerName, surface) =>
      `${discordComputerLabel(computerName)} is offline, so I can't answer yet. It's the computer linked to Discord. Open ${product} on it, then ${againPhrase(surface)}, or choose another computer in ${settingsLink}.`,
    threadRefused: (surface) =>
      surface === 'dm'
        ? "Couldn't pick up this conversation on your computer. Send me a new message to start over."
        : "Couldn't pick up this thread on your computer. Mention me in a new message to start over.",
    desktopRefused: (surface) =>
      `Your computer couldn't start this request. Open ${product} on it and check that the ${ORCHESTRATOR_LABEL} can run, then ${againPhrase(surface)}.`,
    gaveUp: (surface) =>
      `Couldn't reach your computer just now. ${againSentence(surface)} in a few minutes.`,
    greeting: (eventKey, target, surface) => {
      const digest = createHash('sha256').update(eventKey, 'utf8').digest();
      const line =
        GREETINGS[digest.readUInt32BE(0) % GREETINGS.length] ?? GREETINGS[0];
      return `${prefixFor(target, surface)}${line ?? ''}`;
    },
    setupNotice: (notice: ChannelSetupNotice, surface) => {
      const again = againPhrase(surface);
      switch (notice.kind) {
        case 'connect':
          return `This Discord account isn't connected to a computer yet. In ${product}, go to ${settingsLink} and select Connect next to Discord. Then ${again}.`;
        case 'reconnect':
          return `Discord was disconnected from ${product}. Go to ${settingsLink} and select Connect next to Discord, then ${again}.`;
        case 'paused':
          return `Discord is paused for your account. Resume it in ${settingsLink}, then ${again}.`;
        case 'gate_off':
          return `Your computer isn't listening for Discord messages. In ${product} on that computer, go to Settings → Connections and select Turn on next to Discord.`;
        case 'update':
          return `Your computer needs the latest version of ${product} to answer Discord messages. Update the app, then ${again}.`;
        case 'not_available':
          return "Discord requests aren't available for your account yet.";
      }
    },
    compose: (prepared, input) => {
      const notes: string[] = [];
      if (input.threadReply) notes.push(DISCORD_THREAD_REPLY_NOTE);
      if (input.fileCount > 0)
        notes.push(discordAttachmentNote(input.fileCount, prepared !== ''));
      return notes.length === 0
        ? prepared
        : [prepared, ...notes].filter((part) => part !== '').join('\n\n');
    },
    // Discord has no titled "working" status.
    sessionTitle: () => null,
    replyBodyMax: REPLY_BODY_MAX,
    statusLineMax: STATUS_LINE_MAX,
    render: (markdown, budget) =>
      renderDiscordMarkdown(markdown, Math.min(budget, DISCORD_MESSAGE_MAX)),
    truncationNote: () =>
      `-# The rest of this reply is in ${product} on your computer.`,
    handoffNote: (title) =>
      title === null
        ? `Started a task in ${product} on your computer.`
        : `Started a task in ${product} on your computer: **${title}**`,
    handoffTitle: (title) => oneLine(title, 120),
    mentionPrefix: prefixFor,
    approval: (target, surface) =>
      `${prefixFor(target, surface)}Waiting for your approval in ${product} on your computer.`,
    status: (target, surface, kind) => {
      const prefix = prefixFor(target, surface);
      switch (kind) {
        case 'deadline':
          return `${prefix}Still running. Check ${product} on your computer for the reply.`;
        case 'turn_stopped':
          return `${prefix}The ${ORCHESTRATOR_LABEL} stopped before it replied. Check ${product} on your computer.`;
        case 'not_found':
          return `${prefix}Couldn't find this request on your computer anymore. ${againSentence(surface)} if you still need help.`;
      }
    },
    statusLine: (raw) => oneLine(raw, STATUS_LINE_MAX),
    cardText: (base, line) =>
      line === undefined ? base : `${base}\n\n${DISCORD_STATUS_LABEL} ${line}`,
    cardBase: (text, edited) => {
      if (!edited) return text;
      const at = text.lastIndexOf(`\n\n${DISCORD_STATUS_LABEL} `);
      if (at < 0 || text.indexOf('\n', at + 2) >= 0) return text;
      return text.slice(0, at);
    },
    trackingLine: (kind: ChannelTrackingLine) => {
      switch (kind) {
        case 'stopped':
          return 'Stopped following this work, as you asked.';
        case 'finished':
          return 'No longer following this work.';
        case 'superseded':
          return 'A newer request in this thread is following this work now.';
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
    trackingTurnStopped: (target, surface) =>
      `${prefixFor(target, surface)}The ${ORCHESTRATOR_LABEL} stopped before it sent an update. Check ${product} on your computer.`,
  };
}
