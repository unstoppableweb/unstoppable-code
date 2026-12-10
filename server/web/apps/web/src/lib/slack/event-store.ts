// ---------------------------------------------------------------------------
// The Slack mentions `POST /api/v1/slack/events` records (CAN-7605), and the
// eligible thread follow-ups (`event_type` `message`, CAN-7832), ambient
// messages for another agent's owner (`ambient`, CAN-9801), messages that tag
// a linked person (`tagged`, CAN-9802), untagged posts on a topic relevant
// to linked people (`topic`, CAN-9803), and direct messages to the bot
// (`event_type` `direct_message`, CAN-8124).
//
// One row per Slack team, app and event id, which is the dedupe key: a Slack
// retry of the same delivery inserts nothing. The message text is kept as an
// envelope-encrypted secret whose AAD binds it to that triple, so a row's
// ciphertext cannot be replayed under another event. Rows are addressed by
// the triple everywhere. The rows live in `channel_events`
// (`channel-tables/message-stores.ts`).
//
// Publish states: `publishedAt` and `abandonedAt` both null is pending;
// `publishedAt` set is enqueued; `abandonedAt` set is terminal and wins over
// a late stamp. The endpoint publishes a new row once; the sweeper
// (`event-sweep.ts`) claims, republishes, abandons and expires the rest.
// Every age cutoff compares `createdAt` against a time the caller passes.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';

/** The triple a row, and the dispatch job announcing it, is keyed on. */
export interface SlackEventKey {
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
}

/** A mention to record, text already encrypted. */
export interface SlackEventRecord extends SlackEventKey {
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  /** The sender's own team (`event.user_team`); null when Slack sent none. */
  readonly senderTeamId: string | null;
  /** The envelope's Enterprise Grid id; null outside Enterprise Grid. */
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  /** How many files Slack listed on the message; 0 for none. */
  readonly fileCount: number;
  readonly createdAt: Date;
  /**
   * An ambient message's owner (CAN-9801): the person whose agent handles
   * it, and their own team (null for the install's). Absent when the sender
   * is the owner.
   */
  readonly owner?: SlackMessageOwner;
  /**
   * A message that tags linked people (CAN-9802): their Slack user ids, in
   * the order the message names them, `owner` being the first. The dispatch
   * worker gives the message to the first one who is a member of the
   * channel. Absent on every other message.
   */
  readonly ownerCandidates?: readonly string[];
  /**
   * A post on a topic relevant to linked people (CAN-9803): each candidate's
   * match sum, in `ownerCandidates`' order, which ranks them by it. Absent on
   * every other message.
   */
  readonly ownerCandidateWeights?: readonly number[];
  /**
   * The message's claim (CAN-9801), recorded with the row in one
   * transaction. An untagged path's claim never displaces another: the row
   * is then not recorded (`duplicate`). A mention takes the claim.
   */
  readonly claim?: SlackMessageClaimKind;
}

/** Whose agent an ambient message goes to (CAN-9801). */
export interface SlackMessageOwner {
  readonly userId: string;
  readonly teamId: string | null;
}

/** Which path claimed a Slack message (CAN-9801). */
export type SlackMessageClaimKind = 'mention' | 'follow_up' | 'ambient';

/** A row as the dispatch worker (CAN-7607) reads it. */
export interface SlackDispatchEventRow extends SlackEventKey {
  /**
   * `app_mention`, `message` for a thread follow-up (CAN-7832), `ambient`
   * for another person's message an owner's agent handles (CAN-9801),
   * `tagged` for a message that tags a linked person, handled as an ambient
   * message by that person's agent (CAN-9802), `topic` for an untagged post
   * on a topic relevant to linked people, handled as an ambient message by
   * the agent whose computer scores it most relevant (CAN-9803), or
   * `direct_message` for a direct message to the bot (CAN-8124). The row,
   * not the job attribute, is the authority: the endpoint wrote it after
   * every filter.
   */
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  readonly senderTeamId: string | null;
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  /** An ambient row's owner (CAN-9801); null when the sender is the owner. */
  readonly owner: SlackMessageOwner | null;
  /**
   * A tagged row's candidate owners (CAN-9802), in the message's order;
   * empty on every other row.
   */
  readonly ownerCandidates: readonly string[];
  /**
   * A topic row's candidates' match sums (CAN-9803), in `ownerCandidates`'
   * order; empty on every other row.
   */
  readonly ownerCandidateWeights: readonly number[];
  /**
   * When a topic row's owner was settled by the relevance competition
   * (CAN-9803); null before, and on every other row.
   */
  readonly ownerSettledAt: Date | null;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  /** How many files Slack listed on the message; 0 for none. */
  readonly fileCount: number;
  readonly abandonedAt: Date | null;
  readonly dispatchAttempts: number;
  readonly dispatchSendStartedAt: Date | null;
  readonly statusPostedAt: Date | null;
  readonly dispatchCompletedAt: Date | null;
}

/** A dispatch claim: the token every later write checks, or why not. */
export type SlackDispatchClaimResult =
  | {
      readonly ok: true;
      readonly token: string;
      /** `dispatch_attempts` after this claim; 1 on the first. */
      readonly attempts: number;
    }
  /** Completed, abandoned or gone: nothing left to do. */
  | { readonly ok: false; readonly reason: 'completed' }
  /** Another claim is live; it lapses in `remainingMs` (database clock). */
  | {
      readonly ok: false;
      readonly reason: 'held';
      readonly remainingMs: number;
    };

/** A guarded write's answer: done, or the claim token no longer matches. */
export type SlackClaimedWrite = 'ok' | 'claim_lost';

/** A pending row the sweeper leased for one publish attempt. */
export interface ClaimedSlackEvent extends SlackEventKey {
  readonly eventType: string;
}

export interface SlackEventClaimOptions {
  readonly now: Date;
  /** Only rows created at or before this, clear of in-flight endpoint publishes. */
  readonly createdAtOrBefore: Date;
  /** Only rows created after this; older pending rows are being abandoned. */
  readonly createdAfter: Date;
  /** Only rows never attempted, or last attempted at or before this. */
  readonly leaseExpiredAtOrBefore: Date;
  readonly limit: number;
}

/** Where mentions are kept; Postgres outside tests. */
export interface SlackEventStore {
  /** Inserts the row, or nothing when the triple exists (a Slack retry). */
  insert(record: SlackEventRecord): Promise<'inserted' | 'duplicate'>;
  /** Stamps `publishedAt` on the row when it is not stamped yet. */
  markPublished(key: SlackEventKey, publishedAt: Date): Promise<void>;
  /** Leases up to `limit` pending rows, skipping any another sweep holds. */
  claimPending(
    options: SlackEventClaimOptions,
  ): Promise<readonly ClaimedSlackEvent[]>;
  /** Abandons up to `limit` pending rows created before `createdBefore`. */
  abandonStale(createdBefore: Date, now: Date, limit: number): Promise<number>;
  /** Clears the text of up to `limit` rows created before `createdBefore`. */
  clearText(createdBefore: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` rows created before `createdBefore`. */
  deleteExpired(createdBefore: Date, limit: number): Promise<number>;
}

/**
 * The dispatch worker's claim and outcome writes (CAN-7607). The claim is one
 * conditional update against the database clock, so pods with skewed clocks
 * agree on the lease. Every write after it checks the claim token.
 */
export interface SlackDispatchEventStore {
  load(key: SlackEventKey): Promise<SlackDispatchEventRow | null>;
  /**
   * Claims a row that is not abandoned, not completed and not held by a live
   * claim; takes a fresh `token` and counts the attempt.
   */
  claim(
    key: SlackEventKey,
    token: string,
    leaseMs: number,
  ): Promise<SlackDispatchClaimResult>;
  /** Clears the claim where `token` still holds it, so a retry claims at once. */
  release(key: SlackEventKey, token: string): Promise<void>;
  /** Stamps the send start; keeps an earlier stamp. */
  markSendStarted(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackClaimedWrite>;
  /**
   * Stamps `statusPostedAt` when it is null, before an ephemeral status:
   * `reserved`, `already_posted` (an earlier attempt stamped it) or
   * `claim_lost`.
   */
  reserveStatusPost(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<'reserved' | 'already_posted' | 'claim_lost'>;
  /** Clears the stamp written at `stampedAt`, after a definite post failure. */
  clearStatusPost(
    key: SlackEventKey,
    token: string,
    stampedAt: Date,
  ): Promise<void>;
  /**
   * Gives a tagged or topic row to the candidate owner the dispatch worker
   * settled on (CAN-9802, CAN-9803), and its message claim with it, while
   * `token` holds the row and no send started. Stamps `ownerSettledAt`.
   */
  setOwner(
    key: SlackEventKey,
    token: string,
    owner: SlackMessageOwner,
  ): Promise<SlackClaimedWrite>;
  /** Completes the row with `outcome` and drops the claim. */
  complete(
    key: SlackEventKey,
    token: string,
    outcome: string,
    now: Date,
  ): Promise<SlackClaimedWrite>;
}

function textAadOf(key: SlackEventKey): string {
  return ['slack-event', key.teamId, key.appId, key.eventId].join(
    AAD_FIELD_SEPARATOR,
  );
}

/**
 * Encrypts a mention's text for its row. Empty text is stored as `null`.
 * The key fields must already be validated Slack ids (they exclude the AAD
 * separator).
 */
export function encryptSlackEventText(
  key: SlackEventKey,
  text: string | undefined,
): { textEnc: string | null; keyVersion: string | null } {
  if (text === undefined || text.length === 0) {
    return { textEnc: null, keyVersion: null };
  }
  const { envelope, keyVersion } = encryptSecret(text, textAadOf(key));
  return { textEnc: envelope, keyVersion };
}

/**
 * Decrypts a row's text, in memory only, for the dispatch worker (CAN-7607).
 * Throws on a missing key or an envelope that belongs to another event.
 */
export function decryptSlackEventText(
  key: SlackEventKey,
  textEnc: string,
  keyVersion: string,
): string {
  return decryptSecret(textEnc, keyVersion, textAadOf(key));
}
