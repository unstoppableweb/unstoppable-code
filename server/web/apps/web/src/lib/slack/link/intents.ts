import type { OAuthDb } from '@/lib/oauth-server/contract';

export const SLACK_CONNECT_INTENT_TTL_MS = 5 * 60 * 1000;

export type MintSlackConnectIntentResult =
  | { readonly ok: true; readonly intent: string; readonly expiresAt: Date }
  | { readonly ok: false; readonly reason: 'too_many_attempts' };

export interface SlackConnectIntentDb {
  $transaction<T>(
    fn: (tx: OAuthDb) => Promise<T>,
    options?: { readonly maxWait?: number; readonly timeout?: number },
  ): Promise<T>;
}

export const SLACK_INTENT_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;
