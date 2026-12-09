/**
 * Shared Bot API contracts (CAN-9524): the request and response shapes of
 * the web routes that store, list and publish shared Bots. They mirror the
 * shared Agent API; the document itself is {@link SharedBotDocument}.
 *
 * Pure: no Node, Electron, React, Prisma or app imports.
 */
import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { PublicShareVersion } from '../sharing';
import type { SharedBotDocument } from './share';

/** Canonical public web path for shared Bot snapshots. */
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
  /** Whether the public link serves the Bot's current content. */
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedBotSummary {
  /** Server-side shared resource UUID, not the creator's Bot id. */
  id: string;
  name: string;
  description: string | null;
  /** sha256 of `serializeSharedBotForHash(document)`. */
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

/** Body of `POST /api/v1/<ns>/bots`. */
export interface CreateSharedBotBody {
  bot: SharedBotDocument;
  shareScope?: BotShareScope;
  teamId?: string;
  organizationId?: string;
}

/** Body of `PUT /api/v1/<ns>/bots/<botId>`. */
export interface UpdateSharedBotBody {
  bot: SharedBotDocument;
  /** Refuse with 409 when the stored content changed since it was read. */
  expectedContentHash?: string;
  shareScope?: BotShareScope;
  teamId?: string;
  organizationId?: string;
  /** Remove this public link in the same write as an audience change. */
  revokePublicShare?: PublicShareVersion;
}

export interface PublishSharedBotPublicShareResponse {
  publicShare: SharedBotPublicShareInfo;
}
