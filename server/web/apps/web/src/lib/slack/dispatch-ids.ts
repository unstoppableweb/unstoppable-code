// ---------------------------------------------------------------------------
// The IDs a Slack mention is sent under (CAN-7607), derived so every retry
// and every worker pod sends the same ones. The paired computer dedupes on
// `chatId` + `userMessageId`, so a resend never starts a second turn.
//
// Each is a lowercase, version 8 UUID of a SHA-256 over a purpose and its
// parts, joined with U+001F, which no Slack ID contains. That form passes the
// computer's ID check (`/^[a-z0-9][a-z0-9-]*$/`), which raw Slack IDs don't.
//
// The tab (`chatId`) is a function of exactly the install workspace, the
// channel, the root thread and the sender: one tab per sender per thread. It
// takes nothing else, so no event field can steer a mention into another
// person's tab. The dispatch golden pins that.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';

const PART_SEPARATOR = '\u001f';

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

/** The sender's tab for one Slack thread. */
export function slackTabChatId(input: {
  /** The install workspace the event arrived through. */
  readonly teamId: string;
  readonly channelId: string;
  /** The root of the thread. */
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

/**
 * The message ID of one Slack message, keyed on the message rather than the
 * event, so a second event for the same message dedupes.
 */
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

/** The chat command ID for one event, stable across retries. */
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
