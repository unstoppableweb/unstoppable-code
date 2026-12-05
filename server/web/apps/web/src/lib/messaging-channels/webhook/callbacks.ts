// ---------------------------------------------------------------------------
// Webhook callbacks (CAN-9006). When a message names a callback URL, every
// post the core makes for it (the answer, a status, a task's result) is
// POSTed there as JSON, signed with the token's callback key.
//
// The URL is checked when the message is sent: HTTPS, no credentials, at
// most 2,048 characters, and never a local or private name or address. It is
// checked again at every delivery, after DNS: the request is pinned to the
// resolved addresses and refused unless all of them are public, so a name
// that later resolves inward (DNS rebinding) is refused too. Redirects are
// never followed, the request has a 10-second limit, and success is decided
// by the status alone: the response body is never read, only cancelled. A delivery that fails is retried with
// backoff under a lease, so two runners never deliver one post at once,
// and is given up after its last attempt. Only a short error code is kept,
// never a response body, and nothing about the URL reaches a log line.
// ---------------------------------------------------------------------------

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
/** The wait before each retry: 30 s, 2 min, 10 min, 1 h, 3 h. */
export const WEBHOOK_CALLBACK_BACKOFF_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
] as const;
/** The first attempt and one per backoff step. */
export const WEBHOOK_CALLBACK_MAX_ATTEMPTS =
  WEBHOOK_CALLBACK_BACKOFF_MS.length + 1;
const RETRYABLE_CLIENT_ERRORS = new Set([
  'http_408',
  'http_409',
  'http_425',
  'http_429',
]);
/** A claimed delivery's lease: past the request's own time limit. */
const WEBHOOK_CALLBACK_LEASE_MS = 60_000;
export const WEBHOOK_CALLBACK_BATCH = 10;

/** Names that only ever reach a local or private network. */
const LOCAL_NAME_PATTERN =
  /(^|\.)(localhost|local|internal|intranet|lan|home|corp|private|home\.arpa)$/i;

export type WebhookCallbackUrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false };

/**
 * The send-time check of a callback URL. It refuses anything that isn't a
 * public HTTPS address on its face; delivery checks the resolved addresses.
 */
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

/** A checked callback URL as the message row keeps it. */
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

/** The wait before the next attempt, or null when attempts are spent. */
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

/** One claimed attempt: its row, attempt count and the lease it set. */
interface CallbackClaim {
  readonly id: bigint;
  readonly attempts: number;
  readonly lease: Date;
}

export interface WebhookCallbackDeps {
  readonly now: () => Date;
  readonly tokenDeps?: WebhookTokenDeps;
  /** Injected in tests; production resolves and connects for real. */
  readonly network?: PublicHttpsFetchDependencies;
}

export type WebhookCallbackOutcome =
  | 'delivered'
  | 'retry'
  | 'failed'
  | 'skipped'
  /** The post was edited meanwhile; its new text is delivered next. */
  | 'superseded';

/**
 * Settles one claimed attempt, only while the row is still that claim: an
 * edit resets the attempt count and a new claim sets a new lease, so a
 * runner still delivering old text, or one that outlived its lease, can't
 * overwrite the row (post-store.ts).
 */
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

/** The body a callback carries. */
export interface WebhookCallbackPayload {
  readonly type: 'message.post';
  readonly messageId: string;
  readonly conversationId: string;
  readonly kind: string;
  readonly text: string;
  readonly createdAt: string;
}

/** Why a delivery failed: a short code, never a response or URL. */
function failureCode(error: unknown): string {
  // The helper has one refusal for a resolved private address, and no code.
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
  // The same live checks as a send: a revoked token, the flag turned off or
  // an inactive account stops its callbacks. The computer's pairing doesn't
  // matter here; the answer already exists.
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
  // Stable across retries; an edited post is a new delivery with a new id.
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
    // Any 2xx is delivered, whatever the body says; the body is dropped.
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
  // A redirect is never followed and most client errors won't change on
  // retry, so both give up at once. A timeout (408), conflict (409), too
  // early (425) or rate limit (429) may clear, so those are retried.
  const terminal =
    /^http_3\d\d$/.test(code) ||
    (/^http_4\d\d$/.test(code) && !RETRYABLE_CLIENT_ERRORS.has(code));
  return settleFailure(claim, code, now, terminal);
}

/** Schedules the next attempt, or gives up after the last one. */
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

/**
 * One pass of the callback runner: claims due deliveries under a lease
 * (`FOR UPDATE SKIP LOCKED`, so runners on other pods take other rows),
 * counts the attempt, and delivers each. Never throws for one delivery.
 */
export async function runWebhookCallbackPass(
  deps: WebhookCallbackDeps,
): Promise<readonly WebhookCallbackOutcome[]> {
  const { Prisma } = await import('../../../../generated/client');
  const now = deps.now();
  // A runner that died during the last attempt leaves its row pending with
  // every attempt spent; once its lease lapses, it has failed.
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
        // A failure before the request (a key that won't decrypt) counts
        // as an attempt like any other.
        settleFailure(claim, 'internal', deps.now()),
      );
    }),
  );
}
