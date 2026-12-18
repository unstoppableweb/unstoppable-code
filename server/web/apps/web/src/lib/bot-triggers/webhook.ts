// ---------------------------------------------------------------------------
// A Bot's webhook URL (CAN-10218, Bot triggers S3). The URL is the
// credential: `/api/v1/webhook/bots/<token>`, a personal webhook token whose
// purpose is `bot`, stored as its hash with the Bot it starts and the
// computer it sends to. The token itself is kept only as an envelope bound
// to the row, so the owner can read the URL back in the Bot's Triggers tab.
//
// - Create and Regenerate (`rotateBotWebhook`): under the account's lock,
//   every active token of the Bot is revoked and one new one created, so a
//   Bot has at most one working URL and the old one stops at its commit.
// - A call (`receiveBotWebhookCall`) counts only with an active `bot` token
//   passing the live token checks with the Bot triggers flag. Its body (at
//   most 64 KiB, read as text) is recorded once in the Bot trigger outbox for
//   the token's account, and a delivery pass is woken. Every refusal has a
//   fixed body that repeats nothing from the request. A JSON body's string
//   `title` and `https:` `url` name the event (CAN-10406).
// - Delivery (`admitWebhookTriggerDelivery`) re-checks the token on every
//   pass: a revoked or missing token drops its queued calls.
//
// No token, URL, idempotency key or body reaches a log line or error body;
// the route's path is on the capability-path list (`capability-paths.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { BotTriggerDeliveryEventSchema } from '@canopy/protocol/bots/bot-trigger-delivery';
import {
  BOT_WEBHOOK_CALL_PATH_PREFIX,
  type AccountBotWebhookReadResult,
  type AccountBotWebhookRotateResult,
} from '@canopy/protocol/settings/account-bot-webhooks';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  deriveWebhookCallbackKey,
  hashWebhookToken,
  isWebhookTokenShape,
  mintWebhookToken,
} from '@/lib/messaging-channels/webhook/token-secrets';
import {
  evaluateWebhookToken,
  sealWebhookCallbackKey,
  type WebhookTokenForEvaluation,
} from '@/lib/messaging-channels/webhook/tokens';
import type { BotTriggerAdmission, BotTriggerIdentity } from './delivery';
import { recordBotTriggerEvent, type BotTriggerOutboxStore } from './outbox';

/** The title of a call whose body names none. */
export const BOT_WEBHOOK_CALL_TITLE = 'Webhook call';

/** The longest title a body gives its event, in code points. */
const TITLE_MAX = 200;

// Control characters, lone surrogates and format characters (direction
// overrides, zero-width spaces), except the joiner and tag characters emoji
// are built from: a title can't hide, look blank or reorder the row.
const HIDDEN_CHARACTERS =
  /[\p{Cc}\p{Cs}]|(?![\u200D\u{E0020}-\u{E007F}])\p{Cf}/gu;

/** Active Bot webhook URLs one account may hold. */
export const BOT_WEBHOOKS_PER_ACCOUNT_MAX = 100;

/** The per-webhook cost backstop, per web process. */
export const BOT_WEBHOOK_RATE = {
  limit: 20,
  windowMs: 60_000,
  maxOrganizations: 10_000,
} as const;

const IDEMPOTENCY_KEY_MAX = 256;

/** A `bot` token with what the live checks read. */
export type BotWebhookTokenRow = WebhookTokenForEvaluation & {
  readonly botId: string | null;
  readonly secretEnc: string | null;
  readonly secretKeyVersion: string | null;
};

/** The token's columns a rotation writes. */
export interface NewBotWebhookToken {
  readonly externalId: string;
  readonly tokenHash: string;
  readonly secretEnc: string;
  readonly secretKeyVersion: string;
  readonly callbackKeyEnc: string;
  readonly callbackKeyVersion: string;
}

/** Bot tokens as these flows read and change them; Postgres outside tests. */
export interface BotWebhookStore {
  /** The `bot` token with this hash, revoked or not. */
  loadByHash(tokenHash: string): Promise<BotWebhookTokenRow | null>;
  /** The `bot` token with this external id, revoked or not. */
  loadByExternalId(externalId: string): Promise<BotWebhookTokenRow | null>;
  /**
   * Under the account's lock: revokes the Bot's active tokens and creates
   * `token` for the account's paired computer with relay id `deviceId`.
   */
  rotate(input: {
    readonly userId: number;
    readonly botId: string;
    readonly deviceId: string;
    readonly now: Date;
    readonly max: number;
    readonly token: NewBotWebhookToken;
  }): Promise<'created' | 'computer_not_paired' | 'too_many_webhooks'>;
  /** Revokes the Bot's active tokens. */
  revokeBot(userId: number, botId: string, now: Date): Promise<void>;
}

type FlagUser = BrowserFeatureFlagUser & { readonly isAnonymous: boolean };

/** The signed-in person Create and Regenerate run for. */
type SettingsUser = FlagUser & { readonly id: number };

export interface BotWebhookDeps {
  readonly store: BotWebhookStore;
  readonly outbox: BotTriggerOutboxStore;
  readonly isEnabledFor: (user: FlagUser) => Promise<boolean>;
  /** The per-webhook backstop; false over the limit. */
  readonly withinRate: (webhookId: string, now: Date) => boolean;
  /** Schedules a delivery pass for the account after the answer. */
  readonly wake: (userId: number) => void;
  readonly now: () => Date;
}

function secretAad(externalId: string): string {
  return ['bot-webhook-secret', externalId].join(AAD_FIELD_SEPARATOR);
}

function callPath(secret: string): string {
  return `${BOT_WEBHOOK_CALL_PATH_PREFIX}${secret}`;
}

/** `account.webhook.bots.rotate`: Create URL and Regenerate. */
export async function rotateBotWebhook(
  deps: Pick<BotWebhookDeps, 'store' | 'isEnabledFor' | 'now'>,
  user: SettingsUser,
  input: { readonly botId: string; readonly deviceId: string },
): Promise<AccountBotWebhookRotateResult> {
  if (!(await deps.isEnabledFor(user)))
    return { ok: false, reason: 'not_available' };
  const secret = mintWebhookToken();
  const externalId = randomUUID();
  const sealed = encryptSecret(secret, secretAad(externalId));
  const callbackKey = sealWebhookCallbackKey(
    externalId,
    deriveWebhookCallbackKey(secret),
  );
  const outcome = await deps.store.rotate({
    userId: user.id,
    botId: input.botId,
    deviceId: input.deviceId,
    now: deps.now(),
    max: BOT_WEBHOOKS_PER_ACCOUNT_MAX,
    token: {
      externalId,
      tokenHash: hashWebhookToken(secret),
      secretEnc: sealed.envelope,
      secretKeyVersion: sealed.keyVersion,
      callbackKeyEnc: callbackKey.enc,
      callbackKeyVersion: callbackKey.keyVersion,
    },
  });
  return outcome === 'created'
    ? { ok: true, webhookId: externalId, path: callPath(secret) }
    : { ok: false, reason: outcome };
}

/** `account.webhook.bots.read`: the URL while it is theirs and active. */
export async function readBotWebhook(
  store: BotWebhookStore,
  userId: number,
  webhookId: string,
): Promise<AccountBotWebhookReadResult> {
  const token = await store.loadByExternalId(webhookId);
  if (
    token === null ||
    token.userId !== userId ||
    token.revokedAt !== null ||
    token.secretEnc === null ||
    token.secretKeyVersion === null
  )
    return { path: null };
  try {
    return {
      path: callPath(
        decryptSecret(
          token.secretEnc,
          token.secretKeyVersion,
          secretAad(token.externalId),
        ),
      ),
    };
  } catch {
    // Unreadable: the tab offers Regenerate.
    return { path: null };
  }
}

/** An answer the route serializes as is. */
export interface BotWebhookCallAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers?: Record<string, string>;
}

function refusal(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): BotWebhookCallAnswer {
  return {
    status,
    body: { error: { code, message } },
    ...(headers === undefined ? {} : { headers }),
  };
}

export const BOT_WEBHOOK_INVALID_URL = refusal(
  401,
  'invalid_token',
  'This webhook URL is unknown or no longer works.',
);

function titleOf(value: unknown): string {
  if (typeof value !== 'string') return BOT_WEBHOOK_CALL_TITLE;
  const points = Array.from(
    value.replace(HIDDEN_CHARACTERS, ' ').replace(/\s+/g, ' ').trim(),
  );
  if (points.length === 0) return BOT_WEBHOOK_CALL_TITLE;
  return points.length > TITLE_MAX
    ? `${points.slice(0, TITLE_MAX).join('').trimEnd()}…`
    : points.join('');
}

/**
 * An `https:` link without a user name or password that the delivery
 * contract takes, or null: a link it refused would drop the whole call.
 */
function linkOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.username === '' &&
      url.password === '' &&
      BotTriggerDeliveryEventSchema.shape.url.safeParse(url.href).success
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/**
 * A call's event: the title and link a JSON object body names in `title`
 * and `url`, read as plain text, and the body itself unchanged.
 */
export function webhookCallEnvelope(text: string): {
  readonly title: string;
  readonly url: string | null;
  readonly text: string;
} {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the call keeps the default title.
  }
  const fields: Record<string, unknown> =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? { ...body }
      : {};
  return { title: titleOf(fields.title), url: linkOf(fields.url), text };
}

export type BotWebhookBody =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'too_large' };

/** `POST /api/v1/webhook/bots/{token}`. */
export async function receiveBotWebhookCall(
  deps: BotWebhookDeps,
  request: {
    readonly secret: string;
    readonly idempotencyKey: string | null;
    /** Read only once the token passed its checks. */
    readonly readBody: () => Promise<BotWebhookBody>;
  },
): Promise<BotWebhookCallAnswer> {
  if (!isWebhookTokenShape(request.secret)) return BOT_WEBHOOK_INVALID_URL;
  const token = await deps.store.loadByHash(hashWebhookToken(request.secret));
  if (token === null || token.botId === null) return BOT_WEBHOOK_INVALID_URL;
  const evaluation = await evaluateWebhookToken(token, {
    isGateOnFor: deps.isEnabledFor,
  });
  if (!evaluation.ok)
    switch (evaluation.reason) {
      case 'not_linked':
        return BOT_WEBHOOK_INVALID_URL;
      case 'not_enabled':
      case 'client_disabled':
        return refusal(
          403,
          'not_available',
          'Bot triggers aren’t available for this account.',
        );
      case 'account_inactive':
        return refusal(403, 'account_inactive', "This account can't run Bots.");
      default:
        return refusal(
          409,
          'computer_unavailable',
          "This Bot's computer is no longer set up for agents.",
        );
    }
  const key = request.idempotencyKey;
  if (key !== null && (key.length === 0 || key.length > IDEMPOTENCY_KEY_MAX))
    return refusal(
      400,
      'invalid_idempotency_key',
      `Send an Idempotency-Key of 1-${IDEMPOTENCY_KEY_MAX} characters, or none.`,
    );
  const now = deps.now();
  const webhookId = token.externalId;
  if (!deps.withinRate(webhookId, now))
    return refusal(
      429,
      'rate_limited',
      `A webhook URL takes ${BOT_WEBHOOK_RATE.limit} calls a minute.`,
      { 'retry-after': '60' },
    );
  const body = await request.readBody();
  if (body.kind === 'too_large')
    return refusal(413, 'too_large', 'The request body is over 64 KiB.');
  const callKey =
    key === null
      ? randomUUID()
      : createHash('sha256').update(key, 'utf8').digest('hex');
  const recorded = await recordBotTriggerEvent(deps.outbox, {
    userId: token.userId,
    source: 'webhook',
    realm: webhookId,
    externalUserId: webhookId,
    kind: 'call',
    dedupeKey: `webhook:${webhookId}:${callKey}`,
    // One item per webhook: catching up runs only its latest call.
    itemKey: `webhook:${webhookId}`,
    occurredAt: now,
    envelope: webhookCallEnvelope(body.text),
  });
  if (recorded === 'recorded') deps.wake(token.userId);
  return { status: 202, body: { status: 'accepted' } };
}

/**
 * Delivery admission for a webhook's queued calls, on every pass: the token
 * must still be the account's and active, or the calls are dropped.
 */
export async function admitWebhookTriggerDelivery(
  deps: Pick<BotWebhookDeps, 'store' | 'isEnabledFor'>,
  userId: number,
  identity: BotTriggerIdentity,
): Promise<BotTriggerAdmission> {
  if (identity.source !== 'webhook') return { kind: 'wait', reason: 'source' };
  const token = await deps.store.loadByExternalId(identity.realm);
  if (token === null || token.userId !== userId || token.botId === null)
    return { kind: 'drop', reason: 'unlinked' };
  const evaluation = await evaluateWebhookToken(token, {
    isGateOnFor: deps.isEnabledFor,
  });
  if (evaluation.ok)
    return { kind: 'send', relayDeviceId: evaluation.desktop.relayDeviceId };
  if (evaluation.reason === 'not_linked')
    return { kind: 'drop', reason: 'unlinked' };
  if (evaluation.reason === 'account_inactive')
    return { kind: 'drop', reason: 'inactive' };
  return { kind: 'wait', reason: evaluation.reason };
}
