import type {
  ChannelCopy,
  ChannelRenderedText,
} from '@/lib/messaging-channels/core/contract';
import { CHANNEL_UNNAMED_COMPUTER } from '@/lib/messaging-channels/core/contract';

export const WEBHOOK_REPLY_BODY_MAX = 16_000;

const WEBHOOK_STATUS_LINE_MAX = 300;

const MAX_COMPUTER_NAME_LENGTH = 80;

function computerLabel(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (cleaned === '' || name === CHANNEL_UNNAMED_COMPUTER)
    return 'Your computer';
  return Array.from(cleaned).slice(0, MAX_COMPUTER_NAME_LENGTH).join('');
}

function oneLine(value: string, max: number): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return Array.from(line).slice(0, max).join('');
}

function cut(text: string, budget: number): ChannelRenderedText {
  const characters = Array.from(text);
  if (characters.length <= budget) return { body: text, truncated: false };
  return {
    body: characters.slice(0, Math.max(0, budget)).join(''),
    truncated: true,
  };
}

export function createWebhookCopy(context: {
  readonly product: string;
}): ChannelCopy {
  const { product } = context;
  return {
    stale: () => 'This message waited too long and was skipped. Send it again.',
    offline: (computerName) =>
      `${computerLabel(computerName)} is offline, so this message wasn't sent. Open ${product} on it and send the message again.`,
    threadRefused: () =>
      "Couldn't continue this conversation on your computer. Send the message without a conversation ID to start a new one.",
    desktopRefused: () =>
      `Your computer couldn't start this request. Open ${product} on it, check that it's listening for webhook messages, and send the message again.`,
    busy: () =>
      "Your computer is still working on an earlier message in this conversation, so it can't take this one yet. Send it again when that work is done.",
    gaveUp: () =>
      "Couldn't reach your computer just now. Send the message again in a few minutes.",
    greeting: () =>
      'The message was empty. Send some text for your computer to work on.',
    setupNotice: (notice) => {
      switch (notice.kind) {
        case 'connect':
        case 'reconnect':
          return 'This token no longer works. Create a new one in Settings → Connections.';
        case 'paused':
          return 'Webhook messages are paused for your account.';
        case 'gate_off':
          return `Your computer isn't listening for webhook messages. In ${product} on that computer, go to Settings → Connections and select Turn on next to Webhook.`;
        case 'update':
          return `Update ${product} on your computer to use webhook messages.`;
        case 'not_available':
          return "Webhook messages aren't available for your account right now.";
      }
    },
    compose: (prepared) => prepared,
    sessionTitle: (prepared) => {
      const title = oneLine(prepared, 60);
      return title === '' ? null : title;
    },
    replyBodyMax: WEBHOOK_REPLY_BODY_MAX,
    statusLineMax: WEBHOOK_STATUS_LINE_MAX,
    render: (markdown, budget) => cut(markdown, budget),
    truncationNote: () => '\n\n(The reply was cut to fit.)',
    handoffNote: (title) =>
      title === null
        ? '\n\nThis started a task on your computer. Its result comes as another message.'
        : `\n\nThis started the task "${title}" on your computer. Its result comes as another message.`,
    handoffTitle: (title) => oneLine(title, 120),
    mentionPrefix: () => '',
    approval: () =>
      'Your computer needs your approval to continue. Answer in the app on your computer.',
    status: (_target, _surface, kind) => {
      switch (kind) {
        case 'deadline':
          return 'Your computer took too long to answer, so this message stopped waiting.';
        case 'turn_stopped':
          return 'The work on your computer stopped before it answered.';
        case 'not_found':
          return "Couldn't find this message's answer on your computer.";
      }
    },
    statusLine: (raw) => oneLine(raw, WEBHOOK_STATUS_LINE_MAX),
    cardText: (base, line) => (line === undefined ? base : `${base}\n${line}`),
    cardBase: (text) => text,
    trackingLine: (kind) => `Status: ${kind.replace('_', ' ')}`,
    trackingExpiredPost: () => 'Stopped following this work.',
    trackingTurnStopped: () =>
      'The work on your computer stopped before it answered.',
  };
}
