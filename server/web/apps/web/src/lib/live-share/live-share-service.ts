import 'server-only';
import {
  LIVE_SHARE_LIST_DEFAULT_LIMIT,
  LIVE_SHARE_MAX_VIEWERS,
  LIVE_SHARE_TOUCH_MIN_INTERVAL_MS,
  type LiveShare,
  type LiveShareAccessKind,
  type LiveShareAudience,
  type LiveShareAudienceSetParams,
  type LiveShareAudienceSetResult,
  type LiveShareCreateParams,
  type LiveShareKind,
  type LiveShareSharedWithMe,
  type LiveShareSharedWithMeResult,
  LIVE_SHARE_READ_FEATURES,
  liveShareReadAsks,
  type LiveShareViewer,
  type LiveShareViewerListParams,
  type LiveShareViewerListResult,
} from '@canopy/protocol/canopy-core/core/liveShare/operations';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { findActiveUserByVerifiedEmail } from '@/lib/verified-email-user';
import {
  DEVICE_RELAY_REVOCATION_RETENTION_MS,
  readDatabaseTimeMs,
} from '@/lib/device-relay/revocations';
import { Prisma, type SharedContainerType } from '../../../generated/client';
import { LIVE_SHARE_CONTAINER_TYPES } from './container-types';
import { processLiveShareBindingRechecks } from './live-share-binding-rechecks';
import { sendLiveShareInviteEmail } from './live-share-email';
import { lockLiveShareOwner } from './live-share-owner-lock';
import {
  acceptedProfiles,
  isOrganizationMember as isMember,
  liveShareAccountAvatarUrlPrefix,
  lockOrganizationSettings,
  lookUpRecipient,
  organizationNameOf as organizationName,
  sharerEmails as ownerEmails,
  spendInviteAttempt,
  verifiedEmailsOf,
} from './live-share-people';
import { nudgeLiveShareSharedWithMe } from './live-share-realtime';
import {
  liveShareWorkspaceStands,
  resolveLiveShareWorkspaceOwner,
} from './live-share-workspace-owner';

export { LIVE_SHARE_CONTAINER_TYPES };
export {
  LIVE_SHARE_INVITE_EMAIL_COOLDOWN_MS,
  LIVE_SHARE_INVITE_RATE_LIMIT,
  LIVE_SHARE_INVITE_RATE_WINDOW_MS,
  liveShareAccountAvatarUrlPrefix,
} from './live-share-people';

const log = loggerFor('live-share');

type LiveContainerType = (typeof LIVE_SHARE_CONTAINER_TYPES)[number];

const TYPE_FOR_KIND: Record<LiveShareKind, LiveContainerType> = {
  worktree: 'LIVE_WORKTREE',
  coworkEntry: 'LIVE_COWORK_ENTRY',
};

function kindOf(type: SharedContainerType): LiveShareKind | null {
  if (type === 'LIVE_WORKTREE') return 'worktree';
  if (type === 'LIVE_COWORK_ENTRY') return 'coworkEntry';
  return null;
}

export type LiveShareErrorKind =
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'viewer_limit'
  | 'outside_sharing_disabled'
  | 'rate_limited'
  | 'workspace_unverified'
  | 'organization_changed'
  | 'audience_unavailable'
  | 'unavailable';

export class LiveShareError extends Error {
  constructor(
    readonly kind: LiveShareErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'LiveShareError';
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2003'
  );
}

const notFound = (): LiveShareError =>
  new LiveShareError('not_found', 'Live share not found.');

type Db = Prisma.TransactionClient;

interface LiveContainer {
  id: number;
  externalId: string;
  containerType: SharedContainerType;
  title: string;
  organizationId: number | null;
  ownerUserId: number;
  hostDeviceId: string | null;
  hostEntryId: string | null;
  hostWorkspaceId: string | null;
  createdAt: Date;
}

const CONTAINER_SELECT = {
  id: true,
  externalId: true,
  containerType: true,
  title: true,
  organizationId: true,
  ownerUserId: true,
  hostDeviceId: true,
  hostEntryId: true,
  hostWorkspaceId: true,
  createdAt: true,
} as const;

async function organizationExternalId(
  organizationId: number | null,
  db: Pick<Db, 'organization'> = prisma,
): Promise<string | null> {
  if (organizationId === null) return null;
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { externalId: true },
  });
  return organization?.externalId ?? null;
}

async function toLiveShare(container: LiveContainer): Promise<LiveShare> {
  const kind = kindOf(container.containerType);
  if (
    kind === null ||
    container.hostDeviceId === null ||
    container.hostEntryId === null
  ) {
    throw notFound();
  }
  return {
    shareId: container.externalId,
    kind,
    title: container.title,
    organizationId: await organizationExternalId(container.organizationId),
    hostDeviceId: container.hostDeviceId,
    entryId: container.hostEntryId,
    createdAt: container.createdAt.toISOString(),
  };
}

async function ownedContainer(
  ownerUserId: number,
  shareId: string,
  db: Pick<Db, 'sharedContainer'> = prisma,
): Promise<LiveContainer> {
  const container = await db.sharedContainer.findFirst({
    where: {
      externalId: shareId,
      ownerUserId,
      containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
    },
    select: CONTAINER_SELECT,
  });
  if (!container) throw notFound();
  return container;
}

const workspaceUnverified = (): LiveShareError =>
  new LiveShareError(
    'workspace_unverified',
    "This work can't be shared because its project setup couldn't be confirmed.",
  );

const organizationChanged = (): LiveShareError =>
  new LiveShareError(
    'organization_changed',
    'This work moved to another organization. Stop sharing it, then share it again.',
  );

async function workspaceOrganization(
  ownerUserId: number,
  workspaceClientLocalId: string,
  db: Db = prisma,
): Promise<number | null> {
  const owner = await resolveLiveShareWorkspaceOwner(
    ownerUserId,
    workspaceClientLocalId,
    db,
  );
  if (owner.kind === 'unverified') throw workspaceUnverified();
  return owner.kind === 'organization' ? owner.organizationId : null;
}

async function requireStandingWorkspace(
  container: LiveContainer,
  db: Db,
): Promise<void> {
  if (container.hostWorkspaceId === null) throw workspaceUnverified();
  const organizationId = await workspaceOrganization(
    container.ownerUserId,
    container.hostWorkspaceId,
    db,
  );
  if (organizationId !== container.organizationId) throw organizationChanged();
}

export async function createLiveShare(
  owner: { id: number },
  params: LiveShareCreateParams,
): Promise<LiveShare> {
  const organizationId = await workspaceOrganization(
    owner.id,
    params.workspaceClientLocalId,
  );
  const containerType = TYPE_FOR_KIND[params.kind];
  const find = (): Promise<LiveContainer | null> =>
    prisma.sharedContainer.findFirst({
      where: {
        ownerUserId: owner.id,
        hostDeviceId: params.hostDeviceId,
        hostEntryId: params.entryId,
      },
      select: CONTAINER_SELECT,
    });
  let container = await find();
  if (container === null) {
    try {
      container = await prisma.sharedContainer.create({
        data: {
          containerType,
          title: params.title,
          ownerUserId: owner.id,
          organizationId,
          hostDeviceId: params.hostDeviceId,
          hostEntryId: params.entryId,
          hostWorkspaceId: params.workspaceClientLocalId,
        },
        select: CONTAINER_SELECT,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      container = await find();
      if (container === null) throw error;
    }
  }
  if (container.containerType !== containerType) {
    throw new LiveShareError(
      'conflict',
      'This entry is already shared as a different kind.',
    );
  }
  const otherWorkspace = (): LiveShareError =>
    new LiveShareError(
      'conflict',
      'This entry is already shared from another workspace.',
    );
  if (
    container.hostWorkspaceId !== null &&
    container.hostWorkspaceId !== params.workspaceClientLocalId
  ) {
    throw otherWorkspace();
  }
  if (container.organizationId !== organizationId) throw organizationChanged();
  if (container.hostWorkspaceId === null) {
    await prisma.sharedContainer.updateMany({
      where: { id: container.id, hostWorkspaceId: null },
      data: { hostWorkspaceId: params.workspaceClientLocalId },
    });
    container = await find();
    if (container === null) throw notFound();
    if (container.hostWorkspaceId !== params.workspaceClientLocalId) {
      throw otherWorkspace();
    }
  }
  if (container.title !== params.title) {
    container = await prisma.sharedContainer.update({
      where: { id: container.id },
      data: { title: params.title },
      select: CONTAINER_SELECT,
    });
  }
  return toLiveShare(container);
}

async function pruneLiveShareRevocations(): Promise<void> {
  try {
    const cutoff = new Date(
      (await readDatabaseTimeMs()) - DEVICE_RELAY_REVOCATION_RETENTION_MS,
    );
    await prisma.liveShareGrantRevocation.deleteMany({
      where: { revokedAt: { lt: cutoff } },
    });
  } catch (error: unknown) {
    log.warn('Live share revocation cleanup failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function touchLiveShare(
  owner: { id: number },
  shareId: string,
): Promise<{ touched: boolean }> {
  const container = await prisma.sharedContainer.findFirst({
    where: {
      externalId: shareId,
      ownerUserId: owner.id,
      containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
    },
    select: { id: true },
  });
  if (!container) throw notFound();
  const seconds = LIVE_SHARE_TOUCH_MIN_INTERVAL_MS / 1_000;
  const updated = await prisma.$executeRaw`
    UPDATE "shared_containers"
    SET "activity_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "id" = ${container.id}
      AND (
        "activity_at" IS NULL
        OR "activity_at" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
          - make_interval(secs => ${seconds}::float8)
      )`;
  return { touched: updated > 0 };
}

export async function deleteLiveShare(
  owner: { id: number },
  shareId: string,
): Promise<{ deleted: boolean }> {
  const container = await prisma.sharedContainer.findFirst({
    where: {
      externalId: shareId,
      ownerUserId: owner.id,
      containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
    },
    select: { id: true },
  });
  if (!container) return { deleted: false };
  const holders = await prisma.sharedContainerGrant.findMany({
    where: { containerId: container.id },
    select: { recipientUserId: true },
  });
  const { count } = await prisma.sharedContainer.deleteMany({
    where: { id: container.id },
  });
  await pruneLiveShareRevocations();
  if (count > 0)
    await nudgeLiveShareSharedWithMe(
      holders.map((grant) => grant.recipientUserId),
      shareId,
    );
  return { deleted: count > 0 };
}

interface ViewerRows {
  grants: {
    externalId: string;
    recipientEmail: string | null;
    createdAt: Date;
    recipientUserId: number;
    acceptedAt: Date | null;
    audience: GrantAudience;
    viaAudience: boolean;
  }[];
  invites: { externalId: string; normalizedEmail: string; createdAt: Date }[];
}

type GrantAudience = 'ORGANIZATION' | 'DIRECT' | 'TEAM';

function seatsTaken(rows: ViewerRows, exceptGrantId?: string): number {
  return (
    rows.invites.length +
    rows.grants.filter(
      (grant) =>
        grant.externalId !== exceptGrantId &&
        (!grant.viaAudience || grant.acceptedAt !== null),
    ).length
  );
}

function accessOf(grant: {
  audience: GrantAudience;
  viaAudience: boolean;
}): LiveShareAccessKind {
  if (!grant.viaAudience) return 'invited';
  return grant.audience === 'TEAM' ? 'team' : 'organization';
}

async function viewerRows(
  containerId: number,
  db: Pick<Db, 'sharedContainerGrant' | 'sharedContainerPendingInvite'>,
): Promise<ViewerRows> {
  const [grants, invites] = await Promise.all([
    db.sharedContainerGrant.findMany({
      where: { containerId },
      select: {
        externalId: true,
        recipientEmail: true,
        createdAt: true,
        recipientUserId: true,
        acceptedAt: true,
        audience: true,
        viaAudience: true,
      },
    }),
    db.sharedContainerPendingInvite.findMany({
      where: { containerId },
      select: { externalId: true, normalizedEmail: true, createdAt: true },
    }),
  ]);
  return { grants, invites };
}

function viewersOf(rows: ViewerRows, withAudience = false): LiveShareViewer[] {
  return [
    ...rows.grants.flatMap((grant): LiveShareViewer[] =>
      grant.recipientEmail === null ||
      (grant.viaAudience && (!withAudience || grant.acceptedAt === null))
        ? []
        : [
            {
              viewerId: grant.externalId,
              email: grant.recipientEmail,
              addedAt: grant.createdAt.toISOString(),
              ...(withAudience && { access: accessOf(grant) }),
            },
          ],
    ),
    ...rows.invites.map((invite): LiveShareViewer => ({
      viewerId: invite.externalId,
      email: invite.normalizedEmail,
      addedAt: invite.createdAt.toISOString(),
      ...(withAudience && { access: 'invited' as const }),
    })),
  ].sort(
    (left, right) =>
      left.addedAt.localeCompare(right.addedAt) ||
      left.viewerId.localeCompare(right.viewerId),
  );
}

export async function listLiveShareViewers(
  owner: { id: number },
  params: LiveShareViewerListParams,
): Promise<LiveShareViewerListResult> {
  const container = await ownedContainer(owner.id, params.shareId);
  const rows = await viewerRows(container.id, prisma);
  const withAudience = liveShareReadAsks(
    params,
    LIVE_SHARE_READ_FEATURES.audience,
  );
  const viewers = viewersOf(rows, withAudience);
  const audience = withAudience
    ? {
        audience: await audienceView(
          container,
          await audienceOf(container.id, prisma),
        ),
        organizationId: await organizationExternalId(container.organizationId),
      }
    : {};
  if (!liveShareReadAsks(params, LIVE_SHARE_READ_FEATURES.identity))
    return { viewers, maxViewers: LIVE_SHARE_MAX_VIEWERS, ...audience };
  const listed = new Set(viewers.map((viewer) => viewer.viewerId));
  const profiles = await acceptedProfiles(
    container.organizationId,
    rows.grants.flatMap((grant) =>
      grant.recipientEmail !== null && listed.has(grant.externalId)
        ? [{ ...grant, recipientEmail: grant.recipientEmail }]
        : [],
    ),
  );
  return {
    viewers: viewers.map((viewer) => {
      const profile = profiles.get(viewer.viewerId);
      return profile === undefined ? viewer : { ...viewer, profile };
    }),
    maxViewers: LIVE_SHARE_MAX_VIEWERS,
    ...audience,
  };
}

async function allowsOutsideSharing(
  organizationId: number,
  db: Pick<Db, 'organizationConfig'> = prisma,
): Promise<boolean> {
  const config = await db.organizationConfig.findUnique({
    where: { organizationId },
    select: { allowExternalLiveSharing: true },
  });
  return config?.allowExternalLiveSharing ?? true;
}

export interface AddViewerOptions {
  now?: () => Date;
}

export async function addLiveShareViewer(
  owner: { id: number; name: string; email: string },
  shareId: string,
  rawEmail: string,
  options: AddViewerOptions = {},
): Promise<LiveShareViewer> {
  const now = options.now?.() ?? new Date();
  const email = normalizeEmailAddress(rawEmail);
  if (email === null) {
    throw new LiveShareError('invalid', 'Enter a valid email address.');
  }
  const container = await ownedContainer(owner.id, shareId);
  if ((await ownerEmails(owner.id)).has(email)) {
    throw new LiveShareError('invalid', "You can't share with yourself.");
  }
  const existing = viewersOf(await viewerRows(container.id, prisma)).find(
    (viewer) => viewer.email === email,
  );
  if (existing) {
    await restoreDismissedGrant(container.id, existing.viewerId, shareId);
    return existing;
  }

  const lookup = await lookUpRecipient(email);
  if (
    lookup.kind === 'failed' &&
    container.organizationId !== null &&
    !(await allowsOutsideSharing(container.organizationId))
  ) {
    throw new LiveShareError(
      'unavailable',
      "Couldn't check that address right now. Try again.",
    );
  }
  const recipient = lookup.kind === 'account' ? { id: lookup.id } : null;
  const memberAudience =
    recipient !== null &&
    container.organizationId !== null &&
    (await isMember(container.organizationId, recipient.id));
  if (
    container.organizationId !== null &&
    !memberAudience &&
    !(await allowsOutsideSharing(container.organizationId))
  ) {
    throw new LiveShareError(
      'outside_sharing_disabled',
      'This organization only allows sharing with its members.',
    );
  }

  const added = await prisma.$transaction(async (tx) => {
    await lockLiveShareOwner(tx, owner.id);
    await requireStandingWorkspace(container, tx);
    await tx.sharedContainer.update({
      where: { id: container.id },
      data: { updatedAt: now },
      select: { id: true },
    });
    let member = false;
    if (container.organizationId !== null) {
      await lockOrganizationSettings(tx, container.organizationId);
      member =
        recipient !== null &&
        (await isMember(container.organizationId, recipient.id, tx));
      if (
        !member &&
        !(await allowsOutsideSharing(container.organizationId, tx))
      ) {
        throw new LiveShareError(
          'outside_sharing_disabled',
          'This organization only allows sharing with its members.',
        );
      }
    }
    const rows = await viewerRows(container.id, tx);
    const again = viewersOf(rows).find((viewer) => viewer.email === email);
    if (again) return { viewer: again, created: false, emailedRecently: true };
    const joined =
      recipient === null
        ? undefined
        : rows.grants.find(
            (grant) =>
              grant.recipientUserId === recipient.id && grant.viaAudience,
          );
    if (seatsTaken(rows, joined?.externalId) >= LIVE_SHARE_MAX_VIEWERS) {
      throw new LiveShareError(
        'viewer_limit',
        `A share can have at most ${LIVE_SHARE_MAX_VIEWERS} people.`,
      );
    }
    const attempt = await spendInviteAttempt(tx, {
      inviterUserId: owner.id,
      email,
      surface: 'LIVE_SHARE',
      now,
    });
    if (!attempt.ok) {
      throw new LiveShareError(
        'rate_limited',
        'Too many people added in the last hour. Try again later.',
      );
    }
    const { emailedRecently } = attempt;
    if (joined !== undefined && recipient !== null) {
      await tx.sharedContainerGrant.update({
        where: { externalId: joined.externalId },
        data: {
          viaAudience: false,
          audience: member ? 'ORGANIZATION' : 'DIRECT',
          organizationId: member ? container.organizationId : null,
          teamId: null,
          recipientEmail: email,
          lastNotifiedAt: now,
          dismissedAt: null,
        },
        select: { id: true },
      });
      return {
        viewer: {
          viewerId: joined.externalId,
          email,
          addedAt: joined.createdAt.toISOString(),
        },
        created: true,
        emailedRecently,
        grantedUserId: recipient.id,
      };
    }
    const grantFor =
      recipient !== null &&
      !rows.grants.some((grant) => grant.recipientUserId === recipient.id)
        ? recipient
        : null;
    if (grantFor !== null) {
      const grant = await tx.sharedContainerGrant.create({
        data: {
          containerId: container.id,
          audience: member ? 'ORGANIZATION' : 'DIRECT',
          organizationId: member ? container.organizationId : null,
          recipientUserId: grantFor.id,
          recipientEmail: email,
          capabilities: ['VIEW'],
          lastNotifiedAt: now,
        },
        select: { externalId: true, createdAt: true },
      });
      return {
        viewer: {
          viewerId: grant.externalId,
          email,
          addedAt: grant.createdAt.toISOString(),
        },
        created: true,
        emailedRecently,
        grantedUserId: grantFor.id,
      };
    }
    const invite = await tx.sharedContainerPendingInvite.create({
      data: {
        containerId: container.id,
        normalizedEmail: email,
        invitedByUserId: owner.id,
        capabilities: ['VIEW'],
        lastNotifiedAt: now,
      },
      select: { externalId: true, createdAt: true },
    });
    return {
      viewer: {
        viewerId: invite.externalId,
        email,
        addedAt: invite.createdAt.toISOString(),
      },
      created: true,
      emailedRecently,
    };
  });

  if (added.grantedUserId !== undefined)
    await nudgeLiveShareSharedWithMe([added.grantedUserId], shareId);
  if (added.created && !added.emailedRecently) {
    await sendLiveShareInviteEmail({
      email,
      viewerId: added.viewer.viewerId,
      title: container.title,
      ownerName: owner.name.trim() || owner.email,
      ownerEmail: owner.email,
      organizationName: await organizationName(container.organizationId),
      shareId,
      existingAccount: recipient !== null,
    }).catch((error: unknown) => {
      log.warn('Live share invite email failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
  }
  return added.viewer;
}

async function restoreDismissedGrant(
  containerId: number,
  viewerId: string,
  shareId: string,
): Promise<void> {
  const restored = await prisma.$queryRaw<{ recipient_user_id: number }[]>`
    UPDATE "shared_container_grants"
    SET "dismissed_at" = NULL
    WHERE "container_id" = ${containerId}
      AND "external_id" = ${viewerId}
      AND "dismissed_at" IS NOT NULL
    RETURNING "recipient_user_id"`;
  if (restored.length > 0)
    await nudgeLiveShareSharedWithMe(
      restored.map((row) => row.recipient_user_id),
      shareId,
    );
}

export async function removeLiveShareViewer(
  owner: { id: number },
  shareId: string,
  viewerId: string,
): Promise<{ removed: boolean }> {
  const container = await ownedContainer(owner.id, shareId);
  const holder = await prisma.sharedContainerGrant.findFirst({
    where: {
      containerId: container.id,
      externalId: viewerId,
      viaAudience: false,
    },
    select: { recipientUserId: true },
  });
  const grants = await prisma.sharedContainerGrant.deleteMany({
    where: {
      containerId: container.id,
      externalId: viewerId,
      viaAudience: false,
    },
  });
  const invites = await prisma.sharedContainerPendingInvite.deleteMany({
    where: { containerId: container.id, externalId: viewerId },
  });
  await pruneLiveShareRevocations();
  if (grants.count > 0 && holder !== null)
    await nudgeLiveShareSharedWithMe([holder.recipientUserId], shareId);
  return { removed: grants.count + invites.count > 0 };
}

export async function claimPendingLiveShareInvites(
  userId: number,
): Promise<number> {
  const emails = await verifiedEmailsOf(userId);
  if (emails.length === 0) return 0;
  const held = await prisma.sharedContainerGrant.findMany({
    where: {
      recipientUserId: userId,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
    },
    select: { containerId: true },
  });
  const invites = await prisma.sharedContainerPendingInvite.findMany({
    where: {
      normalizedEmail: { in: emails },
      containerId: { notIn: held.map(({ containerId }) => containerId) },
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
    },
    select: {
      id: true,
      externalId: true,
      containerId: true,
      normalizedEmail: true,
      createdAt: true,
      lastNotifiedAt: true,
    },
    orderBy: { id: 'asc' },
  });
  let claimed = 0;
  for (const invite of invites) {
    const container = await prisma.sharedContainer.findFirst({
      where: {
        id: invite.containerId,
        containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
      },
      select: { id: true, ownerUserId: true, organizationId: true },
    });
    if (container === null || container.ownerUserId === userId) continue;
    const emailOwner = await findActiveUserByVerifiedEmail(
      invite.normalizedEmail,
    );
    if (emailOwner?.id !== userId) continue;
    const claim = prisma.$transaction(async (tx) => {
      await lockLiveShareOwner(tx, container.ownerUserId);
      let member = false;
      if (container.organizationId !== null) {
        await lockOrganizationSettings(tx, container.organizationId);
        member = await isMember(container.organizationId, userId, tx);
        if (
          !member &&
          !(await allowsOutsideSharing(container.organizationId, tx))
        ) {
          return false;
        }
      }
      const held = await tx.sharedContainerGrant.findFirst({
        where: { containerId: container.id, recipientUserId: userId },
        select: { id: true },
      });
      if (held !== null) return false;
      const removed = await tx.sharedContainerPendingInvite.deleteMany({
        where: { id: invite.id },
      });
      if (removed.count !== 1) return false;
      await tx.sharedContainerGrant.create({
        data: {
          externalId: invite.externalId,
          containerId: container.id,
          audience: member ? 'ORGANIZATION' : 'DIRECT',
          organizationId: member ? container.organizationId : null,
          recipientUserId: userId,
          recipientEmail: invite.normalizedEmail,
          capabilities: ['VIEW'],
          createdAt: invite.createdAt,
          lastNotifiedAt: invite.lastNotifiedAt,
        },
        select: { id: true },
      });
      return true;
    });
    const done = await claim.catch((error: unknown) => {
      if (isUniqueViolation(error)) return false;
      throw error;
    });
    if (done) claimed += 1;
  }
  return claimed;
}

export async function claimPendingLiveShareInvitesBestEffort(
  userId: string | number,
): Promise<void> {
  const id = Number(userId);
  if (!Number.isInteger(id)) return;
  try {
    await claimPendingLiveShareInvites(id);
  } catch (error) {
    log.warn('Pending live share invite claim failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function openLiveShareSharedWithMe(
  user: { id: number },
  grantId: string,
): Promise<{ accepted: boolean }> {
  const grant = await prisma.sharedContainerGrant.findFirst({
    where: {
      externalId: grantId,
      recipientUserId: user.id,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
    },
    select: {
      ...LIVE_GRANT_SELECT,
      acceptedAt: true,
    },
  });
  if (
    !grant ||
    grant.container.ownerUserId === user.id ||
    !(await liveGrantStands(grant))
  )
    throw notFound();
  if (grant.acceptedAt !== null) return { accepted: false };
  const accept = (
    db: Pick<Db, '$executeRaw'>,
  ): Promise<number> => db.$executeRaw`
    UPDATE "shared_container_grants"
    SET "accepted_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "id" = ${grant.id} AND "accepted_at" IS NULL`;
  if (!grant.viaAudience) return { accepted: (await accept(prisma)) > 0 };
  const { ownerUserId, externalId: shareId } = grant.container;
  const updated = await prisma.$transaction(async (tx) => {
    await lockLiveShareOwner(tx, ownerUserId);
    const rows = await viewerRows(grant.container.id, tx);
    if (seatsTaken(rows, grant.externalId) >= LIVE_SHARE_MAX_VIEWERS) {
      throw new LiveShareError(
        'viewer_limit',
        `A share can have at most ${LIVE_SHARE_MAX_VIEWERS} people.`,
      );
    }
    return accept(tx);
  });
  if (updated > 0) await nudgeLiveShareSharedWithMe([ownerUserId], shareId);
  return { accepted: updated > 0 };
}

export async function dismissLiveShareSharedWithMe(
  user: { id: number },
  grantId: string,
): Promise<{ dismissed: boolean }> {
  const grant = await prisma.sharedContainerGrant.findFirst({
    where: {
      externalId: grantId,
      recipientUserId: user.id,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
    },
    select: {
      id: true,
      dismissedAt: true,
      container: { select: { externalId: true, ownerUserId: true } },
    },
  });
  if (!grant || grant.container.ownerUserId === user.id) throw notFound();
  if (grant.dismissedAt !== null) return { dismissed: false };
  const updated = await prisma.$executeRaw`
    UPDATE "shared_container_grants"
    SET "dismissed_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "id" = ${grant.id} AND "dismissed_at" IS NULL`;
  if (updated > 0)
    await nudgeLiveShareSharedWithMe([user.id], grant.container.externalId);
  return { dismissed: updated > 0 };
}

export interface LiveGrantRow {
  id: number;
  externalId: string;
  audience: GrantAudience;
  viaAudience: boolean;
  teamId: number | null;
  recipientUserId: number;
  createdAt: Date;
  container: LiveContainer;
}

export const LIVE_GRANT_SELECT = {
  id: true,
  externalId: true,
  audience: true,
  viaAudience: true,
  teamId: true,
  recipientUserId: true,
  createdAt: true,
  container: { select: CONTAINER_SELECT },
} as const;

export async function liveGrantStands(grant: LiveGrantRow): Promise<boolean> {
  const { container } = grant;
  if (container.hostWorkspaceId === null) return false;
  const owner = await prisma.user.findUnique({
    where: { id: container.ownerUserId },
    select: { status: true, isAnonymous: true },
  });
  if (!owner || owner.status !== 'ACTIVE' || owner.isAnonymous) return false;
  if (!(await liveShareWorkspaceStands(container))) return false;
  const { organizationId } = container;
  if (grant.viaAudience) {
    if (organizationId === null) return false;
    if (!(await isMember(organizationId, grant.recipientUserId))) return false;
    if (!grantFits(grant, await audienceOf(container.id, prisma))) return false;
    return (
      grant.teamId === null ||
      ((await onTeam(grant.teamId, grant.recipientUserId, prisma)) &&
        (await onTeam(grant.teamId, container.ownerUserId, prisma)))
    );
  }
  if (organizationId === null) return true;
  if (await isMember(organizationId, grant.recipientUserId)) return true;
  return (
    grant.audience === 'DIRECT' && (await allowsOutsideSharing(organizationId))
  );
}

function decodeCursor(cursor: string | undefined): number | null {
  if (cursor === undefined) return null;
  const value = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new LiveShareError('invalid', 'Invalid cursor.');
  }
  return value;
}

export async function listLiveSharesSharedWithMe(
  user: { id: number },
  params: { cursor?: string; limit?: number; features?: string[] },
): Promise<LiveShareSharedWithMeResult> {
  const before = decodeCursor(params.cursor);
  const limit = params.limit ?? LIVE_SHARE_LIST_DEFAULT_LIMIT;
  try {
    await claimPendingLiveShareInvites(user.id);
  } catch (error) {
    log.warn('Lazy live share invite claim failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  await processLiveShareBindingRechecks({ viewerUserId: user.id });
  const withAudience = liveShareReadAsks(
    params,
    LIVE_SHARE_READ_FEATURES.audience,
  );
  if (withAudience && before === null) {
    try {
      await reachLiveShareAudiences(user.id);
    } catch (error) {
      log.warn('Live share audience reach failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  const page = await prisma.sharedContainerGrant.findMany({
    where: {
      recipientUserId: user.id,
      dismissedAt: null,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
      ...(withAudience ? {} : { viaAudience: false }),
      ...(before === null ? {} : { id: { lt: before } }),
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      ...LIVE_GRANT_SELECT,
      acceptedAt: true,
      container: { select: { ...CONTAINER_SELECT, activityAt: true } },
    },
  });
  const rows = page.slice(0, limit);
  const withActivity = liveShareReadAsks(
    params,
    LIVE_SHARE_READ_FEATURES.activity,
  );
  const readAt = withActivity
    ? new Date(await readDatabaseTimeMs()).toISOString()
    : null;
  const shares = await sharedWithMeRows(user.id, rows, {
    withActivity,
    withAudience,
  });
  const last = rows.at(-1);
  const avatarPrefix = liveShareReadAsks(
    params,
    LIVE_SHARE_READ_FEATURES.identity,
  )
    ? await liveShareAccountAvatarUrlPrefix()
    : null;
  return {
    shares,
    nextCursor:
      page.length > limit && last !== undefined
        ? Buffer.from(String(last.id), 'utf8').toString('base64url')
        : null,
    ...(avatarPrefix !== null && { accountAvatarUrlPrefix: avatarPrefix }),
    ...(readAt !== null && { readAt }),
  };
}

interface SharedWithMeGrantRow extends LiveGrantRow {
  acceptedAt: Date | null;
  container: LiveContainer & { activityAt: Date | null };
}

async function sharedWithMeRows(
  viewerUserId: number,
  rows: readonly SharedWithMeGrantRow[],
  {
    withActivity,
    withAudience,
  }: { withActivity: boolean; withAudience: boolean },
): Promise<LiveShareSharedWithMe[]> {
  if (rows.length === 0) return [];
  const viaAudience = rows.filter((row) => row.viaAudience);
  const teamIds = [
    ...new Set(
      viaAudience.flatMap((row) => (row.teamId === null ? [] : [row.teamId])),
    ),
  ];
  const ownersOfTeamShares = [
    ...new Set(
      viaAudience.flatMap((row) =>
        row.teamId === null ? [] : [row.container.ownerUserId],
      ),
    ),
  ];
  const [audiences, teams, ownerTeams] = await Promise.all([
    viaAudience.length === 0
      ? []
      : prisma.liveShareAudience.findMany({
          where: {
            containerId: { in: viaAudience.map((row) => row.container.id) },
          },
          select: { containerId: true, scope: true, teamId: true },
        }),
    teamIds.length === 0
      ? []
      : prisma.organizationTeamUser.findMany({
          where: { userId: viewerUserId, organizationTeamId: { in: teamIds } },
          select: { organizationTeamId: true },
        }),
    teamIds.length === 0
      ? []
      : prisma.organizationTeamUser.findMany({
          where: {
            userId: { in: ownersOfTeamShares },
            organizationTeamId: { in: teamIds },
          },
          select: { organizationTeamId: true, userId: true },
        }),
  ]);
  const ownerOnTeam = new Set(
    ownerTeams.map((row) => `${row.organizationTeamId}:${row.userId}`),
  );
  const audienceByContainer = new Map(
    audiences.map((audience) => [audience.containerId, audience]),
  );
  const onTeams = new Set(teams.map((team) => team.organizationTeamId));
  const ownerIds = [...new Set(rows.map((row) => row.container.ownerUserId))];
  const organizationIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.container.organizationId === null
          ? []
          : [row.container.organizationId],
      ),
    ),
  ];
  const [owners, organizations, configs, memberships] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ownerIds } },
      select: {
        id: true,
        externalId: true,
        name: true,
        image: true,
        status: true,
        isAnonymous: true,
      },
    }),
    prisma.organization.findMany({
      where: { id: { in: organizationIds } },
      select: { id: true, externalId: true, name: true },
    }),
    prisma.organizationConfig.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { organizationId: true, allowExternalLiveSharing: true },
    }),
    // personal-org-memberships: authorization -- Only the shares' owning organizations, which are never Personal; membership decides whether an outside grant still stands.
    prisma.organizationUser.findMany({
      where: { userId: viewerUserId, organizationId: { in: organizationIds } },
      select: { organizationId: true },
    }),
  ]);
  const ownerById = new Map(owners.map((owner) => [owner.id, owner]));
  const organizationById = new Map(
    organizations.map((organization) => [organization.id, organization]),
  );
  const outsideAllowed = new Map(
    configs.map((config) => [
      config.organizationId,
      config.allowExternalLiveSharing,
    ]),
  );
  const memberOf = new Set(memberships.map((row) => row.organizationId));
  return rows.flatMap((row): LiveShareSharedWithMe[] => {
    const { container } = row;
    const kind = kindOf(container.containerType);
    const owner = ownerById.get(container.ownerUserId);
    if (
      kind === null ||
      container.hostDeviceId === null ||
      container.hostWorkspaceId === null ||
      !owner ||
      owner.status !== 'ACTIVE' ||
      owner.isAnonymous
    ) {
      return [];
    }
    const organizationId = container.organizationId;
    if (
      row.viaAudience &&
      (organizationId === null ||
        !memberOf.has(organizationId) ||
        !grantFits(row, audienceByContainer.get(container.id) ?? null) ||
        (row.teamId !== null &&
          (!onTeams.has(row.teamId) ||
            !ownerOnTeam.has(`${row.teamId}:${container.ownerUserId}`))))
    ) {
      return [];
    }
    if (
      organizationId !== null &&
      row.audience === 'DIRECT' &&
      !memberOf.has(organizationId) &&
      outsideAllowed.get(organizationId) === false
    ) {
      return [];
    }
    const organization =
      organizationId === null
        ? undefined
        : organizationById.get(organizationId);
    return [
      {
        shareId: container.externalId,
        grantId: row.externalId,
        kind,
        title: container.title,
        owner: {
          userId: owner.externalId,
          name: owner.name,
          ...(owner.image ? { image: owner.image } : {}),
        },
        organization:
          organization === undefined
            ? null
            : { id: organization.externalId, name: organization.name },
        hostDeviceId: container.hostDeviceId,
        sharedAt: row.createdAt.toISOString(),
        ...(withActivity && {
          activityAt: container.activityAt?.toISOString() ?? null,
          opened: row.acceptedAt !== null,
        }),
        ...(withAudience && { access: accessOf(row) }),
      },
    ];
  });
}

const audienceUnavailable = (message: string): LiveShareError =>
  new LiveShareError('audience_unavailable', message);

interface AudienceRow {
  scope: 'ORGANIZATION' | 'TEAM';
  teamId: number | null;
}

async function audienceOf(
  containerId: number,
  db: Pick<Db, 'liveShareAudience'>,
): Promise<AudienceRow | null> {
  return db.liveShareAudience.findUnique({
    where: { containerId },
    select: { scope: true, teamId: true },
  });
}

function grantFits(
  grant: { audience: GrantAudience; teamId: number | null },
  audience: AudienceRow | null,
): boolean {
  if (audience === null) return false;
  if (audience.scope === 'ORGANIZATION') return true;
  return grant.audience === 'TEAM' && grant.teamId === audience.teamId;
}

async function onTeam(
  teamId: number,
  userId: number,
  db: Pick<Db, 'organizationTeamUser'>,
): Promise<boolean> {
  const row = await db.organizationTeamUser.findFirst({
    where: { organizationTeamId: teamId, userId },
    select: { userId: true },
  });
  return row !== null;
}

async function audienceView(
  container: { organizationId: number | null },
  row: AudienceRow | null,
  db: Pick<Db, 'organization' | 'organizationTeam'> = prisma,
): Promise<LiveShareAudience> {
  const invited: LiveShareAudience = { scope: 'invited' };
  if (row === null || container.organizationId === null) return invited;
  if (row.scope === 'ORGANIZATION') {
    const organization = await db.organization.findUnique({
      where: { id: container.organizationId },
      select: { externalId: true, name: true },
    });
    return organization === null
      ? invited
      : {
          scope: 'organization',
          organization: {
            id: organization.externalId,
            name: organization.name,
          },
        };
  }
  if (row.teamId === null) return invited;
  const team = await db.organizationTeam.findUnique({
    where: { id: row.teamId },
    select: { externalId: true, name: true },
  });
  return team === null
    ? invited
    : { scope: 'team', team: { id: team.externalId, name: team.name } };
}

const AUDIENCE_TRANSACTION = { maxWait: 10_000, timeout: 20_000 } as const;

function widens(from: AudienceRow | null, to: AudienceRow | null): boolean {
  if (to === null) return false;
  if (from === null) return true;
  if (from.scope === 'ORGANIZATION') return false;
  return to.scope === 'ORGANIZATION' || to.teamId !== from.teamId;
}

export interface SetAudienceOptions {
  mayWiden: () => Promise<boolean>;
}

export async function setLiveShareAudience(
  owner: { id: number },
  params: LiveShareAudienceSetParams,
  options: SetAudienceOptions,
): Promise<LiveShareAudienceSetResult> {
  const container = await ownedContainer(owner.id, params.shareId);
  const wanted = params.audience;
  const { organizationId } = container;
  if (organizationId === null) {
    if (wanted.scope === 'invited') return { audience: { scope: 'invited' } };
    throw audienceUnavailable(
      'Only people you invite can join work shared from a personal workspace.',
    );
  }
  const resolve = async (
    db: Pick<Db, 'organizationTeam' | 'organizationTeamUser'>,
  ): Promise<AudienceRow | null> => {
    if (wanted.scope === 'invited') return null;
    if (wanted.scope === 'organization')
      return { scope: 'ORGANIZATION', teamId: null };
    const team = await db.organizationTeam.findFirst({
      where: { externalId: wanted.teamId, organizationId },
      select: { id: true },
    });
    if (team === null || !(await onTeam(team.id, owner.id, db))) {
      throw audienceUnavailable(
        "You can only share with a team you're on in this organization.",
      );
    }
    return { scope: 'TEAM', teamId: team.id };
  };
  const same = (a: AudienceRow | null, b: AudienceRow | null): boolean =>
    a?.scope === b?.scope && (a?.teamId ?? null) === (b?.teamId ?? null);
  const before = await audienceOf(container.id, prisma);
  const picked = await resolve(prisma);
  if (same(before, picked))
    return { audience: await audienceView(container, before) };
  const mayWiden = widens(before, picked) ? await options.mayWiden() : null;
  const { removed, next } = await prisma
    .$transaction(async (tx) => {
      await lockLiveShareOwner(tx, owner.id);
      const next = await resolve(tx);
      const current = await audienceOf(container.id, tx);
      if (same(current, next)) return { removed: [], next };
      if (widens(current, next)) {
        if (mayWiden === null)
          throw audienceUnavailable('The audience just changed. Try again.');
        if (!mayWiden) {
          throw audienceUnavailable(
            "Live collaboration isn't available for your account yet.",
          );
        }
        await requireStandingWorkspace(container, tx);
        await lockOrganizationSettings(tx, organizationId);
      }
      if (next === null) {
        await tx.liveShareAudience.deleteMany({
          where: { containerId: container.id },
        });
      } else if (current === null) {
        await tx.liveShareAudience.create({
          data: {
            containerId: container.id,
            organizationId,
            scope: next.scope,
            teamId: next.teamId,
          },
          select: { id: true },
        });
      } else {
        await tx.liveShareAudience.update({
          where: { containerId: container.id },
          data: { scope: next.scope, teamId: next.teamId },
          select: { id: true },
        });
      }
      const viaAudience = { containerId: container.id, viaAudience: true };
      if (next !== null && next.scope === 'ORGANIZATION') {
        await tx.sharedContainerGrant.updateMany({
          where: { ...viaAudience, audience: 'TEAM' },
          data: { audience: 'ORGANIZATION', teamId: null },
        });
        return { removed: [], next };
      }
      const teamId = next?.teamId ?? null;
      const doomedWhere =
        teamId === null
          ? viaAudience
          : {
              ...viaAudience,
              recipientUser: {
                organizationTeamUsers: { none: { organizationTeamId: teamId } },
              },
            };
      const doomed = await tx.sharedContainerGrant.findMany({
        where: doomedWhere,
        select: { recipientUserId: true },
      });
      if (doomed.length > 0)
        await tx.sharedContainerGrant.deleteMany({ where: doomedWhere });
      if (teamId !== null) {
        await tx.sharedContainerGrant.updateMany({
          where: { ...viaAudience, NOT: { audience: 'TEAM', teamId } },
          data: { audience: 'TEAM', teamId },
        });
      }
      return { removed: doomed.map((grant) => grant.recipientUserId), next };
    }, AUDIENCE_TRANSACTION)
    .catch((error: unknown) => {
      if (isForeignKeyViolation(error))
        throw audienceUnavailable('The audience just changed. Try again.');
      throw error;
    });
  if (removed.length > 0) {
    await pruneLiveShareRevocations();
    await nudgeLiveShareSharedWithMe(removed, params.shareId);
  }
  return { audience: await audienceView(container, next) };
}

const LIVE_SHARE_AUDIENCE_REACH_BATCH = 25;
const LIVE_SHARE_AUDIENCE_REACH_PAGES = 4;

async function reachLiveShareAudiences(userId: number): Promise<void> {
  const account = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      status: true,
      isAnonymous: true,
      isServiceAccount: true,
    },
  });
  const email =
    account === null ? null : normalizeEmailAddress(account.email ?? '');
  if (
    account === null ||
    email === null ||
    account.status !== 'ACTIVE' ||
    account.isAnonymous ||
    account.isServiceAccount
  ) {
    return;
  }
  // personal-org-memberships: authorization -- Audiences bind to a share's own organization, never a Personal one (the composite foreign key needs a non-null organization_id); membership decides who the audience includes.
  const memberships = await prisma.organizationUser.findMany({
    where: { userId },
    select: { organizationId: true },
  });
  if (memberships.length === 0) return;
  const where = {
    containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
    ownerUserId: { not: userId },
    grants: { none: { recipientUserId: userId } },
    liveShareAudiences: {
      some: {
        organizationId: { in: memberships.map((row) => row.organizationId) },
        OR: [
          { scope: 'ORGANIZATION' as const },
          { scope: 'TEAM' as const, team: { users: { some: { userId } } } },
        ],
      },
    },
  };
  let attempts = 0;
  let before: number | null = null;
  for (let page = 0; page < LIVE_SHARE_AUDIENCE_REACH_PAGES; page += 1) {
    const containers: LiveContainer[] = await prisma.sharedContainer.findMany({
      where: before === null ? where : { ...where, id: { lt: before } },
      orderBy: { id: 'desc' },
      take: LIVE_SHARE_AUDIENCE_REACH_BATCH,
      select: CONTAINER_SELECT,
    });
    for (const container of await reachable(containers)) {
      if (attempts >= LIVE_SHARE_AUDIENCE_REACH_BATCH) return;
      attempts += 1;
      await reachLiveShareAudience(container, userId, email);
    }
    if (
      containers.length < LIVE_SHARE_AUDIENCE_REACH_BATCH ||
      attempts >= LIVE_SHARE_AUDIENCE_REACH_BATCH
    )
      return;
    before = containers[containers.length - 1]?.id ?? null;
    if (before === null) return;
  }
}

async function reachable(
  containers: LiveContainer[],
): Promise<LiveContainer[]> {
  if (containers.length === 0) return [];
  const audiences = await prisma.liveShareAudience.findMany({
    where: { containerId: { in: containers.map((row) => row.id) } },
    select: { containerId: true, scope: true, teamId: true },
  });
  const teamOf = new Map(
    audiences.flatMap((row) =>
      row.scope === 'TEAM' && row.teamId !== null
        ? [[row.containerId, row.teamId] as const]
        : [],
    ),
  );
  const pairs = containers.flatMap((container) => {
    const teamId = teamOf.get(container.id);
    return teamId === undefined
      ? []
      : [{ organizationTeamId: teamId, userId: container.ownerUserId }];
  });
  const ownerOnTeam = new Set(
    pairs.length === 0
      ? []
      : (
          await prisma.organizationTeamUser.findMany({
            where: { OR: pairs },
            select: { organizationTeamId: true, userId: true },
          })
        ).map((row) => `${row.organizationTeamId}:${row.userId}`),
  );
  const standing = await Promise.all(
    containers.map(async (container) => {
      const teamId = teamOf.get(container.id);
      if (
        teamId !== undefined &&
        !ownerOnTeam.has(`${teamId}:${container.ownerUserId}`)
      )
        return false;
      try {
        await requireStandingWorkspace(container, prisma);
        return true;
      } catch (error) {
        if (error instanceof LiveShareError) return false;
        throw error;
      }
    }),
  );
  return containers.filter((_, index) => standing[index]);
}

async function reachLiveShareAudience(
  container: LiveContainer,
  userId: number,
  email: string,
): Promise<void> {
  const { organizationId } = container;
  if (organizationId === null) return;
  const reach = prisma.$transaction(async (tx) => {
    await lockLiveShareOwner(tx, container.ownerUserId);
    try {
      await requireStandingWorkspace(container, tx);
    } catch (error) {
      if (error instanceof LiveShareError) return false;
      throw error;
    }
    const audience = await audienceOf(container.id, tx);
    if (audience === null) return false;
    if (!(await isMember(organizationId, userId, tx))) return false;
    if (
      audience.scope === 'TEAM' &&
      (audience.teamId === null ||
        !(await onTeam(audience.teamId, userId, tx)) ||
        !(await onTeam(audience.teamId, container.ownerUserId, tx)))
    ) {
      return false;
    }
    const existing = await tx.sharedContainerGrant.findFirst({
      where: { containerId: container.id, recipientUserId: userId },
      select: { id: true },
    });
    if (existing !== null) return false;
    await tx.sharedContainerGrant.create({
      data: {
        containerId: container.id,
        audience: audience.scope,
        organizationId,
        teamId: audience.scope === 'TEAM' ? audience.teamId : null,
        viaAudience: true,
        recipientUserId: userId,
        recipientEmail: email,
        capabilities: ['VIEW'],
      },
      select: { id: true },
    });
    return true;
  });
  await reach.catch((error: unknown) => {
    if (isUniqueViolation(error)) return false;
    throw error;
  });
}
