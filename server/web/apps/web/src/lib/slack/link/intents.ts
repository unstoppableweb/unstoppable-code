// ---------------------------------------------------------------------------
// Desktop Connect Slack intents (CAN-7606, plan 5b).
//
// `/api/v1/slack/link/desktop-connect` mints one after this computer is
// paired for agents; the browser it opens redeems it through the link start
// route, which takes the intent's computer. Single use, 5 minutes, bound to
// the account and the computer, stored as a SHA-256 hash.
//
// Creating an intent, in one transaction, deletes the person's expired and
// consumed intents and the unconsumed ones for the same computer (a new
// click replaces an abandoned one), then refuses with `too_many_attempts`
// when 5 unexpired intents remain.
// ---------------------------------------------------------------------------

import type { OAuthDb } from '@/lib/oauth-server/contract';
import { mirrorUserLinkAttempts } from '../channel-tables/mirror-sql';
import {
  SLACK_LINK_PENDING_CAP,
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
} from './tokens';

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

/** The link transaction's bounds, for a mint and its mirror (CAN-9008). */
export const SLACK_INTENT_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

export async function mintSlackConnectIntent(
  db: SlackConnectIntentDb,
  input: {
    readonly userId: number;
    readonly agentRemoteIdentityId: number;
    readonly now?: Date;
  },
): Promise<MintSlackConnectIntentResult> {
  const now = input.now ?? new Date();
  const intent = mintLinkSecret();
  const expiresAt = new Date(now.getTime() + SLACK_CONNECT_INTENT_TTL_MS);
  return db.$transaction(async (tx) => {
    await tx.slackConnectIntent.deleteMany({
      where: {
        userId: input.userId,
        OR: [
          { expiresAt: { lte: now } },
          { consumedAt: { not: null } },
          { agentRemoteIdentityId: input.agentRemoteIdentityId },
        ],
      },
    });
    const pending = await tx.slackConnectIntent.count({
      where: { userId: input.userId },
    });
    if (pending >= SLACK_LINK_PENDING_CAP) {
      return { ok: false, reason: 'too_many_attempts' } as const;
    }
    await tx.slackConnectIntent.create({
      data: {
        tokenHash: hashLinkSecret(intent),
        userId: input.userId,
        agentRemoteIdentityId: input.agentRemoteIdentityId,
        expiresAt,
      },
    });
    // The account's intents on the channel tables too (CAN-9008).
    await mirrorUserLinkAttempts(tx, 'slack', input.userId);
    return { ok: true, intent, expiresAt } as const;
  }, SLACK_INTENT_TRANSACTION);
}

export type RedeemSlackConnectIntentResult =
  | {
      readonly ok: true;
      readonly agentRemoteIdentityId: number;
    }
  | { readonly ok: false; readonly reason: 'intent_invalid' };

/**
 * Consumes the intent in one conditional update: hash match, unexpired,
 * unconsumed and owned by `userId`. Anything else is `intent_invalid` and
 * consumes nothing. A redeemed intent stays consumed even if the caller's
 * later checks fail.
 */
export async function redeemSlackConnectIntent(
  db: OAuthDb,
  input: {
    readonly userId: number;
    readonly intent: string;
    readonly now?: Date;
  },
): Promise<RedeemSlackConnectIntentResult> {
  if (!isLinkSecretShape(input.intent)) {
    return { ok: false, reason: 'intent_invalid' };
  }
  const now = input.now ?? new Date();
  const tokenHash = hashLinkSecret(input.intent);
  const consumed = await db.slackConnectIntent.updateMany({
    where: {
      tokenHash,
      userId: input.userId,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) return { ok: false, reason: 'intent_invalid' };
  const row = await db.slackConnectIntent.findUnique({
    where: { tokenHash },
    select: { agentRemoteIdentityId: true, userId: true },
  });
  if (!row || row.userId !== input.userId) {
    return { ok: false, reason: 'intent_invalid' };
  }
  return { ok: true, agentRemoteIdentityId: row.agentRemoteIdentityId };
}
