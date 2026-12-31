import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import type { InboundMessage } from '../core/contract';
import type { ChannelRecordOutcome } from '../core/ingress';
import { isChannelIdentifier } from '../core/ids';
import {
  checkWebhookCallbackUrl,
  encryptWebhookCallbackUrl,
} from './callbacks';
import { decryptWebhookPostText } from './post-store';
import { WEBHOOK_ANSWER_RETENTION_MS } from './retention';
import { hashWebhookToken, isWebhookTokenShape } from './token-secrets';
import {
  evaluateWebhookToken,
  loadWebhookTokenByBearer,
  markWebhookTokenUsed,
  type WebhookTokenDeps,
  type WebhookTokenForEvaluation,
} from './tokens';

export const WEBHOOK_MESSAGE_TEXT_MAX = 16_000;
export const WEBHOOK_MESSAGES_PER_MINUTE = 20;
export const WEBHOOK_MESSAGES_PER_DAY = 500;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;

const SendBodySchema = z.strictObject({
  text: z.string(),
  conversationId: z.string().optional(),
  callbackUrl: z.string().optional(),
});

export interface WebhookApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers?: Record<string, string>;
}

function refusal(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): WebhookApiResponse {
  return {
    status,
    body: { error: { code, message } },
    ...(headers === undefined ? {} : { headers }),
  };
}

export const INVALID_TOKEN = refusal(
  401,
  'invalid_token',
  'The token is missing, unknown or revoked.',
);

async function authorize(
  bearer: string | null,
  deps: WebhookTokenDeps | undefined,
  options: { readonly requireComputer: boolean },
): Promise<
  | { readonly ok: true; readonly token: WebhookTokenForEvaluation }
  | { readonly ok: false; readonly response: WebhookApiResponse }
> {
  const token = bearer === null ? null : await loadWebhookTokenByBearer(bearer);
  const evaluation = await evaluateWebhookToken(token, deps);
  if (token === null) return { ok: false, response: INVALID_TOKEN };
  if (evaluation.ok) return { ok: true, token };
  switch (evaluation.reason) {
    case 'not_linked':
      return { ok: false, response: INVALID_TOKEN };
    case 'not_enabled':
    case 'client_disabled':
      return {
        ok: false,
        response: refusal(
          403,
          'not_available',
          "Webhook messages aren't available for this account.",
        ),
      };
    case 'account_inactive':
      return {
        ok: false,
        response: refusal(
          403,
          'account_inactive',
          "This account can't send messages.",
        ),
      };
    case 'connection_invalid':
    case 'connection_revoked':
    case 'connection_expired':
    case 'connection_paused':
    case 'desktop_unpaired':
      if (!options.requireComputer) return { ok: true, token };
      return {
        ok: false,
        response: refusal(
          409,
          'computer_unavailable',
          "This token's computer is no longer set up for agents. Create a new token for a computer that is.",
        ),
      };
  }
}

function derivedUuid(...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update(['canopy-webhook-message-v1', ...parts].join('\u001f'), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface WebhookSendDeps {
  receive(
    message: InboundMessage,
  ): Promise<ChannelRecordOutcome | 'disabled' | 'wrong_channel' | 'error'>;
  readonly tokenDeps?: WebhookTokenDeps;
  now(): Date;
}

export interface WebhookSendRequest {
  readonly bearer: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
  readonly readBody?: () => Promise<unknown>;
}

export async function sendWebhookMessage(
  request: WebhookSendRequest,
  deps: WebhookSendDeps,
): Promise<WebhookApiResponse> {
  const auth = await authorize(request.bearer, deps.tokenDeps, {
    requireComputer: true,
  });
  if (!auth.ok) return auth.response;
  const { token } = auth;

  const parsed = SendBodySchema.safeParse(
    request.readBody === undefined ? request.body : await request.readBody(),
  );
  if (!parsed.success)
    return refusal(
      400,
      'invalid_request',
      'Send JSON with `text`, and optionally `conversationId` and `callbackUrl`.',
    );
  const text = parsed.data.text.trim();
  if (text.length === 0 || Array.from(text).length > WEBHOOK_MESSAGE_TEXT_MAX)
    return refusal(
      400,
      'invalid_text',
      `Send between 1 and ${WEBHOOK_MESSAGE_TEXT_MAX} characters of text.`,
    );
  const conversationInput = parsed.data.conversationId;
  if (
    conversationInput !== undefined &&
    !CONVERSATION_ID_PATTERN.test(conversationInput)
  )
    return refusal(
      400,
      'invalid_conversation_id',
      'A conversation ID is 1 to 64 letters, digits, dots, colons, underscores or hyphens.',
    );
  let callbackUrl: string | null = null;
  if (parsed.data.callbackUrl !== undefined) {
    const checked = checkWebhookCallbackUrl(parsed.data.callbackUrl);
    if (!checked.ok)
      return refusal(
        400,
        'callback_url_not_allowed',
        'A callback URL must be HTTPS, to a public address, with no user name or password.',
      );
    callbackUrl = checked.url;
  }
  if (
    request.idempotencyKey !== null &&
    !IDEMPOTENCY_KEY_PATTERN.test(request.idempotencyKey)
  )
    return refusal(
      400,
      'invalid_idempotency_key',
      'An idempotency key is 1 to 128 printable characters with no spaces.',
    );

  const eventKey =
    request.idempotencyKey === null
      ? `r-${randomUUID()}`
      : `k-${createHash('sha256').update(request.idempotencyKey, 'utf8').digest('hex')}`;
  const messageId = derivedUuid(token.externalId, eventKey);
  const conversationId = conversationInput ?? messageId;

  const now = deps.now();
  const admitted = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`channel-webhook-send:${token.id}`}, 0))`;
    const where = { tokenId_eventKey: { tokenId: token.id, eventKey } };
    const select = { externalId: true, conversationId: true } as const;
    const existing = await tx.channelWebhookMessage.findUnique({
      where,
      select,
    });
    if (existing !== null) return { kind: 'existing', row: existing } as const;
    const [lastMinute, lastDay] = await Promise.all([
      tx.channelWebhookMessage.count({
        where: {
          tokenId: token.id,
          createdAt: { gt: new Date(now.getTime() - MINUTE_MS) },
        },
      }),
      tx.channelWebhookMessage.count({
        where: {
          tokenId: token.id,
          createdAt: { gt: new Date(now.getTime() - DAY_MS) },
        },
      }),
    ]);
    if (lastMinute >= WEBHOOK_MESSAGES_PER_MINUTE)
      return { kind: 'limited', window: 'minute' } as const;
    if (lastDay >= WEBHOOK_MESSAGES_PER_DAY)
      return { kind: 'limited', window: 'day' } as const;
    await tx.channelWebhookMessage.createMany({
      data: [
        {
          externalId: messageId,
          tokenId: token.id,
          eventKey,
          conversationId,
          ...(callbackUrl === null
            ? {}
            : encryptWebhookCallbackUrl(messageId, callbackUrl)),
        },
      ],
      skipDuplicates: true,
    });
    const stored = await tx.channelWebhookMessage.findUnique({
      where,
      select,
    });
    return stored === null
      ? ({ kind: 'lost' } as const)
      : ({ kind: 'inserted', row: stored } as const);
  });
  if (admitted.kind === 'limited')
    return admitted.window === 'minute'
      ? refusal(
          429,
          'rate_limited',
          `A token can send ${WEBHOOK_MESSAGES_PER_MINUTE} messages a minute. Try again shortly.`,
          { 'retry-after': '60' },
        )
      : refusal(
          429,
          'rate_limited',
          `A token can send ${WEBHOOK_MESSAGES_PER_DAY} messages a day.`,
          { 'retry-after': '3600' },
        );
  if (admitted.kind === 'lost')
    return refusal(
      503,
      'try_again',
      "Couldn't accept the message just now. Send it again with the same idempotency key.",
      { 'retry-after': '5' },
    );
  const inserted = admitted.kind === 'inserted';
  const recordedConversation = admitted.row.conversationId;
  const forget = async (): Promise<void> => {
    if (!inserted) return;
    try {
      const event = await prisma.channelEvent.findUnique({
        where: {
          channel_realm_eventKey: {
            channel: 'webhook',
            realm: token.externalId,
            eventKey,
          },
        },
        select: { id: true },
      });
      if (event !== null) return;
      await prisma.channelWebhookMessage.deleteMany({
        where: { tokenId: token.id, eventKey },
      });
    } catch {}
  };
  if (!isChannelIdentifier(recordedConversation)) {
    await forget();
    return refusal(
      400,
      'invalid_conversation_id',
      'Use another conversation ID.',
    );
  }
  const outcome = await deps.receive({
    eventKey,
    address: {
      channel: 'webhook',
      realm: token.externalId,
      conversationId: recordedConversation,
      threadId: recordedConversation,
      senderId: token.externalId,
    },
    messageId,
    kind: 'direct_message',
    text,
    fileCount: 0,
    sentAt: now,
  });
  if (
    outcome === 'disabled' ||
    outcome === 'malformed' ||
    outcome === 'wrong_channel' ||
    outcome === 'error'
  )
    await forget();
  switch (outcome) {
    case 'disabled':
      return refusal(
        403,
        'not_available',
        "Webhook messages aren't available for this account.",
      );
    case 'malformed':
    case 'wrong_channel':
      return refusal(400, 'invalid_request', "This message can't be sent.");
    case 'error':
      return refusal(
        503,
        'try_again',
        "Couldn't accept the message just now. Send it again with the same idempotency key.",
        { 'retry-after': '5' },
      );
    case 'duplicate':
    case 'published':
    case 'publish_deferred':
      break;
  }
  await markWebhookTokenUsed(token.id, now).catch(() => undefined);
  return {
    status: inserted ? 202 : 200,
    body: {
      messageId,
      conversationId: recordedConversation,
      status: 'queued',
    },
  };
}

export type WebhookMessageState =
  | 'queued'
  | 'working'
  | 'needs_approval'
  | 'replied'
  | 'failed';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WEBHOOK_STATUS_READS_PER_MINUTE = 60;

const statusReads = new Map<
  number,
  { count: number; windowStartedAt: number }
>();

export function consumeWebhookStatusRead(
  tokenId: number,
  now: number,
): boolean {
  if (statusReads.size > 10_000)
    for (const [id, bucket] of statusReads)
      if (now - bucket.windowStartedAt >= MINUTE_MS) statusReads.delete(id);
  const bucket = statusReads.get(tokenId);
  if (bucket === undefined || now - bucket.windowStartedAt >= MINUTE_MS) {
    statusReads.set(tokenId, { count: 1, windowStartedAt: now });
    return true;
  }
  if (bucket.count >= WEBHOOK_STATUS_READS_PER_MINUTE) return false;
  bucket.count += 1;
  return true;
}

function latestKind(
  posts: readonly { readonly kind: string; readonly createdAt: Date }[],
): string | null {
  let latest: { readonly kind: string; readonly createdAt: Date } | null = null;
  for (const post of posts)
    if (latest === null || post.createdAt >= latest.createdAt) latest = post;
  return latest?.kind ?? null;
}

const NOT_FOUND = refusal(
  404,
  'not_found',
  'No message with this ID was sent with this token.',
);

export async function readWebhookMessageStatus(
  request: { readonly bearer: string | null; readonly messageId: string },
  deps: {
    readonly tokenDeps?: WebhookTokenDeps;
    readonly now?: () => Date;
  } = {},
): Promise<WebhookApiResponse> {
  const now = (deps.now ?? ((): Date => new Date()))();
  if (request.bearer === null || !isWebhookTokenShape(request.bearer))
    return INVALID_TOKEN;
  const known = await prisma.channelWebhookToken.findUnique({
    where: { tokenHash: hashWebhookToken(request.bearer), purpose: 'message' },
    select: { id: true },
  });
  if (known === null) return INVALID_TOKEN;
  if (!consumeWebhookStatusRead(known.id, now.getTime()))
    return refusal(
      429,
      'rate_limited',
      `A token can read ${WEBHOOK_STATUS_READS_PER_MINUTE} statuses a minute. Poll less often.`,
      { 'retry-after': '60' },
    );
  const auth = await authorize(request.bearer, deps.tokenDeps, {
    requireComputer: false,
  });
  if (!auth.ok) return auth.response;
  const { token } = auth;
  if (!UUID_PATTERN.test(request.messageId)) return NOT_FOUND;
  const message = await prisma.channelWebhookMessage.findUnique({
    where: { externalId: request.messageId.toLowerCase() },
    select: {
      tokenId: true,
      externalId: true,
      eventKey: true,
      conversationId: true,
      createdAt: true,
      posts: {
        orderBy: { id: 'asc' },
        select: {
          postKey: true,
          kind: true,
          textEnc: true,
          keyVersion: true,
          createdAt: true,
        },
      },
    },
  });
  if (message === null || message.tokenId !== token.id) return NOT_FOUND;
  const newest = message.posts.reduce(
    (latest, post) => (post.createdAt > latest ? post.createdAt : latest),
    message.createdAt,
  );
  if (now.getTime() - newest.getTime() > WEBHOOK_ANSWER_RETENTION_MS)
    return refusal(
      410,
      'expired',
      "This message's answer is kept for 24 hours and is no longer available.",
    );
  const key = {
    channel: 'webhook',
    realm: token.externalId,
    eventKey: message.eventKey,
  };
  const [event, dispatch] = await Promise.all([
    prisma.channelEvent.findUnique({
      where: { channel_realm_eventKey: key },
      select: { dispatchCompletedAt: true, abandonedAt: true },
    }),
    prisma.channelDispatch.findUnique({
      where: { channel_realm_eventKey: key },
      select: {
        finalKind: true,
        finalPostedAt: true,
        resultExpectedAt: true,
        resultPostedAt: true,
        replyCompletedAt: true,
      },
    }),
  ]);
  const posts = message.posts.flatMap((post) => {
    try {
      return [
        {
          kind: post.kind,
          text: decryptWebhookPostText(message.externalId, post),
          createdAt: post.createdAt.toISOString(),
        },
      ];
    } catch {
      return [];
    }
  });
  const reply = posts.find((post) => post.kind === 'reply');
  const resultPending =
    dispatch !== null &&
    dispatch.resultExpectedAt !== null &&
    dispatch.resultPostedAt === null &&
    dispatch.replyCompletedAt === null;
  let state: WebhookMessageState;
  if (reply !== undefined) state = resultPending ? 'working' : 'replied';
  else if (
    dispatch?.finalPostedAt !== null &&
    dispatch?.finalPostedAt !== undefined
  )
    state = 'failed';
  else if (dispatch !== null)
    state =
      latestKind(message.posts) === 'approval' ? 'needs_approval' : 'working';
  else if (
    event !== null &&
    (event.dispatchCompletedAt !== null || event.abandonedAt !== null)
  )
    state = 'failed';
  else state = 'queued';
  return {
    status: 200,
    body: {
      messageId: message.externalId,
      conversationId: message.conversationId,
      status: state,
      reply: reply?.text ?? null,
      resultPending,
      posts,
      createdAt: message.createdAt.toISOString(),
    },
  };
}
