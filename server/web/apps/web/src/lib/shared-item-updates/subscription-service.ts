import {
  isSharedItemSubscriptionBatchOversize,
  MAX_SHARED_ITEM_BATCH_SIZE,
  type SharedItemInstallRemoval,
  type SharedItemInstallUpsert,
  type SharedItemKind,
  type SharedItemSourceKind,
  type SharedItemSubscriptionBatch,
  type SharedItemSubscriptionBatchResult,
  type SharedItemSubscriptionItemResult,
} from '@canopy/protocol/shared-item-subscriptions';
import { updateNotificationPreferences } from '@/lib/account/notification-preferences-service';
import {
  canReadPipeline,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { hashRawCollection } from '@/lib/collections/collection-parser';
import { loggerFor } from '@/lib/logger';
import { hashRawPipeline } from '@/lib/pipelines/pipeline-revisions';
import { prisma } from '@/lib/prisma';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import { canReadSharedResource } from '@/lib/shared-resources/shared-resource-auth';
import { isUuid } from '@/lib/uuid';
import type * as WorkspaceTemplateService from '@/lib/workspace-templates/workspace-template-service';
import type {
  Prisma,
  SharedItemKind as PrismaSharedItemKind,
} from '../../../generated/client';
import type {
  SharedItemUnsubscribePayload,
  SharedItemUnsubscribeScope,
} from './unsubscribe-token';

/*
 * Which id `remoteId` carries, per kind and source. It is the id the desktop
 * stores for the install, which is also the id the item's web detail page and
 * public snapshot route take.
 *
 * | Kind               | `shared`                          | `public`                                 |
 * | ------------------ | --------------------------------- | ---------------------------------------- |
 * | skill              | CustomSkill.externalId            | CustomSkill.externalId (live public share)|
 * | pipeline           | Pipeline.externalId               | Pipeline.externalId (live public share)  |
 * | automation         | Automation.externalId             | AutomationPublicShare.externalId         |
 * | collection         | SkillCollection.externalId        | SkillCollection.externalId (live share)  |
 * | agent              | CustomAgent.externalId            | CustomAgentPublicShare.externalId        |
 * | workspace-template | WorkspaceTemplateShare.externalId | WorkspaceTemplateShare.externalId        |
 *
 * Desktop sources: automations `installedFrom.remoteId` (the public snapshot's
 * share `externalId`), agents `publicShareExternalId`, pipelines
 * `originExternalId`, skills `writePublicShareSkillForContext`, collections
 * `sharedSource`, all fetched from `getPublic*Share` in the item services.
 *
 * The hash recorded for `shared` is the live item hash, and for `public` the
 * public share's pinned hash, because that is what each installer received.
 */

const log = loggerFor('shared-item-updates/subscriptions');

export const PRISMA_SHARED_ITEM_KIND = {
  skill: 'SKILL',
  pipeline: 'PIPELINE',
  automation: 'AUTOMATION',
  collection: 'COLLECTION',
  agent: 'AGENT',
  'workspace-template': 'WORKSPACE_TEMPLATE',
} as const satisfies Record<SharedItemKind, PrismaSharedItemKind>;

/** A live item an install can subscribe to. */
export interface ResolvedSharedItem {
  readonly kind: SharedItemKind;
  /** The row the subscription FK points at (the template share for templates). */
  readonly itemId: number;
  /** The hash an installer from this source currently receives. */
  readonly contentHash: string;
  /** Read access for this source, fail closed. */
  readonly canRead: (user: CurrentCanopyApiUser) => boolean;
}

export interface SharedItemReference {
  readonly kind: SharedItemKind;
  readonly remoteId: string;
  readonly sourceKind: SharedItemSourceKind;
}

const OWNER_SELECT = {
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  createdByUserId: true,
} as const;

const PUBLIC_PIN_SELECT = {
  id: true,
  publicShare: { select: { pinnedContentHash: true } },
} as const;

const PUBLIC_SHARE_REQUIRED = { publicShare: { isNot: null } } as const;

function anyoneCanRead(): boolean {
  return true;
}

function publicItem(
  kind: SharedItemKind,
  row: { id: number; publicShare: { pinnedContentHash: string } | null } | null,
): ResolvedSharedItem | null {
  if (!row?.publicShare) return null;
  return {
    kind,
    itemId: row.id,
    contentHash: row.publicShare.pinnedContentHash,
    canRead: anyoneCanRead,
  };
}

/** The live pipeline hash, hashing the YAML for rows saved before it was stored. */
export async function livePipelineContentHash(row: {
  id: number;
  contentHash: string | null;
}): Promise<string | null> {
  if (row.contentHash !== null) return row.contentHash;
  const raw = await prisma.pipeline.findFirst({
    where: { id: row.id },
    select: { rawPipeline: true },
  });
  return raw === null ? null : hashRawPipeline(raw.rawPipeline);
}

async function resolveSkill(
  remoteId: string,
  sourceKind: SharedItemSourceKind,
): Promise<ResolvedSharedItem | null> {
  if (sourceKind === 'public') {
    return publicItem(
      'skill',
      await prisma.customSkill.findFirst({
        where: {
          externalId: remoteId,
          ...LIVE_OWNER_ORGANIZATION_FILTER,
          ...PUBLIC_SHARE_REQUIRED,
        },
        select: PUBLIC_PIN_SELECT,
      }),
    );
  }
  const row = await prisma.customSkill.findFirst({
    where: { externalId: remoteId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { id: true, contentHash: true, ...OWNER_SELECT },
  });
  if (!row) return null;
  return {
    kind: 'skill',
    itemId: row.id,
    contentHash: row.contentHash,
    canRead: (user) => canReadSharedResource(user, row),
  };
}

async function resolvePipeline(
  remoteId: string,
  sourceKind: SharedItemSourceKind,
): Promise<ResolvedSharedItem | null> {
  if (sourceKind === 'public') {
    return publicItem(
      'pipeline',
      await prisma.pipeline.findFirst({
        where: {
          externalId: remoteId,
          ...LIVE_OWNER_ORGANIZATION_FILTER,
          ...PUBLIC_SHARE_REQUIRED,
        },
        select: PUBLIC_PIN_SELECT,
      }),
    );
  }
  const row = await prisma.pipeline.findFirst({
    where: { externalId: remoteId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { id: true, contentHash: true, ...OWNER_SELECT },
  });
  if (!row) return null;
  const contentHash = await livePipelineContentHash(row);
  if (contentHash === null) return null;
  return {
    kind: 'pipeline',
    itemId: row.id,
    contentHash,
    canRead: (user) => canReadPipeline(user, row),
  };
}

async function resolveAutomation(
  remoteId: string,
  sourceKind: SharedItemSourceKind,
): Promise<ResolvedSharedItem | null> {
  if (sourceKind === 'public') {
    const share = await prisma.automationPublicShare.findFirst({
      where: {
        externalId: remoteId,
        automation: LIVE_OWNER_ORGANIZATION_FILTER,
      },
      select: { automationId: true, pinnedContentHash: true },
    });
    if (!share) return null;
    return {
      kind: 'automation',
      itemId: share.automationId,
      contentHash: share.pinnedContentHash,
      canRead: anyoneCanRead,
    };
  }
  const row = await prisma.automation.findFirst({
    where: { externalId: remoteId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { id: true, contentHash: true, ...OWNER_SELECT },
  });
  if (!row) return null;
  return {
    kind: 'automation',
    itemId: row.id,
    contentHash: row.contentHash,
    canRead: (user) => canReadSharedResource(user, row),
  };
}

async function resolveCollection(
  remoteId: string,
  sourceKind: SharedItemSourceKind,
): Promise<ResolvedSharedItem | null> {
  if (sourceKind === 'public') {
    return publicItem(
      'collection',
      await prisma.skillCollection.findFirst({
        where: {
          externalId: remoteId,
          ...LIVE_OWNER_ORGANIZATION_FILTER,
          ...PUBLIC_SHARE_REQUIRED,
        },
        select: PUBLIC_PIN_SELECT,
      }),
    );
  }
  const row = await prisma.skillCollection.findFirst({
    where: { externalId: remoteId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { id: true, rawCollection: true, ...OWNER_SELECT },
  });
  if (!row) return null;
  return {
    kind: 'collection',
    itemId: row.id,
    contentHash: hashRawCollection(row.rawCollection),
    canRead: (user) => canReadSharedResource(user, row),
  };
}

async function resolveAgent(
  remoteId: string,
  sourceKind: SharedItemSourceKind,
): Promise<ResolvedSharedItem | null> {
  if (sourceKind === 'public') {
    const share = await prisma.customAgentPublicShare.findFirst({
      where: { externalId: remoteId, agent: LIVE_OWNER_ORGANIZATION_FILTER },
      select: { agentId: true, pinnedContentHash: true },
    });
    if (!share) return null;
    return {
      kind: 'agent',
      itemId: share.agentId,
      contentHash: share.pinnedContentHash,
      canRead: anyoneCanRead,
    };
  }
  const row = await prisma.customAgent.findFirst({
    where: { externalId: remoteId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: { id: true, contentHash: true, ...OWNER_SELECT },
  });
  if (!row) return null;
  return {
    kind: 'agent',
    itemId: row.id,
    contentHash: row.contentHash,
    canRead: (user) => canReadSharedResource(user, row),
  };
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

/** Templates are addressed by their share for every source. */
async function resolveWorkspaceTemplate(
  remoteId: string,
): Promise<ResolvedSharedItem | null> {
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: {
      externalId: remoteId,
      revokedAt: null,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      id: true,
      pinnedContentHash: true,
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });
  if (!share) return null;
  const canReadWorkspaceTemplateShare = await loadTemplateReadCheck();
  return {
    kind: 'workspace-template',
    itemId: share.id,
    contentHash: share.pinnedContentHash,
    canRead: (user) => canReadWorkspaceTemplateShare(user, share),
  };
}

/**
 * The live row an install of `remoteId` subscribes to, with the hash an
 * installer from that source currently receives, or `null` when there is no
 * live item (or no live public share for a `public` source).
 */
export async function resolveSharedItem(
  reference: SharedItemReference,
): Promise<ResolvedSharedItem | null> {
  // Every remote id is a uuid column. Checked first so a malformed id is a
  // clean miss instead of a Postgres cast error.
  if (!isUuid(reference.remoteId)) return null;
  switch (reference.kind) {
    case 'skill':
      return resolveSkill(reference.remoteId, reference.sourceKind);
    case 'pipeline':
      return resolvePipeline(reference.remoteId, reference.sourceKind);
    case 'automation':
      return resolveAutomation(reference.remoteId, reference.sourceKind);
    case 'collection':
      return resolveCollection(reference.remoteId, reference.sourceKind);
    case 'agent':
      return resolveAgent(reference.remoteId, reference.sourceKind);
    case 'workspace-template':
      return resolveWorkspaceTemplate(reference.remoteId);
  }
}

type SubscriptionItemForeignKey =
  | { skillId: number }
  | { pipelineId: number }
  | { automationId: number }
  | { collectionId: number }
  | { agentId: number }
  | { workspaceTemplateShareId: number };

function subscriptionItemForeignKey(
  kind: SharedItemKind,
  itemId: number,
): SubscriptionItemForeignKey {
  switch (kind) {
    case 'skill':
      return { skillId: itemId };
    case 'pipeline':
      return { pipelineId: itemId };
    case 'automation':
      return { automationId: itemId };
    case 'collection':
      return { collectionId: itemId };
    case 'agent':
      return { agentId: itemId };
    case 'workspace-template':
      return { workspaceTemplateShareId: itemId };
  }
}

/** Every subscription to one item, for the notify service's recipient query. */
export function subscriptionsForItemWhere(
  kind: SharedItemKind,
  itemId: number,
): Prisma.SharedItemUpdateSubscriptionWhereInput {
  return {
    itemKind: PRISMA_SHARED_ITEM_KIND[kind],
    ...subscriptionItemForeignKey(kind, itemId),
  };
}

function subscriptionUniqueWhere(
  kind: SharedItemKind,
  userId: number,
  itemId: number,
): Prisma.SharedItemUpdateSubscriptionWhereUniqueInput {
  switch (kind) {
    case 'skill':
      return { userId_skillId: { userId, skillId: itemId } };
    case 'pipeline':
      return { userId_pipelineId: { userId, pipelineId: itemId } };
    case 'automation':
      return { userId_automationId: { userId, automationId: itemId } };
    case 'collection':
      return { userId_collectionId: { userId, collectionId: itemId } };
    case 'agent':
      return { userId_agentId: { userId, agentId: itemId } };
    case 'workspace-template':
      return {
        userId_workspaceTemplateShareId: {
          userId,
          workspaceTemplateShareId: itemId,
        },
      };
  }
}

/**
 * Upsert the user's subscription to the item's row in the transaction.
 * `installedContentHash` always takes the newest reported hash, so several
 * sources share one subscription. `mutedAt` and `lastNotifiedContentHash` are
 * never written here, so a mute survives a reinstall.
 */
async function upsertSubscription(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    kind: SharedItemKind;
    itemId: number;
    contentHash: string;
  },
): Promise<{ id: number }> {
  return tx.sharedItemUpdateSubscription.upsert({
    where: subscriptionUniqueWhere(input.kind, input.userId, input.itemId),
    create: {
      userId: input.userId,
      itemKind: PRISMA_SHARED_ITEM_KIND[input.kind],
      ...subscriptionItemForeignKey(input.kind, input.itemId),
      installedContentHash: input.contentHash,
    },
    update: { installedContentHash: input.contentHash },
    select: { id: true },
  });
}

/**
 * Record one install source of `item` for `userId`. A `null` hash (a backfill
 * with no stored hash) records the item's live hash. `remoteId` is the id the
 * source holds, kept so {@link removeInstall} can match it later.
 */
export async function upsertInstall(input: {
  userId: number;
  item: ResolvedSharedItem;
  sourceKey: string;
  remoteId: string;
  contentHash: string | null;
}): Promise<void> {
  const contentHash = input.contentHash ?? input.item.contentHash;
  await prisma.$transaction(async (tx) => {
    const subscription = await upsertSubscription(tx, {
      userId: input.userId,
      kind: input.item.kind,
      itemId: input.item.itemId,
      contentHash,
    });
    await tx.sharedItemInstall.upsert({
      where: {
        subscriptionId_sourceKey: {
          subscriptionId: subscription.id,
          sourceKey: input.sourceKey,
        },
      },
      create: {
        subscriptionId: subscription.id,
        sourceKey: input.sourceKey,
        remoteId: input.remoteId,
        contentHash,
      },
      update: { remoteId: input.remoteId, contentHash },
    });
  });
}

/**
 * Delete one install source. The subscription row (and any mute) stays.
 * Idempotent, and deliberately not gated on access or liveness: a user may
 * always stop being emailed about something they removed. It matches the id
 * stored on the install row, not the live item, because a revoked public
 * automation or agent share no longer resolves.
 */
export async function removeInstall(input: {
  userId: number;
  reference: SharedItemReference;
  sourceKey: string;
}): Promise<void> {
  await prisma.sharedItemInstall.deleteMany({
    where: {
      sourceKey: input.sourceKey,
      remoteId: input.reference.remoteId,
      subscription: {
        userId: input.userId,
        itemKind: PRISMA_SHARED_ITEM_KIND[input.reference.kind],
      },
    },
  });
}

export type SharedItemSubscriptionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 403; error: string };

const GUEST_REFUSAL = {
  ok: false,
  status: 403,
  error: 'Sign in to an account to track installed items.',
} as const;

/** Desktop owns `desktop:` sources. `cloud:` rows are written only by web. */
function isDesktopSourceKey(sourceKey: string): boolean {
  return sourceKey.startsWith('desktop:');
}

async function registerInstall(
  user: CurrentCanopyApiUser,
  upsert: SharedItemInstallUpsert,
): Promise<SharedItemSubscriptionItemResult> {
  if (!isDesktopSourceKey(upsert.sourceKey)) {
    return { ok: false, code: 'invalid' };
  }
  try {
    const item = await resolveSharedItem(upsert);
    if (!item) return { ok: false, code: 'not-found' };
    if (!item.canRead(user)) return { ok: false, code: 'forbidden' };
    await upsertInstall({
      userId: user.id,
      item,
      sourceKey: upsert.sourceKey,
      remoteId: upsert.remoteId,
      contentHash: upsert.contentHash,
    });
    return { ok: true };
  } catch {
    log.warn('shared_item_subscriptions.upsert_failed', {
      kind: upsert.kind,
      sourceKind: upsert.sourceKind,
    });
    return { ok: false, code: 'error' };
  }
}

async function unregisterInstall(
  user: CurrentCanopyApiUser,
  removal: SharedItemInstallRemoval,
): Promise<SharedItemSubscriptionItemResult> {
  if (!isDesktopSourceKey(removal.sourceKey)) {
    return { ok: false, code: 'invalid' };
  }
  if (!isUuid(removal.remoteId)) return { ok: false, code: 'not-found' };
  try {
    await removeInstall({
      userId: user.id,
      reference: removal,
      sourceKey: removal.sourceKey,
    });
    return { ok: true };
  } catch {
    log.warn('shared_item_subscriptions.remove_failed', {
      kind: removal.kind,
      sourceKind: removal.sourceKind,
    });
    return { ok: false, code: 'error' };
  }
}

export async function applyUpsert(
  user: CurrentCanopyApiUser,
  upsert: SharedItemInstallUpsert,
): Promise<SharedItemSubscriptionOutcome<SharedItemSubscriptionItemResult>> {
  if (isGuestPrincipal(user)) return GUEST_REFUSAL;
  return { ok: true, value: await registerInstall(user, upsert) };
}

export async function applyRemoval(
  user: CurrentCanopyApiUser,
  removal: SharedItemInstallRemoval,
): Promise<SharedItemSubscriptionOutcome<SharedItemSubscriptionItemResult>> {
  if (isGuestPrincipal(user)) return GUEST_REFUSAL;
  return { ok: true, value: await unregisterInstall(user, removal) };
}

/**
 * Apply a desktop batch. Upserts run before removals, so an install and
 * uninstall of the same item in one batch ends removed. Results are per item,
 * in input order, and one failure never fails the batch.
 */
export async function applyBatch(
  user: CurrentCanopyApiUser,
  batch: SharedItemSubscriptionBatch,
): Promise<SharedItemSubscriptionOutcome<SharedItemSubscriptionBatchResult>> {
  if (isGuestPrincipal(user)) return GUEST_REFUSAL;
  if (isSharedItemSubscriptionBatchOversize(batch)) {
    return {
      ok: false,
      status: 400,
      error: `A batch holds at most ${MAX_SHARED_ITEM_BATCH_SIZE} items.`,
    };
  }
  const upserts: SharedItemSubscriptionItemResult[] = [];
  for (const upsert of batch.upserts) {
    upserts.push(await registerInstall(user, upsert));
  }
  const removals: SharedItemSubscriptionItemResult[] = [];
  for (const removal of batch.removals) {
    removals.push(await unregisterInstall(user, removal));
  }
  return { ok: true, value: { upserts, removals } };
}

/**
 * Mute one subscription, scoped to its owner so a token can only mute its own
 * user's rows. Already muted or missing rows are a success.
 */
export async function muteSubscription(
  subscriptionExternalId: string,
  userId: number,
): Promise<void> {
  await prisma.sharedItemUpdateSubscription.updateMany({
    where: { externalId: subscriptionExternalId, userId, mutedAt: null },
    data: { mutedAt: new Date() },
  });
}

function isRecordNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2025'
  );
}

/**
 * Apply a verified unsubscribe token. `requested` is the button the recipient
 * chose on the confirmation page, and a bare one-click post applies the
 * token's own scope. Any token may stop all update emails for its user, and
 * any token that names a subscription may mute just that item. Returns the
 * scope that was applied. A user or subscription that no longer exists is a
 * success.
 */
export async function redeemSharedItemUnsubscribe(
  payload: SharedItemUnsubscribePayload,
  requested?: SharedItemUnsubscribeScope,
): Promise<SharedItemUnsubscribeScope> {
  const scope: SharedItemUnsubscribeScope =
    (requested ?? payload.scope) === 'item' &&
    payload.subscriptionExternalId !== undefined
      ? 'item'
      : 'all';
  const user = await prisma.user.findUnique({
    where: { externalId: payload.userExternalId },
    select: { id: true },
  });
  if (!user) return scope;
  if (scope === 'all') {
    try {
      await updateNotificationPreferences(user, {
        installUpdateEmailsEnabled: false,
      });
    } catch (error) {
      // Deleted between the lookup and the write: nothing left to email.
      if (!isRecordNotFound(error)) throw error;
    }
  } else if (payload.subscriptionExternalId !== undefined) {
    await muteSubscription(payload.subscriptionExternalId, user.id);
  }
  return scope;
}

function cloudSourceKey(cloudWorkspaceExternalId: string): string {
  return `cloud:${cloudWorkspaceExternalId}`;
}

/**
 * Record a cloud workspace installed from a template share, inside the
 * install transaction. The install row cascades away with the workspace.
 */
export async function upsertWorkspaceTemplateCloudInstall(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    workspaceTemplateShareId: number;
    contentHash: string;
    cloudWorkspaceId: number;
    cloudWorkspaceExternalId: string;
  },
): Promise<void> {
  const subscription = await upsertSubscription(tx, {
    userId: input.userId,
    kind: 'workspace-template',
    itemId: input.workspaceTemplateShareId,
    contentHash: input.contentHash,
  });
  const sourceKey = cloudSourceKey(input.cloudWorkspaceExternalId);
  await tx.sharedItemInstall.upsert({
    where: {
      subscriptionId_sourceKey: { subscriptionId: subscription.id, sourceKey },
    },
    create: {
      subscriptionId: subscription.id,
      sourceKey,
      cloudWorkspaceId: input.cloudWorkspaceId,
      contentHash: input.contentHash,
    },
    update: {
      cloudWorkspaceId: input.cloudWorkspaceId,
      contentHash: input.contentHash,
    },
  });
}

/** Remove a cloud workspace's install row only. Idempotent. */
export async function removeWorkspaceTemplateCloudInstall(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    workspaceTemplateShareId: number;
    cloudWorkspaceExternalId: string;
  },
): Promise<void> {
  await tx.sharedItemInstall.deleteMany({
    where: {
      sourceKey: cloudSourceKey(input.cloudWorkspaceExternalId),
      subscription: {
        userId: input.userId,
        workspaceTemplateShareId: input.workspaceTemplateShareId,
      },
    },
  });
}
