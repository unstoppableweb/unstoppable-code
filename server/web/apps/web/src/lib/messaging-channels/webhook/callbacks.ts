import 'server-only';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Prisma } from '../../../../generated/client';
import { z } from 'zod';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import {
  fetchPublicHttpsStream,
  PublicHttpsFetchError,
  isNonPublicMarketplaceAddress,
  type PublicHttpsFetchDependencies,
} from '@/lib/plugin-marketplaces/public-https-fetch';
import { prisma } from '@/lib/prisma';
import { decryptWebhookPostText } from './post-store';
import { signWebhookCallback } from './token-secrets';
import {
  evaluateWebhookToken,
  loadWebhookTokenByRealm,
  readWebhookCallbackKey,
  type WebhookTokenDeps,
} from './tokens';

export const WEBHOOK_CALLBACK_URL_MAX = 2_048;
export const WEBHOOK_CALLBACK_TIMEOUT_MS = 10_000;
export const WEBHOOK_CALLBACK_BACKOFF_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
] as const;
export const WEBHOOK_CALLBACK_MAX_ATTEMPTS =
  WEBHOOK_CALLBACK_BACKOFF_MS.length + 1;
const RETRYABLE_CLIENT_ERRORS = new Set([
  'http_408',
  'http_409',
  'http_425',
  'http_429',
]);
const WEBHOOK_CALLBACK_LEASE_MS = 60_000;
export const WEBHOOK_CALLBACK_BATCH = 10;

const LOCAL_NAME_PATTERN =
  /(^|\.)(localhost|local|internal|intranet|lan|home|corp|private|home\.arpa)$/i;

export type WebhookCallbackUrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false };

export function checkWebhookCallbackUrl(raw: string): WebhookCallbackUrlCheck {
  if (raw.length === 0 || raw.length > WEBHOOK_CALLBACK_URL_MAX)
    return { ok: false };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'https:') return { ok: false };
  if (url.username !== '' || url.password !== '') return { ok: false };
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === '') return { ok: false };
  if (isIP(host) !== 0) {
    if (isNonPublicMarketplaceAddress(host)) return { ok: false };
  } else if (!host.includes('.') || LOCAL_NAME_PATTERN.test(host)) {
    return { ok: false };
  }
  url.hash = '';
  return { ok: true, url: url.toString() };
}

function callbackUrlAad(messageExternalId: string): string {
  return ['channel-webhook-callback-url', messageExternalId].join(
    AAD_FIELD_SEPARATOR,
  );
}

export function encryptWebhookCallbackUrl(
  messageExternalId: string,
  url: string,
): { readonly callbackUrlEnc: string; readonly callbackUrlKeyVersion: string } {
  const { envelope, keyVersion } = encryptSecret(
    url,
    callbackUrlAad(messageExternalId),
  );
  return { callbackUrlEnc: envelope, callbackUrlKeyVersion: keyVersion };
}

export function webhookCallbackRetryDelayMs(attempts: number): number | null {
  if (attempts >= WEBHOOK_CALLBACK_MAX_ATTEMPTS) return null;
  return WEBHOOK_CALLBACK_BACKOFF_MS[attempts - 1] ?? null;
}

const ClaimedPostsSchema = z.array(
  z.object({
    id: z.bigint(),
    callback_attempts: z.number().int(),
    callback_claimed_till: z.date(),
  }),
);

interface CallbackClaim {
  readonly id: bigint;
  readonly attempts: number;
  readonly lease: Date;
}

export interface WebhookCallbackDeps {
  readonly now: () => Date;
  readonly tokenDeps?: WebhookTokenDeps;
  readonly network?: PublicHttpsFetchDependencies;
}

export type WebhookCallbackOutcome =
  | 'delivered'
  | 'retry'
  | 'failed'
  | 'skipped'
  | 'superseded';

async function settle(
  claim: CallbackClaim,
  data: Prisma.ChannelWebhookPostUpdateManyMutationInput,
  outcome: WebhookCallbackOutcome,
): Promise<WebhookCallbackOutcome> {
  const { count } = await prisma.channelWebhookPost.updateMany({
    where: {
      id: claim.id,
      callbackAttempts: claim.attempts,
      callbackClaimedTill: claim.lease,
    },
    data,
  });
  return count === 1 ? outcome : 'superseded';
}

export interface WebhookCallbackPayload {
  readonly type: 'message.post';
  readonly messageId: string;
  readonly conversationId: string;
  readonly kind: string;
  readonly text: string;
  readonly createdAt: string;
}

function failureCode(error: unknown): string {
  if (error instanceof PublicHttpsFetchError && /public IP/.test(error.message))
    return 'address_not_public';
  if (error instanceof Error && error.name === 'AbortError') return 'timeout';
  return 'request_failed';
}

async function deliverOne(
  claim: CallbackClaim,
  deps: WebhookCallbackDeps,
): Promise<WebhookCallbackOutcome> {
  const post = await prisma.channelWebhookPost.findUnique({
    where: { id: claim.id },
    select: {
      postKey: true,
      kind: true,
      textEnc: true,
      keyVersion: true,
      createdAt: true,
      message: {
        select: {
          externalId: true,
          conversationId: true,
          callbackUrlEnc: true,
          callbackUrlKeyVersion: true,
          token: {
            select: {
              externalId: true,
              revokedAt: true,
              callbackKeyEnc: true,
              callbackKeyVersion: true,
            },
          },
        },
      },
    },
  });
  if (post === null) return 'skipped';
  const { message } = post;
  const evaluation = await evaluateWebhookToken(
    await loadWebhookTokenByRealm(message.token.externalId),
    deps.tokenDeps,
  );
  const stopped = evaluation.ok
    ? null
    : evaluation.reason === 'not_linked'
      ? 'token_revoked'
      : evaluation.reason === 'not_enabled' ||
          evaluation.reason === 'client_disabled'
        ? 'not_enabled'
        : evaluation.reason === 'account_inactive'
          ? 'account_inactive'
          : null;
  if (
    stopped !== null ||
    message.callbackUrlEnc === null ||
    message.callbackUrlKeyVersion === null
  ) {
    return settle(
      claim,
      {
        callbackStatus: 'failed',
        callbackClaimedTill: null,
        callbackLastError: stopped ?? 'no_url',
      },
      'failed',
    );
  }
  const url = decryptSecret(
    message.callbackUrlEnc,
    message.callbackUrlKeyVersion,
    callbackUrlAad(message.externalId),
  );
  const payload: WebhookCallbackPayload = {
    type: 'message.post',
    messageId: message.externalId,
    conversationId: message.conversationId,
    kind: post.kind,
    text: decryptWebhookPostText(message.externalId, post),
    createdAt: post.createdAt.toISOString(),
  };
  const body = JSON.stringify(payload);
  const id = `${message.externalId}.${post.postKey}.${createHash('sha256').update(payload.text, 'utf8').digest('hex').slice(0, 12)}`;
  const timestamp = Math.floor(deps.now().getTime() / 1000);
  const signature = signWebhookCallback(readWebhookCallbackKey(message.token), {
    id,
    timestamp,
    body,
  });
  let code: string | null = null;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    WEBHOOK_CALLBACK_TIMEOUT_MS,
  );
  try {
    const response = await fetchPublicHttpsStream(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': signature,
        },
        body,
      },
      {
        signal: controller.signal,
        ...(deps.network === undefined ? {} : { dependencies: deps.network }),
      },
    );
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 200 || response.status >= 300)
      code = `http_${response.status}`;
  } catch (error) {
    code = controller.signal.aborted ? 'timeout' : failureCode(error);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const now = deps.now();
  if (code === null)
    return settle(
      claim,
      {
        callbackStatus: 'delivered',
        callbackClaimedTill: null,
        callbackLastError: null,
      },
      'delivered',
    );
  const terminal =
    /^http_3\d\d$/.test(code) ||
    (/^http_4\d\d$/.test(code) && !RETRYABLE_CLIENT_ERRORS.has(code));
  return settleFailure(claim, code, now, terminal);
}

async function settleFailure(
  claim: CallbackClaim,
  code: string,
  now: Date,
  terminal = false,
): Promise<WebhookCallbackOutcome> {
  const delay = terminal ? null : webhookCallbackRetryDelayMs(claim.attempts);
  return settle(
    claim,
    delay === null
      ? {
          callbackStatus: 'failed',
          callbackClaimedTill: null,
          callbackLastError: code,
        }
      : {
          callbackNextAt: new Date(now.getTime() + delay),
          callbackClaimedTill: null,
          callbackLastError: code,
        },
    delay === null ? 'failed' : 'retry',
  );
}

export async function runWebhookCallbackPass(
  deps: WebhookCallbackDeps,
): Promise<readonly WebhookCallbackOutcome[]> {
  const { Prisma } = await import('../../../../generated/client');
  const now = deps.now();
  await prisma.channelWebhookPost.updateMany({
    where: {
      callbackStatus: 'pending',
      callbackAttempts: { gte: WEBHOOK_CALLBACK_MAX_ATTEMPTS },
      OR: [
        { callbackClaimedTill: null },
        { callbackClaimedTill: { lte: now } },
      ],
    },
    data: {
      callbackStatus: 'failed',
      callbackClaimedTill: null,
      callbackLastError: 'lease_expired',
    },
  });
  const claimed = ClaimedPostsSchema.parse(
    await prisma.$queryRaw(Prisma.sql`
      UPDATE "channel_webhook_posts" AS p
         SET "callback_claimed_till" = ${new Date(now.getTime() + WEBHOOK_CALLBACK_LEASE_MS)},
             "callback_attempts" = p."callback_attempts" + 1,
             "updated_at" = ${now}
       WHERE p."id" IN (
         SELECT "id" FROM "channel_webhook_posts"
          WHERE "callback_status" = 'pending'
            AND "callback_next_at" <= ${now}
            AND ("callback_claimed_till" IS NULL OR "callback_claimed_till" <= ${now})
            AND "callback_attempts" < ${WEBHOOK_CALLBACK_MAX_ATTEMPTS}
          ORDER BY "callback_next_at"
          LIMIT ${WEBHOOK_CALLBACK_BATCH}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING p."id", p."callback_attempts", p."callback_claimed_till"
    `),
  );
  return Promise.all(
    claimed.map((row) => {
      const claim: CallbackClaim = {
        id: row.id,
        attempts: row.callback_attempts,
        lease: row.callback_claimed_till,
      };
      return deliverOne(claim, deps).catch(() =>
        settleFailure(claim, 'internal', deps.now()),
      );
    }),
  );
}
