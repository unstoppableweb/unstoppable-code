// ---------------------------------------------------------------------------
// Desktop Connect Slack intents (CAN-7606, plan 5b).
//
// `/api/v1/slack/link/desktop-connect` mints one after this computer is
// paired for agents; the browser it opens redeems it through the link start
// route, which takes the intent's computer. Single use, 5 minutes, bound to
// the account and the computer, stored as a SHA-256 hash in
// `channel_link_attempts` (`channel-tables/links.ts`).
//
// Creating an intent, in one transaction, deletes the person's expired and
// consumed intents and the unconsumed ones for the same computer (a new
// click replaces an abandoned one), then refuses with `too_many_attempts`
// when 5 unexpired intents remain.
// ---------------------------------------------------------------------------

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

/** The link transaction's bounds, for a mint. */
export const SLACK_INTENT_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;
