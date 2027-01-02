import 'server-only';
import { createHash } from 'node:crypto';

const PART_SEPARATOR = '\u001f';

function derivedUuid(purpose: string, ...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update([purpose, ...parts].join(PART_SEPARATOR), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function slackTabChatId(input: {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly senderUserId: string;
}): string {
  return derivedUuid(
    'canopy-slack-tab-v1',
    input.teamId,
    input.channelId,
    input.threadTs,
    input.senderUserId,
  );
}

export function slackAgentThreadChatId(input: {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly ownerUserId: string;
  readonly sourceChatId: string;
}): string {
  return derivedUuid(
    'canopy-slack-agent-thread-v1',
    input.teamId,
    input.channelId,
    input.threadTs,
    input.ownerUserId,
    input.sourceChatId,
  );
}

export function slackUserMessageId(input: {
  readonly teamId: string;
  readonly channelId: string;
  readonly messageTs: string;
}): string {
  return derivedUuid(
    'canopy-slack-message-v1',
    input.teamId,
    input.channelId,
    input.messageTs,
  );
}

export function slackDispatchCommandId(input: {
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
}): string {
  return derivedUuid(
    'canopy-slack-command-v1',
    input.teamId,
    input.appId,
    input.eventId,
  );
}
