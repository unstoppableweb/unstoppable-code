import 'server-only';
import type {
  ChannelAmbientLimits,
  ChannelAmbientReservation,
} from '@/lib/messaging-channels/core/ports';
import type { SlackDispatchSource } from './dispatch-store';
import type { SlackEventKey, SlackMessageOwner } from './event-store';

export type SlackReplyFinalKind =
  | 'reply'
  | 'deadline'
  | 'turn_stopped'
  | 'not_found';

export function finalKindOf(value: string | null): SlackReplyFinalKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
    case 'not_found':
      return value;
    default:
      return null;
  }
}

export type SlackReplyResultKind = 'reply' | 'deadline' | 'turn_stopped';

export function resultKindOf(
  value: string | null,
): SlackReplyResultKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
      return value;
    default:
      return null;
  }
}

export type SlackTrackingState =
  | 'active'
  | 'done'
  | 'stopped'
  | 'expired'
  | 'superseded';

export function trackingStateOf(
  value: string | null,
): SlackTrackingState | null {
  switch (value) {
    case 'active':
    case 'done':
    case 'stopped':
    case 'expired':
    case 'superseded':
      return value;
    default:
      return null;
  }
}

export type SlackUpdateKind = 'post' | 'status' | 'none' | 'expired';

export function updateKindOf(value: string | null): SlackUpdateKind | null {
  switch (value) {
    case 'post':
    case 'status':
    case 'none':
    case 'expired':
      return value;
    default:
      return null;
  }
}

export type SlackUpdateStatusKind = 'progress' | 'blocked' | 'done';

export function updateStatusKindOf(
  value: string | null,
): SlackUpdateStatusKind | null {
  switch (value) {
    case 'progress':
    case 'blocked':
    case 'done':
      return value;
    default:
      return null;
  }
}

export interface SlackDispatchUpdateRow {
  readonly id: bigint;
  readonly seq: number;
  readonly messageId: string;
  readonly kind: SlackUpdateKind | null;
  readonly statusKind: SlackUpdateStatusKind | null;
  readonly attempts: number;
  readonly reservedAt: Date | null;
  readonly postedAt: Date | null;
  readonly messageTs: string | null;
  readonly cardEditedAt: Date | null;
  readonly completedAt: Date | null;
}

export type SlackUpdateClaim =
  | { readonly result: 'claimed'; readonly update: SlackDispatchUpdateRow }
  | { readonly result: 'taken' }
  | { readonly result: 'claim_lost' };

export type SlackUpdateReservation =
  | 'reserved'
  | 'already'
  | 'stopped'
  | 'claim_lost';

export interface SlackTrackingWake extends SlackEventKey {
  readonly id: bigint;
  readonly stamp: Date;
}

export interface SlackReplyRow extends SlackEventKey {
  readonly id: bigint;
  readonly channelId: string;
  readonly threadTs: string;
  readonly messageTs: string;
  readonly senderUserId: string;
  readonly userId: number;
  readonly slackAccountLinkId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly sentAt: Date;
  readonly source: SlackDispatchSource;
  readonly replyAttempts: number;
  readonly finalKind: SlackReplyFinalKind | null;
  readonly finalReservedAt: Date | null;
  readonly finalPostedAt: Date | null;
  readonly finalMessageTs: string | null;
  readonly finalCardBase: string | null;
  readonly approvalReservedAt: Date | null;
  readonly approvalPostedAt: Date | null;
  readonly pendingMarkedAt: Date | null;
  readonly resultExpectedAt: Date | null;
  readonly resultMessageId: string | null;
  readonly resultKind: SlackReplyResultKind | null;
  readonly resultReservedAt: Date | null;
  readonly resultPostedAt: Date | null;
  readonly resultMessageTs: string | null;
  readonly slackRetryAt: Date | null;
  readonly replyOutcome: string | null;
  readonly replyCompletedAt: Date | null;
  readonly senderTeamId: string | null;
  readonly enterpriseId: string | null;
  readonly owner: SlackMessageOwner | null;
  readonly eventTime: Date;
  readonly trackingState: SlackTrackingState | null;
  readonly trackingStartedAt: Date | null;
  readonly trackingCheckedAt: Date | null;
  readonly trackingCardEditedAt: Date | null;
  readonly trackingPostCount: number;
}

export type SlackReplyClaimResult =
  | { readonly ok: true; readonly attempts: number }
  | { readonly ok: false; readonly reason: 'completed' | 'held' };

export type SlackReplyWrite = 'ok' | 'claim_lost';

export type SlackReplyFinalReservation =
  | { readonly result: 'reserved' }
  | {
      readonly result: 'already';
      readonly kind: SlackReplyFinalKind;
      readonly reservedAt: Date | null;
      readonly postedAt: Date | null;
    }
  | { readonly result: 'claim_lost' };

export type SlackReplyApprovalReservation =
  | 'reserved'
  | 'already'
  | 'claim_lost';

export type SlackReplyResultClaim = 'claimed' | 'taken' | 'claim_lost';

export interface SlackReplyThread {
  readonly channelId: string;
  readonly threadTs: string;
}

export interface SlackReplyStore {
  load(key: SlackEventKey): Promise<SlackReplyRow | null>;
  claim(
    key: SlackEventKey,
    token: string,
    leaseMs: number,
  ): Promise<SlackReplyClaimResult>;
  release(key: SlackEventKey, token: string): Promise<void>;
  reserveFinal(
    key: SlackEventKey,
    token: string,
    kind: SlackReplyFinalKind,
    now: Date,
  ): Promise<SlackReplyFinalReservation>;
  reserveAmbientFinal(
    key: SlackEventKey,
    token: string,
    limits: ChannelAmbientLimits,
    now: Date,
  ): Promise<ChannelAmbientReservation>;
  restampFinal(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  confirmFinal(
    key: SlackEventKey,
    token: string,
    messageTs: string | null,
    now: Date,
    cardBase?: string,
  ): Promise<SlackReplyWrite>;
  clearFinal(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  reserveApproval(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  confirmApproval(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  clearApproval(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  reservePendingMark(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  expectResult(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  claimResultMessage(
    key: SlackEventKey,
    token: string,
    messageId: string,
  ): Promise<SlackReplyResultClaim>;
  reserveResult(
    key: SlackEventKey,
    token: string,
    kind: SlackReplyResultKind,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  restampResult(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  confirmResult(
    key: SlackEventKey,
    token: string,
    messageTs: string | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  clearResult(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  setSlackRetryAt(
    key: SlackEventKey,
    token: string,
    at: Date,
  ): Promise<SlackReplyWrite>;
  hasOtherStatusHolder(
    key: SlackEventKey,
    thread: SlackReplyThread,
    sentAfter: Date,
  ): Promise<boolean>;
  complete(
    key: SlackEventKey,
    token: string,
    outcome: string,
    now: Date,
    trackingEnd?: Exclude<SlackTrackingState, 'active'>,
  ): Promise<SlackReplyWrite>;

  startTracking(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  park(key: SlackEventKey, token: string): Promise<SlackReplyWrite>;
  claimUpdate(
    key: SlackEventKey,
    token: string,
    row: { readonly id: bigint; readonly chatId: string },
    messageId: string,
  ): Promise<SlackUpdateClaim>;
  reserveUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    now: Date,
    anyState?: boolean,
  ): Promise<SlackUpdateReservation>;
  restampUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    now: Date,
  ): Promise<SlackReplyWrite>;
  confirmUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    messageTs: string | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  clearUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  setUpdateKind(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    kind: SlackUpdateKind | null,
    statusKind: SlackUpdateStatusKind | null,
  ): Promise<SlackReplyWrite>;
  markCardEdited(
    key: SlackEventKey,
    token: string,
    updateId: bigint | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  bumpUpdateAttempts(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
  ): Promise<number | 'claim_lost'>;
  finishUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    kind: SlackUpdateKind,
    now: Date,
  ): Promise<SlackReplyWrite>;
  loadUpdates(dispatchId: bigint): Promise<readonly SlackDispatchUpdateRow[]>;
  nextTrackedBoundary(chatId: string, sentAt: Date): Promise<string | null>;
}

export interface SlackTrackingWakeStore {
  requestWake(userId: number, chatId: string): Promise<void>;
  claimDueWakes(
    limit: number,
    backstopMs: number,
  ): Promise<readonly SlackTrackingWake[]>;
  clearWake(id: bigint, stamp: Date): Promise<void>;
}

export function messageLockKey(chatId: string, messageId: string): string {
  return `slack-dispatch-message:${chatId}:${messageId}`;
}
