import 'server-only';
import type {
  WebhookPostFind,
  WebhookPostKind,
  WebhookPostPort,
  WebhookPostResult,
} from '@/lib/messaging-channels/adapters/webhook/adapter';
import { WEBHOOK_POST_NOT_FOUND } from '@/lib/messaging-channels/adapters/webhook/adapter';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import { channelPostKey, type ChannelEventKey } from '../core/ids';

const WEBHOOK_POST_TEXT_MAX = 32_000;

export function webhookPostAad(messageId: string, postKey: string): string {
  return ['channel-webhook-post', messageId, postKey].join(AAD_FIELD_SEPARATOR);
}

export function decryptWebhookPostText(
  messageId: string,
  post: {
    readonly postKey: string;
    readonly textEnc: string;
    readonly keyVersion: string;
  },
): string {
  return decryptSecret(
    post.textEnc,
    post.keyVersion,
    webhookPostAad(messageId, post.postKey),
  );
}

interface LoadedMessage {
  readonly id: bigint;
  readonly eventKey: string;
  readonly hasCallback: boolean;
}

async function kindOf(
  key: ChannelEventKey,
  postKey: string,
): Promise<WebhookPostKind> {
  if (postKey === channelPostKey(key, 'final')) {
    const dispatch = await prisma.channelDispatch.findUnique({
      where: {
        channel_realm_eventKey: {
          channel: key.channel,
          realm: key.realm,
          eventKey: key.eventKey,
        },
      },
      select: { finalKind: true },
    });
    return dispatch?.finalKind === 'reply' ? 'reply' : 'status';
  }
  if (postKey === channelPostKey(key, 'result')) return 'result';
  if (postKey === channelPostKey(key, 'approval')) return 'approval';
  if (postKey === channelPostKey(key, 'greeting')) return 'greeting';
  return 'status';
}

export function createWebhookPostPort(
  token: {
    readonly id: number;
    readonly externalId: string;
  },
  now: () => Date,
): WebhookPostPort {
  const loadMessage = async (
    messageId: string,
  ): Promise<LoadedMessage | null> => {
    const row = await prisma.channelWebhookMessage.findUnique({
      where: { externalId: messageId },
      select: {
        id: true,
        tokenId: true,
        eventKey: true,
        callbackUrlEnc: true,
      },
    });
    if (row === null || row.tokenId !== token.id) return null;
    return {
      id: row.id,
      eventKey: row.eventKey,
      hasCallback: row.callbackUrlEnc !== null,
    };
  };

  return {
    put: async ({ messageId, key, text }): Promise<WebhookPostResult> => {
      const message = await loadMessage(messageId);
      if (message === null) return { ok: false, error: WEBHOOK_POST_NOT_FOUND };
      const postKey = key ?? 'status';
      const kind = await kindOf(
        {
          channel: 'webhook',
          realm: token.externalId,
          eventKey: message.eventKey,
        },
        postKey,
      );
      const body = Array.from(text).slice(0, WEBHOOK_POST_TEXT_MAX).join('');
      const { envelope, keyVersion } = encryptSecret(
        body,
        webhookPostAad(messageId, postKey),
      );
      const postedAt = now();
      await prisma.channelWebhookPost.createMany({
        data: [
          {
            messageId: message.id,
            postKey,
            kind,
            textEnc: envelope,
            keyVersion,
            ...(message.hasCallback
              ? { callbackStatus: 'pending', callbackNextAt: postedAt }
              : {}),
          },
        ],
        skipDuplicates: true,
      });
      const row = await prisma.channelWebhookPost.findUnique({
        where: {
          messageId_postKey: { messageId: message.id, postKey },
        },
        select: { id: true },
      });
      return row === null
        ? { ok: false, error: 'store_failed' }
        : { ok: true, ref: row.id.toString() };
    },
    find: async (messageId, key): Promise<WebhookPostFind> => {
      const message = await loadMessage(messageId);
      if (message === null) return { error: WEBHOOK_POST_NOT_FOUND };
      const row = await prisma.channelWebhookPost.findUnique({
        where: { messageId_postKey: { messageId: message.id, postKey: key } },
        select: { id: true, postKey: true, textEnc: true, keyVersion: true },
      });
      if (row === null) return { found: false };
      return {
        found: true,
        ref: row.id.toString(),
        text: decryptWebhookPostText(messageId, row),
      };
    },
    edit: async (messageId, ref, text): Promise<WebhookPostResult> => {
      const message = await loadMessage(messageId);
      if (message === null || !/^\d{1,19}$/.test(ref))
        return { ok: false, error: WEBHOOK_POST_NOT_FOUND };
      const row = await prisma.channelWebhookPost.findUnique({
        where: { id: BigInt(ref) },
        select: { messageId: true, postKey: true },
      });
      if (row === null || row.messageId !== message.id)
        return { ok: false, error: WEBHOOK_POST_NOT_FOUND };
      const { envelope, keyVersion } = encryptSecret(
        Array.from(text).slice(0, WEBHOOK_POST_TEXT_MAX).join(''),
        webhookPostAad(messageId, row.postKey),
      );
      const editedAt = now();
      await prisma.channelWebhookPost.update({
        where: { id: BigInt(ref) },
        data: {
          textEnc: envelope,
          keyVersion,
          ...(message.hasCallback
            ? {
                callbackStatus: 'pending',
                callbackAttempts: 0,
                callbackNextAt: editedAt,
                callbackLastError: null,
              }
            : {}),
          createdAt: editedAt,
        },
      });
      return { ok: true, ref };
    },
  };
}
