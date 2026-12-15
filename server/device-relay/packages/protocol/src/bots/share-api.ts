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

/**
 * Body of `POST /api/v1/bots/keyed` (CAN-9525 rule Q): a create that is
 * idempotent on the creating account and `createKey`. The new shared Bot's
 * id is {@link sharedBotIdForCreateKey}; a repeat with the same key returns
 * that Bot (when the caller can still read it) and creates nothing. A
 * server before this route answers 405 and writes nothing.
 */
export interface KeyedCreateSharedBotBody extends CreateSharedBotBody {
  /** A UUID the client picks once per create and resends on a repeat. */
  createKey: string;
}

/**
 * CAN-9525 rule Q′: the error `code` of a keyed create (409) whose key was
 * already claimed and has no shared Bot anymore: it was stopped (or fenced
 * by `DELETE /api/v1/bots/keyed/<createKey>`), so nothing is created. A
 * create key is claimed once, forever.
 */
export const SHARED_BOT_CREATE_STOPPED_CODE = 'share_stopped';

/** RFC 9562 name-space UUID of keyed shared Bot creates (rule Q). */
export const SHARED_BOT_CREATE_KEY_NAMESPACE =
  '6f1d0c4e-3b7a-4e52-9a61-2f0c8d5b7e93';

/**
 * CAN-9525 rule Q: the id a keyed create gives its shared Bot, a
 * name-based (version 5) UUID of the creating account's id (the web user's
 * `externalId`, the desktop's `account.id`) and the create key. The client
 * knows it before the create is sent, so a create whose reply is lost still
 * has an id that Stop sharing can reach; another account's same key names
 * another Bot. `sha1` is the platform's SHA-1 (RFC 9562 §5.5); the server
 * also checks the creator, so it is a name, not a secret.
 */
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

/**
 * Body of `PUT /api/v1/<ns>/bots/<botId>`.
 *
 * Repeating a saved update that carries only `bot` and the expected fields
 * is not a 409 (CAN-9583): it writes nothing and returns the stored Bot. The
 * audience, link and revision in that reply may be newer than the reviewed
 * ones, so don't publish a link from it without another review. A repeat
 * whose reviewed hash is also a hash of the stored content is still a 409.
 */
export interface UpdateSharedBotBody {
  bot: SharedBotDocument;
  /** Refuse with 409 when the stored content changed since it was read. */
  expectedContentHash?: string;
  /**
   * Refuse with 409 when the stored revision (`updatedAt`, which an
   * audience change also moves) differs from the one read (CAN-9525).
   */
  expectedUpdatedAt?: string;
  /**
   * Refuse with 409 when the stored public link (its id, or null for none)
   * differs from the one read (CAN-9525).
   */
  expectedPublicShareId?: string | null;
  shareScope?: BotShareScope;
  teamId?: string;
  organizationId?: string;
  /** Remove this public link in the same write as an audience change. */
  revokePublicShare?: PublicShareVersion;
}

/**
 * The version a reviewed write is tied to (CAN-9525 rule R4). The reviewed
 * routes, `PUT /api/v1/bots/<botId>/reviewed` and `POST
 * /api/v1/bots/<botId>/public-share/reviewed`, require all three fields and
 * refuse with 409 under the row lock when the stored row moved or its
 * public link isn't the reviewed one (except a repeated content update, see
 * {@link UpdateSharedBotBody}). A server before them has no such
 * route, so it answers 404 and writes nothing.
 */
export interface ReviewedSharedBotVersion {
  expectedContentHash: string;
  expectedUpdatedAt: string;
  /**
   * The reviewed public link: its id (`publicShare.externalId`), or null
   * when the reviewed copy had none. A revoke by a server before rule R1
   * leaves the revision as it was, so the link is compared on its own.
   */
  expectedPublicShareId: string | null;
}

/** Body of `PUT /api/v1/bots/<botId>/reviewed`. */
export type ReviewedUpdateSharedBotBody = UpdateSharedBotBody &
  ReviewedSharedBotVersion;

/** Body of `POST /api/v1/bots/<botId>/public-share`; it may be empty. */
export interface PublishSharedBotPublicShareBody {
  /**
   * Publish only this version: refuse with 409 when the stored content
   * changed since it was reviewed (CAN-9525).
   */
  expectedContentHash?: string;
  /** And only at this revision (`updatedAt`); 409 otherwise. */
  expectedUpdatedAt?: string;
  /** And only with this public link (its id, or null for none); 409 otherwise. */
  expectedPublicShareId?: string | null;
}

export interface PublishSharedBotPublicShareResponse {
  publicShare: SharedBotPublicShareInfo;
  /**
   * The Bot's revision (`updatedAt`) after the publish: a public link is a
   * new revision (CAN-9525). Absent from servers before it, where a publish
   * left the revision as it was.
   */
  botUpdatedAt?: string;
}
