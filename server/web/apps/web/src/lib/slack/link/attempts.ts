// ---------------------------------------------------------------------------
// Sign in with Slack attempts (CAN-7606): one row per round trip to Slack.
//
// The row pins everything the callback must not take from the request: the
// account and browser session, brand, frontend origin, the exact
// `redirect_uri` and the computer. State and nonce are stored as SHA-256
// hashes only.
//
// Creating an attempt, in one transaction:
// 1. deletes the person's expired and consumed attempts;
// 2. deletes the unconsumed attempts of the same browser session (the state
//    cookie has one name, so an earlier attempt there can't complete anyway);
// 3. refuses with `too_many_attempts` when 5 unexpired attempts remain.
// The cap is a soft bound under concurrent starts.
// ---------------------------------------------------------------------------

import type { OAuthDb } from '@/lib/oauth-server/contract';
import { mirrorUserLinkAttempts } from '../channel-tables/mirror-sql';
import { SLACK_LINK_PENDING_CAP } from './tokens';

export const SLACK_LINK_ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const SLACK_LINK_ATTEMPT_TTL_SECONDS = SLACK_LINK_ATTEMPT_TTL_MS / 1000;

export interface NewSlackLinkAttempt {
  readonly stateHash: string;
  readonly nonceHash: string;
  readonly userId: number;
  readonly sessionId: string;
  readonly brand: string;
  readonly frontendOrigin: string;
  readonly redirectUri: string;
  readonly agentRemoteIdentityId: number;
  readonly expiresAt: Date;
}

export interface SlackLinkAttemptRecord extends NewSlackLinkAttempt {
  readonly id: number;
  readonly consumedAt: Date | null;
}

export type CreateSlackLinkAttemptResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'too_many_attempts' };

export interface SlackLinkAttemptDb {
  $transaction<T>(fn: (tx: OAuthDb) => Promise<T>): Promise<T>;
}

export async function createSlackLinkAttempt(
  db: SlackLinkAttemptDb,
  attempt: NewSlackLinkAttempt,
  now: Date,
): Promise<CreateSlackLinkAttemptResult> {
  return db.$transaction(async (tx) => {
    await tx.slackLinkAttempt.deleteMany({
      where: {
        userId: attempt.userId,
        OR: [
          { expiresAt: { lte: now } },
          { consumedAt: { not: null } },
          { sessionId: attempt.sessionId },
        ],
      },
    });
    const pending = await tx.slackLinkAttempt.count({
      where: { userId: attempt.userId },
    });
    if (pending >= SLACK_LINK_PENDING_CAP) {
      return { ok: false, reason: 'too_many_attempts' } as const;
    }
    await tx.slackLinkAttempt.create({ data: { ...attempt } });
    // The account's attempts on the channel tables too (CAN-9008).
    await mirrorUserLinkAttempts(tx, 'slack', attempt.userId);
    return { ok: true } as const;
  });
}

const ATTEMPT_SELECT = {
  id: true,
  stateHash: true,
  nonceHash: true,
  userId: true,
  sessionId: true,
  brand: true,
  frontendOrigin: true,
  redirectUri: true,
  agentRemoteIdentityId: true,
  expiresAt: true,
  consumedAt: true,
} as const;

export async function findSlackLinkAttempt(
  db: OAuthDb,
  stateHash: string,
): Promise<SlackLinkAttemptRecord | null> {
  return db.slackLinkAttempt.findUnique({
    where: { stateHash },
    select: ATTEMPT_SELECT,
  });
}

/**
 * Consumes the attempt in one conditional update (unexpired, unconsumed).
 * `false` means another callback won the race or it expired meanwhile.
 */
export async function consumeSlackLinkAttempt(
  db: OAuthDb,
  id: number,
  now: Date,
): Promise<boolean> {
  const consumed = await db.slackLinkAttempt.updateMany({
    where: { id, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now },
  });
  return consumed.count === 1;
}
