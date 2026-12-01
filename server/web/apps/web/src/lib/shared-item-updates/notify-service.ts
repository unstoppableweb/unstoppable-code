import { after } from 'next/server';
import type { SharedItemKind } from '@canopy/protocol/shared-item-subscriptions';
import { publicAppBaseUrl } from '@/lib/billing/billing-page-path';
import {
  canReadPipeline,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { hashRawCollection } from '@/lib/collections/collection-parser';
import {
  sharedAgentDetailPath,
  sharedAutomationDetailPath,
  sharedBlueprintDetailPath,
  sharedCollectionDetailPath,
  sharedPipelineDetailPath,
  sharedSkillDetailPath,
} from '@/components/remote-control/plugins/plugin-browse-paths';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import { canReadSharedResource } from '@/lib/shared-resources/shared-resource-auth';
import type * as WorkspaceTemplateService from '@/lib/workspace-templates/workspace-template-service';
import type { Prisma } from '../../../generated/client';
import {
  sendSharedItemUpdateEmail,
  sharedItemUnsubscribeUrl,
  sharedItemUpdateBusinessKey,
  type SharedItemUpdateEmailData,
} from './email';
import {
  livePipelineContentHash,
  subscriptionsForItemWhere,
} from './subscription-service';
import { createSharedItemUnsubscribeToken } from './unsubscribe-token';

/**
 * Emails the people who installed a shared item when its owner ships a new
 * version.
 *
 * Delivery is at most once per (user, item, hash) in a row: each recipient is
 * claimed with a compare-and-set on `lastNotifiedContentHash` before the send,
 * and a send that fails after the claim is logged and not retried. Only the
 * last notified hash is kept, so a hash that returns after a different one
 * (A to B to C to B) emails again. A revert to a hash the recipient already
 * has is suppressed. Every update emails, with no throttling.
 */

export type SharedItemUpdateTrigger =
  | 'revision'
  | 'public-pin'
  | 'template-republish';

export interface SharedItemUpdatedInput {
  kind: SharedItemKind;
  /** Internal id of the item (the WorkspaceTemplateShare id for templates). */
  itemId: number;
  /** The hash the update produced. */
  contentHash: string;
  /** Who saved the update. Never emailed about their own change. */
  actorUserId: number;
  trigger: SharedItemUpdateTrigger;
}

/** Recipients are read in pages so a popular public item never loads at once. */
export const RECIPIENT_PAGE_SIZE = 200;

/** Matches the worker schema's name limits. */
const MAX_DISPLAY_LENGTH = 256;
/** A public owner without an enabled public profile is never named. */
const PUBLIC_OWNER_FALLBACK = 'The creator';
const TEAM_OWNER_FALLBACK = 'A teammate';
const ITEM_NAME_FALLBACK = 'Untitled';

const log = loggerFor('shared-item-updates/notify');

type SharedItemUpdateScheduler = (task: () => Promise<void>) => void;

/**
 * Runs the work after the response, like `lib/portal/event-service.ts`. Outside
 * a request (a script or background job) Next's `after()` throws, so the work
 * runs detached instead. The task never rejects.
 */
const defaultScheduler: SharedItemUpdateScheduler = (task) => {
  try {
    after(task);
  } catch {
    void task();
  }
};
const scheduler = defaultScheduler;

function warn(event: string, meta: Record<string, unknown>): void {
  try {
    log.warn(event, meta);
  } catch {
    // Observability must never reach the owner's save.
  }
}

/**
 * Schedule update emails for an item after the caller's transaction commits.
 * Never throws, synchronously or asynchronously, into the caller.
 */
export function notifySharedItemUpdated(input: SharedItemUpdatedInput): void {
  const meta = { kind: input.kind, trigger: input.trigger };
  try {
    scheduler(async () => {
      try {
        await deliverSharedItemUpdate(input);
      } catch {
        warn('shared_item_update.delivery_failed', meta);
      }
    });
  } catch {
    warn('shared_item_update.schedule_failed', meta);
  }
}

type OwnerLabel =
  | { source: 'actor' }
  | {
      source: 'public-profile';
      profile: { username: string; enabled: boolean } | null;
    };

interface NotifiableItem {
  /** The item's own external id, for the delivery business key. */
  readonly externalId: string;
  readonly name: string;
  /** The hash recipients would move to now. */
  readonly contentHash: string;
  readonly path: string;
  readonly owner: OwnerLabel;
  readonly canRead: (user: CurrentCanopyApiUser) => boolean;
}

const OWNER_SELECT = {
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  createdByUserId: true,
} as const;

const PROFILE_SELECT = {
  select: { publicProfile: { select: { username: true, enabled: true } } },
} as const;

const PUBLIC_SHARE_SELECT = {
  select: {
    externalId: true,
    pinnedName: true,
    pinnedContentHash: true,
    publishedByUser: PROFILE_SELECT,
  },
} as const;

interface PublicShareRow {
  externalId: string;
  pinnedName: string;
  pinnedContentHash: string;
  publishedByUser: {
    publicProfile: { username: string; enabled: boolean } | null;
  } | null;
}

function anyoneCanRead(): boolean {
  return true;
}

function publicPinItem(
  row: { externalId: string; publicShare: PublicShareRow | null } | null,
  path: (row: { externalId: string; share: PublicShareRow }) => string,
): NotifiableItem | null {
  const share = row?.publicShare;
  if (!row || !share) return null;
  return {
    externalId: row.externalId,
    name: share.pinnedName,
    contentHash: share.pinnedContentHash,
    path: path({ externalId: row.externalId, share }),
    owner: {
      source: 'public-profile',
      profile: share.publishedByUser?.publicProfile ?? null,
    },
    canRead: anyoneCanRead,
  };
}

/**
 * Revisions notify only for TEAM and ORGANIZATION owners. A USER-owned item's
 * installers came through its public share, which notifies on re-pin instead.
 */
function isSharedOwner(row: { ownerType: string }): boolean {
  return row.ownerType !== 'USER';
}

async function loadRevisionItem(
  kind: SharedItemKind,
  itemId: number,
): Promise<NotifiableItem | null> {
  const where = { id: itemId, ...LIVE_OWNER_ORGANIZATION_FILTER };
  switch (kind) {
    case 'skill': {
      const row = await prisma.customSkill.findFirst({
        where,
        select: {
          externalId: true,
          name: true,
          contentHash: true,
          ...OWNER_SELECT,
        },
      });
      if (!row || !isSharedOwner(row)) return null;
      return {
        externalId: row.externalId,
        name: row.name,
        contentHash: row.contentHash,
        path: sharedSkillDetailPath(row.externalId),
        owner: { source: 'actor' },
        canRead: (user) => canReadSharedResource(user, row),
      };
    }
    case 'pipeline': {
      const row = await prisma.pipeline.findFirst({
        where,
        select: {
          id: true,
          externalId: true,
          name: true,
          contentHash: true,
          ...OWNER_SELECT,
        },
      });
      if (!row || !isSharedOwner(row)) return null;
      const contentHash = await livePipelineContentHash(row);
      if (contentHash === null) return null;
      return {
        externalId: row.externalId,
        name: row.name,
        contentHash,
        path: sharedPipelineDetailPath(row.externalId),
        owner: { source: 'actor' },
        canRead: (user) => canReadPipeline(user, row),
      };
    }
    case 'automation': {
      const row = await prisma.automation.findFirst({
        where,
        select: {
          externalId: true,
          name: true,
          contentHash: true,
          ...OWNER_SELECT,
        },
      });
      if (!row || !isSharedOwner(row)) return null;
      return {
        externalId: row.externalId,
        name: row.name,
        contentHash: row.contentHash,
        path: sharedAutomationDetailPath(row.externalId),
        owner: { source: 'actor' },
        canRead: (user) => canReadSharedResource(user, row),
      };
    }
    case 'collection': {
      const row = await prisma.skillCollection.findFirst({
        where,
        select: {
          externalId: true,
          name: true,
          rawCollection: true,
          ...OWNER_SELECT,
        },
      });
      if (!row || !isSharedOwner(row)) return null;
      return {
        externalId: row.externalId,
        name: row.name,
        contentHash: hashRawCollection(row.rawCollection),
        path: sharedCollectionDetailPath(row.externalId),
        owner: { source: 'actor' },
        canRead: (user) => canReadSharedResource(user, row),
      };
    }
    case 'agent': {
      const row = await prisma.customAgent.findFirst({
        where,
        select: {
          externalId: true,
          name: true,
          contentHash: true,
          ...OWNER_SELECT,
        },
      });
      if (!row || !isSharedOwner(row)) return null;
      return {
        externalId: row.externalId,
        name: row.name,
        contentHash: row.contentHash,
        path: sharedAgentDetailPath(row.externalId),
        owner: { source: 'actor' },
        canRead: (user) => canReadSharedResource(user, row),
      };
    }
    case 'workspace-template':
      return null;
  }
}

/**
 * The public share's current pin. Paths use the id the public page and the
 * desktop hold: the share id for automations and agents, the item id
 * otherwise.
 */
async function loadPublicPinItem(
  kind: SharedItemKind,
  itemId: number,
): Promise<NotifiableItem | null> {
  const query = {
    where: { id: itemId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { externalId: true, publicShare: PUBLIC_SHARE_SELECT },
  };
  switch (kind) {
    case 'skill':
      return publicPinItem(await prisma.customSkill.findFirst(query), (row) =>
        sharedSkillDetailPath(row.externalId),
      );
    case 'pipeline':
      return publicPinItem(await prisma.pipeline.findFirst(query), (row) =>
        sharedPipelineDetailPath(row.externalId),
      );
    case 'automation':
      return publicPinItem(await prisma.automation.findFirst(query), (row) =>
        sharedAutomationDetailPath(row.share.externalId),
      );
    case 'collection':
      return publicPinItem(
        await prisma.skillCollection.findFirst(query),
        (row) => sharedCollectionDetailPath(row.externalId),
      );
    case 'agent':
      return publicPinItem(await prisma.customAgent.findFirst(query), (row) =>
        sharedAgentDetailPath(row.share.externalId),
      );
    case 'workspace-template':
      return null;
  }
}

/**
 * The template read check, loaded lazily. The template service imports this
 * module, so a static import would be a cycle, and it would pull the cloud
 * service into every item service that imports this one.
 */
async function loadTemplateReadCheck(): Promise<
  typeof WorkspaceTemplateService.canReadWorkspaceTemplateShare
> {
  const { canReadWorkspaceTemplateShare } =
    await import('@/lib/workspace-templates/workspace-template-service');
  return canReadWorkspaceTemplateShare;
}

async function loadTemplateItem(
  itemId: number,
): Promise<NotifiableItem | null> {
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: { id: itemId, revokedAt: null, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      externalId: true,
      pinnedName: true,
      pinnedContentHash: true,
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      createdByUser: PROFILE_SELECT,
    },
  });
  if (!share) return null;
  const canReadWorkspaceTemplateShare = await loadTemplateReadCheck();
  return {
    externalId: share.externalId,
    name: share.pinnedName,
    contentHash: share.pinnedContentHash,
    path: sharedBlueprintDetailPath(share.externalId),
    owner:
      share.audience === 'PUBLIC'
        ? {
            source: 'public-profile',
            profile: share.createdByUser.publicProfile,
          }
        : { source: 'actor' },
    canRead: (user) => canReadWorkspaceTemplateShare(user, share),
  };
}

function loadNotifiableItem(
  input: SharedItemUpdatedInput,
): Promise<NotifiableItem | null> {
  const isTemplate = input.kind === 'workspace-template';
  switch (input.trigger) {
    case 'revision':
      return loadRevisionItem(input.kind, input.itemId);
    case 'public-pin':
      return loadPublicPinItem(input.kind, input.itemId);
    case 'template-republish':
      return isTemplate
        ? loadTemplateItem(input.itemId)
        : Promise.resolve(null);
  }
}

/** Trimmed, single-line and within the worker's length limit, or `null`. */
function displayText(value: string | null | undefined): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text.slice(0, MAX_DISPLAY_LENGTH).trim();
}

async function resolveOwnerName(
  owner: OwnerLabel,
  actorUserId: number,
): Promise<string> {
  if (owner.source === 'public-profile') {
    const profile = owner.profile;
    return (
      (profile?.enabled ? displayText(profile.username) : null) ??
      PUBLIC_OWNER_FALLBACK
    );
  }
  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: { name: true },
  });
  return displayText(actor?.name) ?? TEAM_OWNER_FALLBACK;
}

/**
 * Not yet notified about `hash` and not already on it. The NULL case is
 * written out because Prisma's `not` would drop never-notified rows.
 */
function pendingForHash(
  hash: string,
): Prisma.SharedItemUpdateSubscriptionWhereInput {
  return {
    mutedAt: null,
    installedContentHash: { not: hash },
    OR: [
      { lastNotifiedContentHash: null },
      { lastNotifiedContentHash: { not: hash } },
    ],
  };
}

interface RecipientRow {
  id: number;
  externalId: string;
  userId: number;
  user: { externalId: string; email: string };
}

/**
 * Deliver one update. Exported for tests and for callers that already run in
 * the background; product code calls {@link notifySharedItemUpdated}.
 */
export async function deliverSharedItemUpdate(
  input: SharedItemUpdatedInput,
): Promise<void> {
  const meta = { kind: input.kind, trigger: input.trigger };
  const baseUrl = publicAppBaseUrl();
  if (baseUrl === null) {
    warn('shared_item_update.no_public_url', meta);
    return;
  }
  const item = await loadNotifiableItem(input);
  // Gone, or a newer update already replaced this hash. The newer trigger
  // handles its own hash.
  if (!item || item.contentHash !== input.contentHash) return;

  const hash = input.contentHash;
  const ownerName = await resolveOwnerName(item.owner, input.actorUserId);
  const itemName = displayText(item.name) ?? ITEM_NAME_FALLBACK;
  let cursor = 0;
  for (;;) {
    const page: RecipientRow[] =
      await prisma.sharedItemUpdateSubscription.findMany({
        where: {
          ...subscriptionsForItemWhere(input.kind, input.itemId),
          id: { gt: cursor },
          userId: { not: input.actorUserId },
          // Cloud workspaces are tombstoned, never deleted, so an archived,
          // trashed or purged workspace no longer counts as an install.
          installs: {
            some: {
              OR: [
                { cloudWorkspaceId: null },
                { cloudWorkspace: { archivedAt: null } },
              ],
            },
          },
          ...pendingForHash(hash),
          user: {
            status: 'ACTIVE',
            isAnonymous: false,
            installUpdateEmailsEnabled: true,
          },
        },
        orderBy: { id: 'asc' },
        take: RECIPIENT_PAGE_SIZE,
        select: {
          id: true,
          externalId: true,
          userId: true,
          user: { select: { externalId: true, email: true } },
        },
      });
    for (const recipient of page) {
      try {
        await notifyRecipient(recipient, {
          input,
          item,
          itemName,
          ownerName,
          baseUrl,
        });
      } catch {
        // One recipient's failed check or claim must not cost the rest
        // their email. An unclaimed row stays eligible for the next update.
        warn('shared_item_update.recipient_failed', {
          kind: input.kind,
          trigger: input.trigger,
        });
      }
    }
    const last = page.at(-1);
    if (page.length < RECIPIENT_PAGE_SIZE || last === undefined) return;
    cursor = last.id;
  }
}

/**
 * The recipient as an API principal, or `null` unless ACTIVE. Loaded lazily:
 * the item services import this module, and the session bridge pulls in the
 * auth stack, which those services must not load at import time.
 */
async function loadRecipientPrincipal(
  userId: number,
): Promise<CurrentCanopyApiUser | null> {
  const { getCanopyApiUserById } = await import('@/lib/plans/plan-web-session');
  return getCanopyApiUserById(userId);
}

async function notifyRecipient(
  recipient: RecipientRow,
  context: {
    input: SharedItemUpdatedInput;
    item: NotifiableItem;
    itemName: string;
    ownerName: string;
    baseUrl: string;
  },
): Promise<void> {
  const { input, item } = context;
  const email = recipient.user.email.trim();
  if (email === '') return;

  // Access at send time, not install time. A lost membership skips silently
  // and leaves the row unclaimed.
  const user = await loadRecipientPrincipal(recipient.userId);
  if (!user || isGuestPrincipal(user) || !item.canRead(user)) return;

  // Built before the claim, so a configuration error never consumes it.
  const data: SharedItemUpdateEmailData = {
    itemName: context.itemName,
    itemKind: input.kind,
    ownerName: context.ownerName,
    itemPath: item.path,
    unsubscribeItemUrl: sharedItemUnsubscribeUrl(
      context.baseUrl,
      createSharedItemUnsubscribeToken({
        userExternalId: recipient.user.externalId,
        scope: 'item',
        subscriptionExternalId: recipient.externalId,
      }),
    ),
    unsubscribeAllUrl: sharedItemUnsubscribeUrl(
      context.baseUrl,
      // Names the subscription too, so this link's page can still mute
      // just this item when the recipient chooses that button.
      createSharedItemUnsubscribeToken({
        userExternalId: recipient.user.externalId,
        scope: 'all',
        subscriptionExternalId: recipient.externalId,
      }),
    ),
  };

  const claimed = await prisma.sharedItemUpdateSubscription.updateMany({
    where: { id: recipient.id, ...pendingForHash(input.contentHash) },
    data: { lastNotifiedContentHash: input.contentHash },
  });
  if (claimed.count !== 1) return;

  // Claimed and not retried, so this hash is not sent again in a row. The
  // sender logs and swallows publish failures itself.
  await sendSharedItemUpdateEmail({
    email,
    businessKey: sharedItemUpdateBusinessKey({
      kind: input.kind,
      itemExternalId: item.externalId,
      contentHash: input.contentHash,
      userExternalId: recipient.user.externalId,
    }),
    data,
  });
}
