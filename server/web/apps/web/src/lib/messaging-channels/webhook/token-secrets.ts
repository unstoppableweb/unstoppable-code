// ---------------------------------------------------------------------------
// Webhook token secrets (CAN-9006).
//
// A token is `cwh_` and 32 random bytes in base64url (256 bits). Only its
// SHA-256 hash is stored, and a request is matched by that hash, so the
// token itself is never written anywhere. Tokens never reach a log line.
//
// A callback is signed with a key derived from the token, so a receiver that
// holds the token can verify it without a second secret:
//   key = HMAC-SHA256(key: token, message: "webhook-callback-v1")
// The server keeps that key only as an envelope (`callback_key_enc`), bound
// to the token's external id, so a database read alone can't forge one.
// Signatures follow the Standard Webhooks scheme: `v1,` and the base64
// HMAC-SHA256 of `{id}.{timestamp}.{body}` under the key.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { WEBHOOK_TOKEN_PREFIX } from '@canopy/protocol/settings/account-webhook-tokens';

const TOKEN_PATTERN = /^cwh_[A-Za-z0-9_-]{43}$/;

/** The label the callback key is derived under. */
export const WEBHOOK_CALLBACK_KEY_LABEL = 'webhook-callback-v1';

/** A new token: the prefix and 32 random bytes, base64url. */
export function mintWebhookToken(): string {
  return `${WEBHOOK_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Whether a presented value could be a webhook token, before any lookup. */
export function isWebhookTokenShape(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** SHA-256 hex of a token: the only form of it ever stored. */
export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The callback signing key for a token, hex. */
export function deriveWebhookCallbackKey(token: string): string {
  return createHmac('sha256', token)
    .update(WEBHOOK_CALLBACK_KEY_LABEL, 'utf8')
    .digest('hex');
}

/** A callback's `webhook-signature` header value. */
export function signWebhookCallback(
  keyHex: string,
  input: {
    readonly id: string;
    readonly timestamp: number;
    readonly body: string;
  },
): string {
  const mac = createHmac('sha256', Buffer.from(keyHex, 'hex'))
    .update(`${input.id}.${input.timestamp}.${input.body}`, 'utf8')
    .digest('base64');
  return `v1,${mac}`;
}
