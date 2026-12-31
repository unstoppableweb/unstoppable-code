import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { PublicShareVersion } from '../sharing';
import type { SharedBotDocument } from './share';

export const BOT_SHARE_PATH_PREFIX = MARKETPLACE_PUBLIC_SHARE_PREFIXES.bot;

export function botSharePath(externalId: string): string {
  return `${BOT_SHARE_PATH_PREFIX}/${externalId}`;
}

export const BOT_SHARE_SCOPES = ['private', 'team', 'organization'] as const;
export type BotShareScope = (typeof BOT_SHARE_SCOPES)[number];

export type BotShareOwner = ResourceOwner;

export interface BotShareActor {
  id: string;
  name: string | null;
  email: string | null;
}

export interface SharedBotPublicShareInfo {
  externalId: string;
  pinnedContentHash: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedBotSummary {
  id: string;
  name: string;
  description: string | null;
  contentHash: string;
  shareScope: BotShareScope;
  owner: BotShareOwner;
  createdAt: string;
  updatedAt: string;
  createdBy: BotShareActor;
  canUpdate: boolean;
  canDelete: boolean;
  publicShare: SharedBotPublicShareInfo | null;
}

export interface SharedBotDetail extends SharedBotSummary {
  bot: SharedBotDocument;
}

export interface ListSharedBotsResponse {
  bots: SharedBotSummary[];
  nextCursor?: string;
}

export interface CreateSharedBotBody {
  bot: SharedBotDocument;
  shareScope?: BotShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface KeyedCreateSharedBotBody extends CreateSharedBotBody {
  createKey: string;
}

export const SHARED_BOT_CREATE_STOPPED_CODE = 'share_stopped';

export const SHARED_BOT_CREATE_KEY_NAMESPACE =
  '6f1d0c4e-3b7a-4e52-9a61-2f0c8d5b7e93';

export function sharedBotIdForCreateKey(
  accountId: string,
  createKey: string,
  sha1: (data: Uint8Array) => Uint8Array,
): string {
  const namespace = SHARED_BOT_CREATE_KEY_NAMESPACE.replace(/-/g, '');
  const name = new TextEncoder().encode(
    `${accountId}\n${createKey.toLowerCase()}`,
  );
  const data = new Uint8Array(16 + name.length);
  for (let index = 0; index < 16; index += 1)
    data[index] = Number.parseInt(
      namespace.slice(index * 2, index * 2 + 2),
      16,
    );
  data.set(name, 16);
  const digest = sha1(data);
  const bytes = Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface UpdateSharedBotBody {
  bot: SharedBotDocument;
  expectedContentHash?: string;
  expectedUpdatedAt?: string;
  expectedPublicShareId?: string | null;
  shareScope?: BotShareScope;
  teamId?: string;
  organizationId?: string;
  revokePublicShare?: PublicShareVersion;
}

export interface ReviewedSharedBotVersion {
  expectedContentHash: string;
  expectedUpdatedAt: string;
  expectedPublicShareId: string | null;
}

export type ReviewedUpdateSharedBotBody = UpdateSharedBotBody &
  ReviewedSharedBotVersion;

export interface PublishSharedBotPublicShareBody {
  expectedContentHash?: string;
  expectedUpdatedAt?: string;
  expectedPublicShareId?: string | null;
}

export interface PublishSharedBotPublicShareResponse {
  publicShare: SharedBotPublicShareInfo;
  botUpdatedAt?: string;
}
