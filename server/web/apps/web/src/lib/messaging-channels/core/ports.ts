// ---------------------------------------------------------------------------
// The store ports the channel core reads and writes through (CAN-9003).
//
// Every port is generic in the event key `K`: Slack's `(team, app, event)`
// triple on its own tables (`lib/slack/channel-ports.ts`), or a channel,
// realm and event key on the channel-neutral tables
// (`../stores/prisma-channel-stores.ts`). The core passes keys through
// untouched. `N` is the adapter's own view of a row (the Slack row, for
// example), which the core hands back to the binding and never reads.
//
// Every write after a claim checks the claim token and answers `claim_lost`
// when another copy took the row; the core then stops without posting.
// ---------------------------------------------------------------------------

import type {
  ChannelId,
  ChannelLinkFlow,
  ChannelMessageKind,
  ChannelReplyTarget,
} from './contract';

/** A guarded write's answer: done, or the claim token no longer matches. */
export type ChannelClaimedWrite = 'ok' | 'claim_lost';

// ---------------------------------------------------------------------------
// Ingress
// ---------------------------------------------------------------------------

/** A message to record, text already encrypted. */
export interface ChannelEventRecordFields {
  readonly kind: ChannelMessageKind;
  readonly eventTime: Date;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  readonly fileCount: number;
  readonly createdAt: Date;
}

/** Where ingress records a message once, and stamps its publish. */
export interface ChannelEventIngressStore<K, R> {
  /** Inserts the row, or nothing when the key exists (a provider retry). */
  insert(record: R): Promise<'inserted' | 'duplicate'>;
  /** Stamps `publishedAt` on the row when it is not stamped yet. */
  markPublished(key: K, publishedAt: Date): Promise<void>;
}

/** A pending row the sweeper leased for one publish attempt. */
export interface ChannelClaimedEvent<K> {
  readonly key: K;
  readonly eventType: string;
}

export interface ChannelEventClaimOptions {
  readonly now: Date;
  /** Only rows created at or before this, clear of in-flight publishes. */
  readonly createdAtOrBefore: Date;
  /** Only rows created after this; older pending rows are being abandoned. */
  readonly createdAfter: Date;
  /** Only rows never attempted, or last attempted at or before this. */
  readonly leaseExpiredAtOrBefore: Date;
  readonly limit: number;
  /**
   * Only this channel's rows. Each sweeper publishes to its own channel's
   * topic, so it claims only that channel's rows: another channel's row
   * would be published where no worker handles it, and marked published.
   */
  readonly channel: ChannelId;
}

/** What the sweeper recovers, clears and deletes rows through. */
export interface ChannelEventSweepStore<K> {
  markPublished(key: K, publishedAt: Date): Promise<void>;
  claimPending(
    options: ChannelEventClaimOptions,
  ): Promise<readonly ChannelClaimedEvent<K>[]>;
  abandonStale(createdBefore: Date, now: Date, limit: number): Promise<number>;
  clearText(createdBefore: Date, limit: number): Promise<number>;
  deleteExpired(createdBefore: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` setup notice rows last sent before `before`. */
  pruneNotices(before: Date, limit: number): Promise<number>;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** A recorded message as the dispatch worker reads it. */
export interface ChannelDispatchRow<N> {
  /** The stored type; the binding maps it to a kind, or to unsupported. */
  readonly eventType: string;
  readonly eventTime: Date;
  readonly target: ChannelReplyTarget;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  readonly fileCount: number;
  readonly abandonedAt: Date | null;
  readonly dispatchAttempts: number;
  readonly dispatchSendStartedAt: Date | null;
  readonly statusPostedAt: Date | null;
  readonly dispatchCompletedAt: Date | null;
  /** The adapter's own view of the row, for the binding only. */
  readonly native: N;
}

export type ChannelDispatchClaimResult =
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

/** The dispatch worker's claim and outcome writes on the event row. */
export interface ChannelDispatchEventStore<K, N> {
  load(key: K): Promise<ChannelDispatchRow<N> | null>;
  claim(
    key: K,
    token: string,
    leaseMs: number,
  ): Promise<ChannelDispatchClaimResult>;
  release(key: K, token: string): Promise<void>;
  markSendStarted(
    key: K,
    token: string,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  reserveStatusPost(
    key: K,
    token: string,
    now: Date,
  ): Promise<'reserved' | 'already_posted' | 'claim_lost'>;
  clearStatusPost(key: K, token: string, stampedAt: Date): Promise<void>;
  complete(
    key: K,
    token: string,
    outcome: string,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
}

/** What the dispatch worker records once the computer took the send. */
export interface ChannelDispatchInsert {
  readonly userId: number;
  readonly linkId: number;
  /** `AgentRemoteIdentity.externalId` of the computer. */
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly worktreeId: string | null;
  readonly delivery: 'accepted' | 'queued' | null;
  readonly sentAt: Date;
  readonly source: ChannelMessageKind;
}

export type ChannelMappingInsertResult =
  | 'inserted'
  | 'recorded'
  | 'duplicate_message'
  | 'claim_lost';

export interface ChannelDispatchStore<K> {
  /** Whether the event already has its mapping (an earlier attempt sent it). */
  hasMapping(key: K): Promise<boolean>;
  insertMapping(
    key: K,
    claimToken: string,
    insert: ChannelDispatchInsert,
  ): Promise<ChannelMappingInsertResult>;
}

export interface ChannelSetupNoticePrevious {
  readonly sentAt: Date;
  readonly reason: string;
}

export type ChannelSetupNoticeReservation =
  | {
      readonly reserved: true;
      readonly previous: ChannelSetupNoticePrevious | null;
    }
  | { readonly reserved: false };

/** The window a sender hears at most one setup notice in. */
export const CHANNEL_SETUP_NOTICE_WINDOW_MS = 24 * 60 * 60_000;

/** One setup notice per sender per day, whatever the reason. */
export interface ChannelSetupNoticeStore<N> {
  reserve(
    row: N,
    reason: string,
    now: Date,
  ): Promise<ChannelSetupNoticeReservation>;
  revert(
    row: N,
    sentAt: Date,
    previous: ChannelSetupNoticePrevious | null,
  ): Promise<void>;
}

/** Whose agent an ambient message goes to, as the channel settled it. */
export type ChannelAmbientOwner<N> =
  | { readonly kind: 'owner'; readonly row: N }
  | { readonly kind: 'none' }
  /** Can't tell yet (a transient failure): retry the message. */
  | { readonly kind: 'retry' }
  | { readonly kind: 'claim_lost' };

/** The follow-up window and the stop command, per sender and thread. */
export interface ChannelFollowUpStore<N> {
  isEligible(row: N): Promise<boolean>;
  /**
   * Whether an ambient message may still be sent (CAN-9801): it still holds
   * its claim, the thread's ambient replies aren't stopped and nobody wrote
   * in the thread since. A channel without it never sends one.
   */
  isAmbientEligible?(row: N): Promise<boolean>;
  /**
   * Settles whose agent an eligible ambient message goes to, under the
   * dispatch claim `claimToken`, before anything reads its owner (CAN-9802):
   * the row, with its owner changed when the channel's own rule picks another
   * (written to the row first), or `none` when nobody may have it. A channel
   * without it keeps the row's owner.
   */
  settleAmbientOwner?(
    row: N,
    claimToken: string,
  ): Promise<ChannelAmbientOwner<N>>;
  /**
   * Stops the sender's conversation in the thread, before this message, and
   * the thread's ambient replies.
   */
  stopConversation(row: N, now: Date): Promise<void>;
}

// ---------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------

export type ChannelReplyFinalKind =
  | 'reply'
  | 'deadline'
  | 'turn_stopped'
  | 'not_found';

export type ChannelReplyResultKind = 'reply' | 'deadline' | 'turn_stopped';

/** Where a tracked row's work tracking stands. */
export type ChannelTrackingState =
  | 'active'
  | 'done'
  | 'stopped'
  | 'expired'
  | 'superseded';

/** The mapping row and its reply state, as the reply worker reads it. */
export interface ChannelReplyRow<N> {
  /** The mapping row's id, for its tracked updates. */
  readonly id: bigint;
  readonly target: ChannelReplyTarget;
  readonly userId: number;
  readonly linkId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly sentAt: Date;
  readonly source: ChannelMessageKind;
  readonly finalKind: ChannelReplyFinalKind | null;
  readonly finalReservedAt: Date | null;
  readonly finalPostedAt: Date | null;
  /** The posted final message's id on the app (a tracked row's card). */
  readonly finalMessageRef: string | null;
  /**
   * The text the worker posted as the final message, kept so a card edit
   * never reads the conversation back (CAN-10212). Null when the post was
   * confirmed by a read-back, on a row from before it, and on a completed
   * row.
   */
  readonly finalCardBase: string | null;
  readonly approvalReservedAt: Date | null;
  /**
   * When a follow-up's pending mark was added (CAN-9846), once its turn
   * decided to reply; null while it never was.
   */
  readonly pendingMarkedAt: Date | null;
  readonly resultExpectedAt: Date | null;
  readonly resultMessageId: string | null;
  readonly resultKind: ChannelReplyResultKind | null;
  readonly resultReservedAt: Date | null;
  readonly resultPostedAt: Date | null;
  /** The earliest next app call after a long `Retry-After`. */
  readonly platformRetryAt: Date | null;
  readonly replyCompletedAt: Date | null;
  /** Null on a row that never tracked its work. */
  readonly trackingState: ChannelTrackingState | null;
  readonly trackingStartedAt: Date | null;
  readonly trackingCardEditedAt: Date | null;
  /** Confirmed update posts, against the post cap. */
  readonly trackingPostCount: number;
  readonly native: N;
}

export type ChannelReplyClaimResult =
  | { readonly ok: true; readonly attempts: number }
  | { readonly ok: false; readonly reason: 'completed' | 'held' };

export type ChannelReplyFinalReservation =
  | { readonly result: 'reserved' }
  | { readonly result: 'already' }
  | { readonly result: 'claim_lost' };

export type ChannelReplySlotReservation = 'reserved' | 'already' | 'claim_lost';

export type ChannelReplyResultClaim = 'claimed' | 'taken' | 'claim_lost';

/** The ambient reply limits (CAN-9801), per conversation (a Slack channel). */
export interface ChannelAmbientLimits {
  /** Across every agent, in the rolling window. */
  readonly perConversation: number;
  /** For one owner's agent, in the rolling window. */
  readonly perOwner: number;
  readonly windowMs: number;
}

/**
 * An ambient final reservation's answer (CAN-9801): reserved, or why the
 * reply stays silent. `superseded`: a person or another agent wrote in the
 * thread after the message; `stopped`: the thread's ambient replies were
 * stopped; `limited`: a limit is reached.
 */
export type ChannelAmbientReservation =
  | 'reserved'
  | 'superseded'
  | 'stopped'
  | 'limited'
  | 'already'
  | 'claim_lost';

export interface ChannelReplyStore<K, N> {
  load(key: K): Promise<ChannelReplyRow<N> | null>;
  /**
   * Reserves an ambient row's final reply slot (CAN-9801), under one lock per
   * conversation, only while: the thread's ambient replies aren't stopped, no
   * person other than the message's own sender wrote in the thread after it
   * (CAN-9835), no agent post in the thread was reserved or posted after it,
   * and the conversation's ambient replies in `limits.windowMs` are under
   * both limits. A channel without it never posts an ambient reply.
   */
  reserveAmbientFinal?(
    key: K,
    token: string,
    limits: ChannelAmbientLimits,
    now: Date,
  ): Promise<ChannelAmbientReservation>;
  claim(
    key: K,
    token: string,
    leaseMs: number,
  ): Promise<ChannelReplyClaimResult>;
  release(key: K, token: string): Promise<void>;
  reserveFinal(
    key: K,
    token: string,
    kind: ChannelReplyFinalKind,
    now: Date,
  ): Promise<ChannelReplyFinalReservation>;
  restampFinal(key: K, token: string, now: Date): Promise<ChannelClaimedWrite>;
  /** `cardBase`: the text just posted, when this send itself landed. */
  confirmFinal(
    key: K,
    token: string,
    ref: string | null,
    now: Date,
    cardBase?: string,
  ): Promise<ChannelClaimedWrite>;
  clearFinal(
    key: K,
    token: string,
    reservedAt: Date,
  ): Promise<ChannelClaimedWrite>;
  reserveApproval(
    key: K,
    token: string,
    now: Date,
  ): Promise<ChannelReplySlotReservation>;
  confirmApproval(
    key: K,
    token: string,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  clearApproval(
    key: K,
    token: string,
    reservedAt: Date,
  ): Promise<ChannelClaimedWrite>;
  /**
   * Records, before a follow-up's pending mark is added (CAN-9846), that it
   * is: `already` when an earlier copy did, so the mark is added at most once.
   */
  reservePendingMark(
    key: K,
    token: string,
    now: Date,
  ): Promise<ChannelReplySlotReservation>;
  expectResult(key: K, token: string, now: Date): Promise<ChannelClaimedWrite>;
  claimResultMessage(
    key: K,
    token: string,
    messageId: string,
  ): Promise<ChannelReplyResultClaim>;
  reserveResult(
    key: K,
    token: string,
    kind: ChannelReplyResultKind,
    now: Date,
  ): Promise<ChannelReplySlotReservation>;
  restampResult(key: K, token: string, now: Date): Promise<ChannelClaimedWrite>;
  confirmResult(
    key: K,
    token: string,
    ref: string | null,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  clearResult(
    key: K,
    token: string,
    reservedAt: Date,
  ): Promise<ChannelClaimedWrite>;
  setPlatformRetryAt(
    key: K,
    token: string,
    at: Date,
  ): Promise<ChannelClaimedWrite>;
  /**
   * Whether another mention or DM row of the same thread still holds the
   * "working" status, sent after `sentAfter`. The caller's own release must
   * already be written.
   */
  hasOtherWorkingHolder(
    key: K,
    row: ChannelReplyRow<N>,
    sentAfter: Date,
  ): Promise<boolean>;
  /**
   * Terminal: records the outcome and clears the claim. On a tracked row it
   * also writes `trackingEnd`, so a completed row never stays `active`.
   */
  complete(
    key: K,
    token: string,
    outcome: string,
    now: Date,
    trackingEnd?: Exclude<ChannelTrackingState, 'active'>,
  ): Promise<ChannelClaimedWrite>;
}

/** What a processed update did. */
export type ChannelUpdateKind = 'post' | 'status' | 'none' | 'expired';

/** The status an update carried. */
export type ChannelUpdateStatusKind = 'progress' | 'blocked' | 'done';

/** One update a tracked row claimed. */
export interface ChannelUpdateRow {
  readonly id: bigint;
  readonly seq: number;
  readonly messageId: string;
  readonly kind: ChannelUpdateKind | null;
  readonly statusKind: ChannelUpdateStatusKind | null;
  readonly attempts: number;
  readonly reservedAt: Date | null;
  readonly postedAt: Date | null;
  readonly cardEditedAt: Date | null;
  readonly completedAt: Date | null;
}

export type ChannelUpdateClaim =
  | { readonly result: 'claimed'; readonly update: ChannelUpdateRow }
  | { readonly result: 'taken' }
  | { readonly result: 'claim_lost' };

export type ChannelUpdateReservation =
  | 'reserved'
  | 'already'
  | 'stopped'
  | 'claim_lost';

/**
 * Work tracking (slack work tracking): after an acknowledgment that armed a
 * watcher, the row follows the work, edits its status card and posts each
 * update. A channel whose tables can't track yet leaves this out and keeps
 * the one-result path.
 */
export interface ChannelTrackingStore<K> {
  /** Starts tracking while the row has never tracked. */
  startTracking(key: K, token: string, now: Date): Promise<ChannelClaimedWrite>;
  /** Parks a tracked row: stamps the check, clears the claim. */
  park(key: K, token: string): Promise<ChannelClaimedWrite>;
  /** Claims `messageId` as one of the row's updates; `taken` when held. */
  claimUpdate(
    key: K,
    token: string,
    row: { readonly id: bigint; readonly chatId: string },
    messageId: string,
  ): Promise<ChannelUpdateClaim>;
  /** Reserves an update's post while active (or in any state, when asked). */
  reserveUpdate(
    key: K,
    token: string,
    updateId: bigint,
    now: Date,
    anyState?: boolean,
  ): Promise<ChannelUpdateReservation>;
  /** Confirms an update's post and counts it once. */
  confirmUpdate(
    key: K,
    token: string,
    updateId: bigint,
    ref: string | null,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  clearUpdate(
    key: K,
    token: string,
    updateId: bigint,
    reservedAt: Date,
  ): Promise<ChannelClaimedWrite>;
  setUpdateKind(
    key: K,
    token: string,
    updateId: bigint,
    kind: ChannelUpdateKind | null,
    statusKind: ChannelUpdateStatusKind | null,
  ): Promise<ChannelClaimedWrite>;
  markCardEdited(
    key: K,
    token: string,
    updateId: bigint | null,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  bumpUpdateAttempts(
    key: K,
    token: string,
    updateId: bigint,
  ): Promise<number | 'claim_lost'>;
  finishUpdate(
    key: K,
    token: string,
    updateId: bigint,
    kind: ChannelUpdateKind,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
  /** The row's updates, by `seq`. */
  loadUpdates(rowId: bigint): Promise<readonly ChannelUpdateRow[]>;
  /** The first later tracked request's message in the tab, or null. */
  nextTrackedBoundary(chatId: string, sentAt: Date): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** A sender resolved to their linked account and one computer, or why not. */
export type ChannelTarget =
  | {
      readonly ok: true;
      readonly userId: number;
      readonly linkId: number;
      readonly connection: { readonly id: number; readonly externalId: string };
      readonly desktop: {
        readonly remoteId: string;
        readonly relayDeviceId: string;
        readonly name: string;
        readonly online: boolean;
      };
    }
  | {
      readonly ok: false;
      /** A channel-specific refusal reason, written into the outcome. */
      readonly reason: string;
      /** Set for a paused connection, for a direct link to Resume it. */
      readonly connectionExternalId?: string;
    };

/** Why a sender gets a setup notice; the adapter words each one. */
export type ChannelSetupNoticeKind =
  | 'connect'
  | 'reconnect'
  | 'paused'
  | 'gate_off'
  | 'update'
  | 'not_available';

export type ChannelSetupNotice =
  | { readonly kind: Exclude<ChannelSetupNoticeKind, 'paused'> }
  | { readonly kind: 'paused'; readonly connectionExternalId: string };

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** One app identity: the key of an active link. */
export interface ChannelIdentity {
  readonly channel: string;
  readonly realm: string;
  readonly externalUserId: string;
}

/** Where links are read; a channel's link flow writes them. */
export interface ChannelLinkStore<L> {
  /** The identity's active link, loaded for evaluation, or null. */
  loadActiveLink(identity: ChannelIdentity): Promise<L | null>;
}

/** A one-time link attempt to create; secrets arrive already hashed. */
export interface NewChannelLinkAttempt {
  readonly channel: string;
  readonly flow: ChannelLinkFlow;
  readonly stateHash: string;
  readonly nonceHash: string | null;
  readonly userId: number;
  readonly sessionId: string | null;
  readonly realm: string | null;
  readonly agentRemoteIdentityId: number | null;
  readonly expiresAt: Date;
  /**
   * The exact OAuth `redirect_uri` the start sent, for flows whose token
   * exchange must repeat it (Discord); absent for the others.
   */
  readonly redirectUri?: string | null;
}

export interface ChannelLinkAttempt extends NewChannelLinkAttempt {
  readonly id: number;
}

/** One-time link state: created once, consumed at most once. */
export interface ChannelLinkAttemptStore {
  /** Creates the attempt, first deleting the person's spent or expired ones. */
  create(attempt: NewChannelLinkAttempt, now: Date): Promise<void>;
  /**
   * Consumes the unexpired, unconsumed attempt with `stateHash` for
   * `channel`, once: a second consume, or a stale one, answers null.
   */
  consume(
    channel: string,
    stateHash: string,
    now: Date,
  ): Promise<ChannelLinkAttempt | null>;
}
