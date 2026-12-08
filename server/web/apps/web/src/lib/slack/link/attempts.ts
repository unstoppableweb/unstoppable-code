// ---------------------------------------------------------------------------
// Sign in with Slack attempts (CAN-7606): one row per round trip to Slack,
// a `channel_link_attempts` row (`channel-tables/links.ts`).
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
