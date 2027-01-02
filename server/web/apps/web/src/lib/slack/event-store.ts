import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';

export interface SlackEventKey {
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
}

export interface SlackEventRecord extends SlackEventKey {
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  readonly senderTeamId: string | null;
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  readonly fileCount: number;
  readonly createdAt: Date;
  readonly owner?: SlackMessageOwner;
  readonly ownerCandidates?: readonly string[];
  readonly ownerCandidateWeights?: readonly number[];
  readonly claim?: SlackMessageClaimKind;
}

export interface SlackMessageOwner {
  readonly userId: string;
  readonly teamId: string | null;
}

export type SlackMessageClaimKind = 'mention' | 'follow_up' | 'ambient';

export interface SlackDispatchEventRow extends SlackEventKey {
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  readonly senderTeamId: string | null;
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  readonly owner: SlackMessageOwner | null;
  readonly ownerCandidates: readonly string[];
  readonly ownerCandidateWeights: readonly number[];
  readonly ownerSettledAt: Date | null;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  readonly fileCount: number;
  readonly abandonedAt: Date | null;
  readonly dispatchAttempts: number;
  readonly dispatchSendStartedAt: Date | null;
  readonly statusPostedAt: Date | null;
  readonly dispatchCompletedAt: Date | null;
}

export type SlackDispatchClaimResult =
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

export type SlackClaimedWrite = 'ok' | 'claim_lost';

export interface ClaimedSlackEvent extends SlackEventKey {
  readonly eventType: string;
}

export interface SlackEventClaimOptions {
  readonly now: Date;
  readonly createdAtOrBefore: Date;
  readonly createdAfter: Date;
  readonly leaseExpiredAtOrBefore: Date;
  readonly limit: number;
}

export interface SlackEventStore {
  insert(record: SlackEventRecord): Promise<'inserted' | 'duplicate'>;
  markPublished(key: SlackEventKey, publishedAt: Date): Promise<void>;
  claimPending(
    options: SlackEventClaimOptions,
  ): Promise<readonly ClaimedSlackEvent[]>;
  abandonStale(createdBefore: Date, now: Date, limit: number): Promise<number>;
  clearText(createdBefore: Date, limit: number): Promise<number>;
  deleteExpired(createdBefore: Date, limit: number): Promise<number>;
}

export interface SlackDispatchEventStore {
  load(key: SlackEventKey): Promise<SlackDispatchEventRow | null>;
  claim(
    key: SlackEventKey,
    token: string,
    leaseMs: number,
  ): Promise<SlackDispatchClaimResult>;
  release(key: SlackEventKey, token: string): Promise<void>;
  markSendStarted(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackClaimedWrite>;
  reserveStatusPost(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<'reserved' | 'already_posted' | 'claim_lost'>;
  reserveBusyStatusPost(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<'reserved' | 'already_posted' | 'claim_lost' | 'suppressed'>;
  clearStatusPost(
    key: SlackEventKey,
    token: string,
    stampedAt: Date,
  ): Promise<void>;
  setOwner(
    key: SlackEventKey,
    token: string,
    owner: SlackMessageOwner,
  ): Promise<SlackClaimedWrite>;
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

export function decryptSlackEventText(
  key: SlackEventKey,
  textEnc: string,
  keyVersion: string,
): string {
  return decryptSecret(textEnc, keyVersion, textAadOf(key));
}
