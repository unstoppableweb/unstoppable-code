import 'server-only';
import type { SlackEventKey } from './event-store';

export type SlackDispatchSource =
  | 'mention'
  | 'follow_up'
  | 'ambient'
  | 'direct_message';

export function slackDispatchSourceOf(value: string): SlackDispatchSource {
  if (
    value === 'follow_up' ||
    value === 'ambient' ||
    value === 'direct_message'
  )
    return value;
  return 'mention';
}

export interface SlackMentionDispatchInsert {
  readonly userId: number;
  readonly slackAccountLinkId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly worktreeId: string | null;
  readonly delivery: 'accepted' | 'queued' | null;
  readonly sentAt: Date;
  readonly source: SlackDispatchSource;
}

export interface SlackMentionDispatchRecord
  extends SlackEventKey, SlackMentionDispatchInsert {
  readonly channelId: string;
  readonly threadTs: string;
  readonly messageTs: string;
  readonly senderUserId: string;
}

export type SlackMappingInsertResult =
  | 'inserted'
  | 'recorded'
  | 'duplicate_message'
  | 'claim_lost';

export interface SlackDispatchStore {
  findByEvent(key: SlackEventKey): Promise<SlackMentionDispatchRecord | null>;
  insertMapping(
    key: SlackEventKey,
    claimToken: string,
    insert: SlackMentionDispatchInsert,
  ): Promise<SlackMappingInsertResult>;
}

export interface SlackSetupNoticeKey {
  readonly teamId: string;
  readonly appId: string;
  readonly slackUserId: string;
}

export interface SlackSetupNoticePrevious {
  readonly sentAt: Date;
  readonly reason: string;
}

export type SlackSetupNoticeReservation =
  | {
      readonly reserved: true;
      readonly previous: SlackSetupNoticePrevious | null;
    }
  | { readonly reserved: false };

export const SLACK_SETUP_NOTICE_WINDOW_MS = 24 * 60 * 60_000;

export interface SlackSetupNoticeStore {
  reserve(
    key: SlackSetupNoticeKey,
    reason: string,
    now: Date,
  ): Promise<SlackSetupNoticeReservation>;
  revert(
    key: SlackSetupNoticeKey,
    sentAt: Date,
    previous: SlackSetupNoticePrevious | null,
  ): Promise<void>;
  prune(before: Date, limit: number): Promise<number>;
}

export function deliveryOf(value: string | null): 'accepted' | 'queued' | null {
  return value === 'accepted' || value === 'queued' ? value : null;
}
