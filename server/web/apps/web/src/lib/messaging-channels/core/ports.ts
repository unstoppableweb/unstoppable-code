import type { HostedSlackThread } from '@canopy/protocol/remote-control/channels';
import type {
  ChannelId,
  ChannelLinkFlow,
  ChannelMessageKind,
  ChannelReplyTarget,
} from './contract';

export type ChannelClaimedWrite = 'ok' | 'claim_lost';

export interface ChannelEventRecordFields {
  readonly kind: ChannelMessageKind;
  readonly eventTime: Date;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  readonly fileCount: number;
  readonly createdAt: Date;
}

export interface ChannelEventIngressStore<K, R> {
  insert(record: R): Promise<'inserted' | 'duplicate'>;
  markPublished(key: K, publishedAt: Date): Promise<void>;
}

export interface ChannelClaimedEvent<K> {
  readonly key: K;
  readonly eventType: string;
}

export interface ChannelEventClaimOptions {
  readonly now: Date;
  readonly createdAtOrBefore: Date;
  readonly createdAfter: Date;
  readonly leaseExpiredAtOrBefore: Date;
  readonly limit: number;
  readonly channel: ChannelId;
}

export interface ChannelEventSweepStore<K> {
  markPublished(key: K, publishedAt: Date): Promise<void>;
  claimPending(
    options: ChannelEventClaimOptions,
  ): Promise<readonly ChannelClaimedEvent<K>[]>;
  abandonStale(createdBefore: Date, now: Date, limit: number): Promise<number>;
  clearText(createdBefore: Date, limit: number): Promise<number>;
  deleteExpired(createdBefore: Date, limit: number): Promise<number>;
  pruneNotices(before: Date, limit: number): Promise<number>;
}

export interface ChannelDispatchRow<N> {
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
  readonly native: N;
}

export type ChannelDispatchClaimResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly attempts: number;
    }
  | { readonly ok: false; readonly reason: 'completed' }
  | {
      readonly ok: false;
      readonly reason: 'held';
      readonly remainingMs: number;
    };

export type ChannelStatusReservation =
  | 'reserved'
  | 'already_posted'
  | 'claim_lost';

export type ChannelBusyStatusReservation =
  | ChannelStatusReservation
  | 'suppressed';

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
  ): Promise<ChannelStatusReservation>;
  reserveBusyStatusPost?(
    key: K,
    token: string,
    now: Date,
  ): Promise<ChannelBusyStatusReservation>;
  clearStatusPost(key: K, token: string, stampedAt: Date): Promise<void>;
  complete(
    key: K,
    token: string,
    outcome: string,
    now: Date,
  ): Promise<ChannelClaimedWrite>;
}

export interface ChannelDispatchInsert {
  readonly userId: number;
  readonly linkId: number;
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

export const CHANNEL_SETUP_NOTICE_WINDOW_MS = 24 * 60 * 60_000;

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

export type ChannelAmbientOwner<N> =
  | { readonly kind: 'owner'; readonly row: N }
  | { readonly kind: 'none' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'claim_lost' };

export interface ChannelFollowUpStore<N> {
  isEligible(row: N): Promise<boolean>;
  isAmbientEligible?(row: N): Promise<boolean>;
  settleAmbientOwner?(
    row: N,
    claimToken: string,
  ): Promise<ChannelAmbientOwner<N>>;
  stopConversation(row: N, now: Date): Promise<void>;
}

export interface ChannelAgentThread {
  readonly chatId: string;
  readonly thread: HostedSlackThread | null;
}

export interface ChannelAgentThreadStore<N> {
  find(
    row: N,
    kind: ChannelMessageKind,
    userId: number,
  ): Promise<ChannelAgentThread | null>;
  reserveOfflineNote(row: N, now: Date): Promise<boolean>;
  revertOfflineNote(row: N, notedAt: Date): Promise<void>;
}

export type ChannelReplyFinalKind =
  | 'reply'
  | 'deadline'
  | 'turn_stopped'
  | 'not_found';

export type ChannelReplyResultKind = 'reply' | 'deadline' | 'turn_stopped';

export type ChannelTrackingState =
  | 'active'
  | 'done'
  | 'stopped'
  | 'expired'
  | 'superseded';

export interface ChannelReplyRow<N> {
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
  readonly finalMessageRef: string | null;
  readonly finalCardBase: string | null;
  readonly approvalReservedAt: Date | null;
  readonly pendingMarkedAt: Date | null;
  readonly resultExpectedAt: Date | null;
  readonly resultMessageId: string | null;
  readonly resultKind: ChannelReplyResultKind | null;
  readonly resultReservedAt: Date | null;
  readonly resultPostedAt: Date | null;
  readonly platformRetryAt: Date | null;
  readonly replyCompletedAt: Date | null;
  readonly trackingState: ChannelTrackingState | null;
  readonly trackingStartedAt: Date | null;
  readonly trackingCardEditedAt: Date | null;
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

export interface ChannelAmbientLimits {
  readonly perConversation: number;
  readonly perOwner: number;
  readonly windowMs: number;
}

export type ChannelAmbientReservation =
  | 'reserved'
  | 'superseded'
  | 'stopped'
  | 'limited'
  | 'already'
  | 'claim_lost';

export interface ChannelReplyStore<K, N> {
  load(key: K): Promise<ChannelReplyRow<N> | null>;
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
  hasOtherWorkingHolder(
    key: K,
    row: ChannelReplyRow<N>,
    sentAfter: Date,
  ): Promise<boolean>;
  complete(
    key: K,
    token: string,
    outcome: string,
    now: Date,
    trackingEnd?: Exclude<ChannelTrackingState, 'active'>,
  ): Promise<ChannelClaimedWrite>;
}

export type ChannelUpdateKind = 'post' | 'status' | 'none' | 'expired';

export type ChannelUpdateStatusKind = 'progress' | 'blocked' | 'done';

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

export interface ChannelTrackingStore<K> {
  startTracking(key: K, token: string, now: Date): Promise<ChannelClaimedWrite>;
  park(key: K, token: string): Promise<ChannelClaimedWrite>;
  claimUpdate(
    key: K,
    token: string,
    row: { readonly id: bigint; readonly chatId: string },
    messageId: string,
  ): Promise<ChannelUpdateClaim>;
  reserveUpdate(
    key: K,
    token: string,
    updateId: bigint,
    now: Date,
    anyState?: boolean,
  ): Promise<ChannelUpdateReservation>;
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
  loadUpdates(rowId: bigint): Promise<readonly ChannelUpdateRow[]>;
  nextTrackedBoundary(chatId: string, sentAt: Date): Promise<string | null>;
}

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
      readonly reason: string;
      readonly connectionExternalId?: string;
    };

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

export interface ChannelIdentity {
  readonly channel: string;
  readonly realm: string;
  readonly externalUserId: string;
}

export interface ChannelLinkStore<L> {
  loadActiveLink(identity: ChannelIdentity): Promise<L | null>;
}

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
  readonly redirectUri?: string | null;
}

export interface ChannelLinkAttempt extends NewChannelLinkAttempt {
  readonly id: number;
}

export interface ChannelLinkAttemptStore {
  create(attempt: NewChannelLinkAttempt, now: Date): Promise<void>;
  consume(
    channel: string,
    stateHash: string,
    now: Date,
  ): Promise<ChannelLinkAttempt | null>;
}
