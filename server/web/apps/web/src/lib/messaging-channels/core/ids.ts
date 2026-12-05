// ---------------------------------------------------------------------------
// Keys and derived IDs for messages on the channel-neutral tables (CAN-9003).
//
// A message is keyed by its channel, realm and the provider's event key. The
// IDs it is sent under are derived so every retry and every worker pod sends
// the same ones: the computer dedupes on `chatId` + `userMessageId`, so a
// resend never starts a second turn. Each is a lowercase, version 8 UUID of a
// SHA-256 over a purpose and its parts, joined with U+001F, which no channel
// identifier may contain (`isChannelIdentifier`).
//
// The tab (`chatId`) is a function of exactly the channel, realm,
// conversation, root thread and sender: one tab per sender per thread. It
// takes nothing else, so no event field can steer a message into another
// person's tab. Slack keeps its own derivations (`lib/slack/dispatch-ids.ts`)
// so its existing tabs keep their IDs.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { ChannelId, ConversationAddress } from './contract';

const PART_SEPARATOR = '\u001f';

/** The key a message row, and the jobs naming it, are addressed by. */
export interface ChannelEventKey {
  readonly channel: ChannelId;
  readonly realm: string;
  readonly eventKey: string;
}

/**
 * Whether `value` may be a realm, conversation, thread, message, sender or
 * event key: 1 to 128 printable ASCII characters, no spaces. It keeps the
 * derivation and encryption separators out of every key.
 */
export function isChannelIdentifier(value: string): boolean {
  return /^[\x21-\x7e]{1,128}$/.test(value);
}

/** A version 8 UUID from a hash of its parts: stable across retries. */
function derivedUuid(purpose: string, ...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update([purpose, ...parts].join(PART_SEPARATOR), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The sender's tab for one conversation thread. */
export function channelTabChatId(address: ConversationAddress): string {
  return derivedUuid(
    'canopy-channel-tab-v1',
    address.channel,
    address.realm,
    address.conversationId,
    address.threadId,
    address.senderId,
  );
}

/**
 * The message ID of one app message, keyed on the message rather than the
 * event, so a second event for the same message dedupes.
 */
export function channelUserMessageId(
  address: Pick<ConversationAddress, 'channel' | 'realm' | 'conversationId'>,
  messageId: string,
): string {
  return derivedUuid(
    'canopy-channel-message-v1',
    address.channel,
    address.realm,
    address.conversationId,
    messageId,
  );
}

/** The chat command ID for one event, stable across retries. */
export function channelCommandId(key: ChannelEventKey): string {
  return derivedUuid(
    'canopy-channel-command-v1',
    key.channel,
    key.realm,
    key.eventKey,
  );
}

/**
 * The key a post in one of an event's slots is tagged with, which a later
 * copy reads back. Derived like the other IDs, so no realm or event key can
 * make two posts share one.
 */
export function channelPostKey(key: ChannelEventKey, slot: string): string {
  return derivedUuid(
    'canopy-channel-post-v1',
    key.channel,
    key.realm,
    key.eventKey,
    slot,
  );
}
