import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type {
  ChannelVerifyResult,
  InboundMessage,
} from '@/lib/messaging-channels/core/contract';
import { snowflakeField } from './rest';
import { DISCORD_DM_REALM, interactionMessageId } from './text';

export const DISCORD_ASK_COMMAND = 'ask';
export const DISCORD_ASK_OPTION = 'question';

export const DISCORD_SIGNATURE_MAX_SKEW_MS = 5 * 60_000;

export const DISCORD_INTERACTION_TOKEN_TTL_MS = 14 * 60_000;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function discordPublicKey(hex: string): KeyObject | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, 'hex')]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return null;
  }
}

export function verifyDiscordInteraction(
  publicKey: KeyObject,
  headers: Headers,
  rawBody: string,
  now: Date,
): ChannelVerifyResult {
  const signature = headers.get('x-signature-ed25519');
  const timestamp = headers.get('x-signature-timestamp');
  if (signature === null || timestamp === null)
    return { ok: false, reason: 'missing_signature' };
  if (!/^[0-9a-fA-F]{128}$/.test(signature))
    return { ok: false, reason: 'malformed_signature' };
  if (!/^[0-9]{1,12}$/.test(timestamp))
    return { ok: false, reason: 'malformed_timestamp' };
  if (
    Math.abs(now.getTime() - Number(timestamp) * 1000) >
    DISCORD_SIGNATURE_MAX_SKEW_MS
  )
    return { ok: false, reason: 'stale_timestamp' };
  try {
    const valid = verify(
      null,
      Buffer.from(`${timestamp}${rawBody}`, 'utf8'),
      publicKey,
      Buffer.from(signature, 'hex'),
    );
    return valid ? { ok: true } : { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
}

export type DiscordInteraction =
  | { readonly kind: 'ping' }
  | {
      readonly kind: 'ask';
      readonly interactionId: string;
      readonly token: string;
      readonly guildId: string | null;
      readonly message: InboundMessage;
    }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'wrong_application'
        | 'not_installed_here'
        | 'unsupported_command'
        | 'unsupported_context';
    }
  | { readonly kind: 'ignored'; readonly reason: string };

function objectField(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

function stringField(value: unknown, name: string): string | null {
  const field = objectField(value, name);
  return typeof field === 'string' ? field : null;
}

function numberField(value: unknown, name: string): number | null {
  const field = objectField(value, name);
  return typeof field === 'number' ? field : null;
}

function questionOf(data: unknown): string {
  const options = objectField(data, 'options');
  if (!Array.isArray(options)) return '';
  for (const option of options) {
    if (stringField(option, 'name') === DISCORD_ASK_OPTION) {
      return stringField(option, 'value') ?? '';
    }
  }
  return '';
}

const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);

export function snowflakeTime(id: string): Date {
  const discordEpochMs = BigInt(1_420_070_400_000);
  return new Date(Number((BigInt(id) >> BigInt(22)) + discordEpochMs));
}

export function parseDiscordInteraction(
  rawBody: string,
  applicationId: string,
): DiscordInteraction {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { kind: 'ignored', reason: 'malformed' };
  }
  const type = numberField(body, 'type');
  if (type === 1) return { kind: 'ping' };
  if (snowflakeField(body, 'application_id') !== applicationId)
    return { kind: 'refused', reason: 'wrong_application' };
  if (type !== 2) return { kind: 'ignored', reason: 'not_a_command' };
  const data = objectField(body, 'data');
  if (stringField(data, 'name') !== DISCORD_ASK_COMMAND)
    return { kind: 'refused', reason: 'unsupported_command' };
  const interactionId = snowflakeField(body, 'id');
  const token = stringField(body, 'token');
  const channel = objectField(body, 'channel');
  const channelId =
    snowflakeField(body, 'channel_id') ?? snowflakeField(channel, 'id');
  if (
    interactionId === null ||
    token === null ||
    token === '' ||
    channelId === null
  )
    return { kind: 'ignored', reason: 'malformed' };
  const guildId = snowflakeField(body, 'guild_id');
  const context = numberField(body, 'context');
  const messageId = interactionMessageId(interactionId);
  if (guildId !== null) {
    const owners = objectField(body, 'authorizing_integration_owners');
    if (stringField(owners, '0') !== guildId)
      return { kind: 'refused', reason: 'not_installed_here' };
    const senderId = snowflakeField(
      objectField(objectField(body, 'member'), 'user'),
      'id',
    );
    if (senderId === null) return { kind: 'ignored', reason: 'malformed' };
    const channelType = numberField(channel, 'type');
    const parentId = snowflakeField(channel, 'parent_id');
    const inThread =
      channelType !== null &&
      THREAD_TYPES.has(channelType) &&
      parentId !== null;
    return {
      kind: 'ask',
      interactionId,
      token,
      guildId,
      message: {
        eventKey: interactionId,
        address: {
          channel: 'discord',
          realm: guildId,
          conversationId: inThread && parentId !== null ? parentId : channelId,
          threadId: inThread ? channelId : messageId,
          senderId,
        },
        messageId,
        kind: 'mention',
        text: questionOf(data),
        fileCount: 0,
        sentAt: snowflakeTime(interactionId),
      },
    };
  }
  if (context !== null && context !== 1)
    return { kind: 'refused', reason: 'unsupported_context' };
  const senderId = snowflakeField(objectField(body, 'user'), 'id');
  if (senderId === null) return { kind: 'ignored', reason: 'malformed' };
  return {
    kind: 'ask',
    interactionId,
    token,
    guildId: null,
    message: {
      eventKey: interactionId,
      address: {
        channel: 'discord',
        realm: DISCORD_DM_REALM,
        conversationId: channelId,
        threadId: channelId,
        senderId,
      },
      messageId,
      kind: 'direct_message',
      text: questionOf(data),
      fileCount: 0,
      sentAt: snowflakeTime(interactionId),
    },
  };
}

export const DISCORD_DEFERRED_RESPONSE = { type: 5 } as const;
export const DISCORD_PONG_RESPONSE = { type: 1 } as const;

export function discordEphemeralResponse(content: string): {
  readonly type: 4;
  readonly data: {
    readonly content: string;
    readonly flags: number;
    readonly allowed_mentions: { readonly parse: readonly string[] };
  };
} {
  return {
    type: 4,
    data: { content, flags: 1 << 6, allowed_mentions: { parse: [] } },
  };
}
