import 'server-only';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { WEBHOOK_TOKEN_PREFIX } from '@canopy/protocol/settings/account-webhook-tokens';

const TOKEN_PATTERN = /^cwh_[A-Za-z0-9_-]{43}$/;

export const WEBHOOK_CALLBACK_KEY_LABEL = 'webhook-callback-v1';

export function mintWebhookToken(): string {
  return `${WEBHOOK_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function isWebhookTokenShape(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function deriveWebhookCallbackKey(token: string): string {
  return createHmac('sha256', token)
    .update(WEBHOOK_CALLBACK_KEY_LABEL, 'utf8')
    .digest('hex');
}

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
