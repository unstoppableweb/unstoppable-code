import 'server-only';
import { createHash } from 'node:crypto';
import type { ChannelId, ConversationAddress } from './contract';

const PART_SEPARATOR = '\u001f';

export interface ChannelEventKey {
  readonly channel: ChannelId;
  readonly realm: string;
  readonly eventKey: string;
}

export function isChannelIdentifier(value: string): boolean {
  return /^[\x21-\x7e]{1,128}$/.test(value);
}

function derivedUuid(purpose: string, ...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update([purpose, ...parts].join(PART_SEPARATOR), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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

export function channelCommandId(key: ChannelEventKey): string {
  return derivedUuid(
    'canopy-channel-command-v1',
    key.channel,
    key.realm,
    key.eventKey,
  );
}

export function channelPostKey(key: ChannelEventKey, slot: string): string {
  return derivedUuid(
    'canopy-channel-post-v1',
    key.channel,
    key.realm,
    key.eventKey,
    slot,
  );
}
