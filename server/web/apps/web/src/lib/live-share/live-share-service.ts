import 'server-only';
import {
  LIVE_SHARE_LIST_DEFAULT_LIMIT,
  LIVE_SHARE_MAX_VIEWERS,
  LIVE_SHARE_TOUCH_MIN_INTERVAL_MS,
  type LiveShare,
  type LiveShareCreateParams,
  type LiveShareKind,
  type LiveShareSharedWithMe,
  type LiveShareSharedWithMeResult,
  LIVE_SHARE_READ_FEATURES,
  liveShareReadAsks,
  type LiveSharePersonProfile,
  type LiveShareViewer,
  type LiveShareViewerListParams,
  type LiveShareViewerListResult,
} from '@canopy/protocol/canopy-core/core/liveShare/operations';
import { getObjectStore } from '@/lib/object-storage';
import {
  AVATAR_OBJECT_PREFIX,
  isOwnAvatarPath,
} from '@/lib/uploads/gcs-config';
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
import { nudgeLiveShareSharedWithMe } from './live-share-realtime';
import {
  liveShareWorkspaceStands,
  resolveLiveShareWorkspaceOwner,
} from './live-share-workspace-owner';

export { LIVE_SHARE_CONTAINER_TYPES };

/**
 * Live share grants (CAN-10166) on the kept shared-container tables. A live
 * container names its owner's host relay device and the entry's host-local
 * id; its grants and pending email invites are the people who may watch it.
 *
 * Enumeration safety (CAN-10118, D20): whatever an email resolves to (an
 * organization member, another account, a guest or service account, or
 * nobody), the owner gets the same answer and sees the same row. Only a
 * verified email on an active, registered, non-service account ever becomes
 * a grant; anything else stays a pending invite that nothing can claim.
 */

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

/** New email recipients one owner may add per hour, as organization invites. */
export const LIVE_SHARE_INVITE_RATE_LIMIT = 50;
export const LIVE_SHARE_INVITE_RATE_WINDOW_MS = 60 * 60 * 1000;
/**
 * An address gets at most one invitation email per owner in this window,
 * however often it is removed and added again.
 */
export const LIVE_SHARE_INVITE_EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export type LiveShareErrorKind =
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'viewer_limit'
  | 'outside_sharing_disabled'
  | 'rate_limited'
  | 'workspace_unverified'
  | 'organization_changed'
  /** Something the add needs couldn't be read; the same request may work. */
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

/**
 * Serializes with a change to the organization's settings: its write holds
 * the organization row FOR UPDATE, so this waits for it and then reads the
 * committed setting (or the settings write waits for this transaction and
 * sweeps after it commits).
 */
async function lockOrganizationSettings(
  tx: Db,
  organizationId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM organizations WHERE id = ${organizationId} FOR SHARE`;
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

/** The caller's own live container, or not_found. */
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

/**
 * The organization the owner's workspace belongs to, from their project
 * binding (CAN-10118, D28), or null for a personal workspace. Never from the
 * desktop. Unverified ownership refuses, so nothing is shared.
 */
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

/**
 * Refuses a share whose workspace no longer belongs to the share's
 * organization (or to none), as `share.create` would (CAN-10177). A share
 * from before workspaces were recorded never stands.
 */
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

/**
 * Creates the share for one entry on one of the owner's computers, or
 * returns it. The organization is derived from the entry's workspace; the
 * kind, workspace and organization are fixed when the share is first
 * created, and a later call may only rename it. A share whose workspace now
 * belongs elsewhere is refused until its owner ends it and shares again.
 */
export async function createLiveShare(
  owner: { id: number },
  params: LiveShareCreateParams,
): Promise<LiveShare> {
  // Derived before the row is written, outside any lock: a binding that
  // changes in between is caught by the recheck at every mint.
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
      // A concurrent create for the same entry won.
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
    // A share from before workspaces were recorded gets its workspace once,
    // now that the derived organization matches it. Only a null workspace is
    // written, so a concurrent call naming another workspace can't win twice.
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

/**
 * Drops revocations past their retention. The relay's pull does this too;
 * running it beside removals keeps the table bounded while the relay's
 * live-share switch is off and nothing pulls.
 *
 * Retention is measured on database time, the clock that stamps each
 * revocation and that the relay's pull reads (CAN-10213). This server's own
 * clock may run ahead of it, and would then drop rows the relay has yet to
 * list.
 */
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

/**
 * The owner's computer saw activity in a shared entry (CAN-10740): record
 * the web's own time, so the share's viewers can mark it unread. At most one
 * write per share every LIVE_SHARE_TOUCH_MIN_INTERVAL_MS whatever the owner
 * sends, with a raw update that leaves updated_at alone. Only the owner's own
 * live share; anything else reads as not_found.
 */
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

/** Ends a share: its grants and invites go with it, each grant revoked. */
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
  // Read before the cascade takes them: these people's lists drop it. A
  // grant added meanwhile misses its nudge; the viewer's poll covers it.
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
  }[];
  invites: { externalId: string; normalizedEmail: string; createdAt: Date }[];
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
      },
    }),
    db.sharedContainerPendingInvite.findMany({
      where: { containerId },
      select: { externalId: true, normalizedEmail: true, createdAt: true },
    }),
  ]);
  return { grants, invites };
}

function viewersOf(rows: ViewerRows): LiveShareViewer[] {
  return [
    // Every live grant is created from an email the owner entered.
    ...rows.grants.flatMap((grant) =>
      grant.recipientEmail === null
        ? []
        : [
            {
              viewerId: grant.externalId,
              email: grant.recipientEmail,
              addedAt: grant.createdAt.toISOString(),
            },
          ],
    ),
    ...rows.invites.map((invite) => ({
      viewerId: invite.externalId,
      email: invite.normalizedEmail,
      addedAt: invite.createdAt.toISOString(),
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
  const viewers = viewersOf(rows);
  if (!liveShareReadAsks(params, LIVE_SHARE_READ_FEATURES.identity))
    return { viewers, maxViewers: LIVE_SHARE_MAX_VIEWERS };
  const profiles = await acceptedProfiles(container.organizationId, rows);
  return {
    viewers: viewers.map((viewer) => {
      const profile = profiles.get(viewer.viewerId);
      return profile === undefined ? viewer : { ...viewer, profile };
    }),
    maxViewers: LIVE_SHARE_MAX_VIEWERS,
  };
}

/**
 * The web's account avatars (CAN-10562): the URL prefix every account's
 * uploaded avatar is served under, and whether an image is one account's
 * own. Null when no public store is configured, so nobody's avatar goes out.
 */
async function accountAvatars(): Promise<{
  readonly prefix: string;
  readonly isOwnAvatar: (url: string, userExternalId: string) => boolean;
} | null> {
  try {
    const store = await getObjectStore('public');
    const sample = store.publicUrl(`${AVATAR_OBJECT_PREFIX}/x`);
    // A store whose URLs don't end in the key (a query string, say) would
    // give a prefix viewers can't check against: then nobody's avatar goes
    // out.
    if (!sample.endsWith(`${AVATAR_OBJECT_PREFIX}/x`)) return null;
    const prefix = sample.slice(0, -1);
    return {
      prefix,
      isOwnAvatar: (url, userExternalId): boolean => {
        if (!url.startsWith(prefix)) return false;
        const key = store.keyFromPublicUrl(url);
        return key !== null && isOwnAvatarPath(key, userExternalId);
      },
    };
  } catch (error) {
    log.warn('Live share account avatars unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/** Where account avatars are served, for a viewer's identity read. */
export async function liveShareAccountAvatarUrlPrefix(): Promise<
  string | null
> {
  return (await accountAvatars())?.prefix ?? null;
}

/**
 * A display name as other people may see it: control characters and
 * bidirectional overrides removed, so a name can't rearrange what sits
 * beside it (the email, the External badge), then trimmed and capped.
 */
function displayName(name: string): string {
  return name
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      '',
    )
    .trim()
    .slice(0, 256);
}

/**
 * Each accepted grant's profile (CAN-10562), by viewer id: only grants whose
 * person has opened the share (`acceptedAt`), never a pending invite or a
 * grant not opened yet, so the owner can't learn from an add that an email
 * has an account. External means outside the share's organization, as
 * membership says now; a personal share marks nobody. The avatar goes out
 * only when it is the account's own upload in the web's avatar store, never
 * a sign-in provider's URL.
 */
async function acceptedProfiles(
  organizationId: number | null,
  rows: ViewerRows,
): Promise<Map<string, LiveSharePersonProfile>> {
  const accepted = rows.grants.filter(
    (grant) => grant.acceptedAt !== null && grant.recipientEmail !== null,
  );
  if (accepted.length === 0) return new Map();
  const userIds = [...new Set(accepted.map((grant) => grant.recipientUserId))];
  const [users, memberships, avatars] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, externalId: true, name: true, image: true },
    }),
    organizationId === null
      ? Promise.resolve([])
      : // personal-org-memberships: authorization -- Only the share's owning organization, which is never Personal; membership decides whether a person is outside it.
        prisma.organizationUser.findMany({
          where: { organizationId, userId: { in: userIds } },
          select: { userId: true },
        }),
    accountAvatars(),
  ]);
  const userById = new Map(users.map((user) => [user.id, user]));
  const members = new Set(memberships.map((row) => row.userId));
  const profiles = new Map<string, LiveSharePersonProfile>();
  for (const grant of accepted) {
    const user = userById.get(grant.recipientUserId);
    if (!user) continue;
    const name = displayName(user.name);
    const image =
      user.image !== null && avatars?.isOwnAvatar(user.image, user.externalId)
        ? user.image
        : undefined;
    profiles.set(grant.externalId, {
      ...(name !== '' && { name }),
      ...(image !== undefined && image.length <= 2048 && { image }),
      external: organizationId !== null && !members.has(grant.recipientUserId),
    });
  }
  return profiles;
}

async function allowsOutsideSharing(
  organizationId: number,
  db: Pick<Db, 'organizationConfig'> = prisma,
): Promise<boolean> {
  const config = await db.organizationConfig.findUnique({
    where: { organizationId },
    select: { allowExternalLiveSharing: true },
  });
  // No config row means the defaults, and the default is on (D21).
  return config?.allowExternalLiveSharing ?? true;
}

async function isMember(
  organizationId: number,
  userId: number,
  db: Pick<Db, 'organizationUser'> = prisma,
): Promise<boolean> {
  const membership = await db.organizationUser.findFirst({
    where: { organizationId, userId },
    select: { userId: true },
  });
  return membership !== null;
}

/**
 * The account an entered email may become a grant for: an account, none, or
 * unknown because the lookup failed (CAN-10741).
 */
type RecipientLookup =
  | { readonly kind: 'account'; readonly id: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed' };

async function lookUpRecipient(email: string): Promise<RecipientLookup> {
  try {
    const user = await findActiveUserByVerifiedEmail(email);
    if (user === null) return { kind: 'none' };
    const account = await prisma.user.findUnique({
      where: { id: user.id },
      select: { isServiceAccount: true },
    });
    return account === null || account.isServiceAccount
      ? { kind: 'none' }
      : { kind: 'account', id: user.id };
  } catch (error: unknown) {
    // Error, not warning: a lookup that keeps failing quietly sends every
    // invitee the onboarding email.
    log.error('Live share recipient lookup failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { kind: 'failed' };
  }
}

async function ownerEmails(ownerUserId: number): Promise<Set<string>> {
  const owner = await prisma.user.findUnique({
    where: { id: ownerUserId },
    select: {
      email: true,
      name: true,
      verifiedEmails: { select: { email: true } },
    },
  });
  return new Set(
    [owner?.email, ...(owner?.verifiedEmails ?? []).map(({ email }) => email)]
      .map(normalizeEmailAddress)
      .filter((email): email is string => email !== null),
  );
}

export interface AddViewerOptions {
  now?: () => Date;
}

/**
 * Adds a person by email. Already on the share: returns them unchanged. A
 * new person gets a grant at once when the email is verified on a grantable
 * account, otherwise a pending invite; either way an email goes out and the
 * owner sees the same row.
 */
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
    // Adding someone already on the share again brings it back to a list
    // they removed it from (CAN-10738); the owner's answer is the same.
    await restoreDismissedGrant(container.id, existing.viewerId, shareId);
    return existing;
  }

  const lookup = await lookUpRecipient(email);
  // A failed lookup reads as no account (CAN-10741): a pending invite and
  // the onboarding email, which the account claims at its next list. A share
  // only members may join can't tell a member from an outsider without the
  // lookup, so it fails retryably instead of refusing a possible member.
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
  // Members of the owning organization are inside it; everyone else, and
  // every address that matches no account, is outside.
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
    // One owner's adds run one at a time, across all their shares, so the
    // viewer limit, the hourly limit and the email cooldown count each other.
    // Binding rechecks take the same lock, so the workspace read here is
    // current: a change committed before it refuses the add, and one after
    // it queues a recheck that revokes this person too.
    await lockLiveShareOwner(tx, owner.id);
    await requireStandingWorkspace(container, tx);
    await tx.sharedContainer.update({
      where: { id: container.id },
      data: { updatedAt: now },
      select: { id: true },
    });
    // Membership and the setting are read again here, under the settings
    // lock, so the audience is current and an add can't land after the
    // setting was turned off.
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
    if (rows.grants.length + rows.invites.length >= LIVE_SHARE_MAX_VIEWERS) {
      throw new LiveShareError(
        'viewer_limit',
        `A share can have at most ${LIVE_SHARE_MAX_VIEWERS} people.`,
      );
    }
    // Attempts are append-only, so removing people or ending a share never
    // frees room. Every entered email counts, whatever it became, so the
    // limit reveals nothing about who has an account.
    const cooldownStart = new Date(
      now.getTime() - LIVE_SHARE_INVITE_EMAIL_COOLDOWN_MS,
    );
    await tx.liveShareInviteAttempt.deleteMany({
      where: { ownerUserId: owner.id, createdAt: { lt: cooldownStart } },
    });
    const recent = await tx.liveShareInviteAttempt.count({
      where: {
        ownerUserId: owner.id,
        createdAt: {
          gte: new Date(now.getTime() - LIVE_SHARE_INVITE_RATE_WINDOW_MS),
        },
      },
    });
    if (recent >= LIVE_SHARE_INVITE_RATE_LIMIT) {
      throw new LiveShareError(
        'rate_limited',
        'Too many people added in the last hour. Try again later.',
      );
    }
    const emailedRecently =
      (await tx.liveShareInviteAttempt.count({
        where: { ownerUserId: owner.id, normalizedEmail: email },
      })) > 0;
    await tx.liveShareInviteAttempt.create({
      data: { ownerUserId: owner.id, normalizedEmail: email, createdAt: now },
      select: { id: true },
    });
    // One grant per account per share. Another email of a person already on
    // it stays an unclaimable invite, so the owner can't tell the two apart.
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

  // The person's desktops show the new share within seconds (CAN-10738).
  if (added.grantedUserId !== undefined)
    await nudgeLiveShareSharedWithMe([added.grantedUserId], shareId);
  if (added.created && !added.emailedRecently) {
    // The share stands even when the email can't go out.
    await sendLiveShareInviteEmail({
      email,
      viewerId: added.viewer.viewerId,
      title: container.title,
      // The template needs a name; an account with none reads as its email.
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

/**
 * Clears a grant's dismissal (CAN-10738), with a raw update that leaves
 * updated_at alone, and tells its holder's desktops. A grant not dismissed,
 * or an invite, changes nothing. Outside the add's lock on purpose: it only
 * clears a list-only flag on a row the owner already saw on their share, and
 * a removal racing it deletes the row, so the update matches nothing.
 */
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

async function organizationName(
  organizationId: number | null,
): Promise<string | null> {
  if (organizationId === null) return null;
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { name: true },
  });
  return organization?.name ?? null;
}

/** Removes a person or their pending invite; the grant is revoked at once. */
export async function removeLiveShareViewer(
  owner: { id: number },
  shareId: string,
  viewerId: string,
): Promise<{ removed: boolean }> {
  const container = await ownedContainer(owner.id, shareId);
  // Whose list drops it. A concurrent removal can make this stale; the
  // nudge only asks for a read, and the viewer's poll covers a missed one.
  const holder = await prisma.sharedContainerGrant.findFirst({
    where: { containerId: container.id, externalId: viewerId },
    select: { recipientUserId: true },
  });
  const grants = await prisma.sharedContainerGrant.deleteMany({
    where: { containerId: container.id, externalId: viewerId },
  });
  const invites = await prisma.sharedContainerPendingInvite.deleteMany({
    where: { containerId: container.id, externalId: viewerId },
  });
  await pruneLiveShareRevocations();
  if (grants.count > 0 && holder !== null)
    await nudgeLiveShareSharedWithMe([holder.recipientUserId], shareId);
  return { removed: grants.count + invites.count > 0 };
}

// ---------------------------------------------------------------------------
// Viewers
// ---------------------------------------------------------------------------

async function verifiedEmailsOf(userId: number): Promise<string[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailVerified: true,
      status: true,
      isAnonymous: true,
      isServiceAccount: true,
      verifiedEmails: { select: { email: true } },
    },
  });
  if (
    !user ||
    user.status !== 'ACTIVE' ||
    user.isAnonymous ||
    user.isServiceAccount
  ) {
    return [];
  }
  return [
    ...new Set(
      [
        ...(user.emailVerified ? [user.email] : []),
        ...user.verifiedEmails.map(({ email }) => email),
      ]
        .map(normalizeEmailAddress)
        .filter((email): email is string => email !== null),
    ),
  ];
}

/**
 * Turns pending live-share invites into grants for every address this
 * active, registered account has verified. An unverified address never
 * claims, so registering someone else's address gets nothing. The grant
 * keeps the invite's id, so the owner's row doesn't change.
 */
export async function claimPendingLiveShareInvites(
  userId: number,
): Promise<number> {
  const emails = await verifiedEmailsOf(userId);
  if (emails.length === 0) return 0;
  // Live invites only, and none on a share this account already holds a
  // grant on: those stay invites (below), and re-checking them under the
  // owner's lock on every list would serialize the owner's adds for nothing.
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
    // Another account may hold the same verified address; never guess.
    const emailOwner = await findActiveUserByVerifiedEmail(
      invite.normalizedEmail,
    );
    if (emailOwner?.id !== userId) continue;
    const claim = prisma.$transaction(async (tx) => {
      // The owner's adds and this account's other claims to the share run
      // one at a time with this one, and the setting is read under its lock.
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
      // Already on the share through another address: the invite stays, so
      // the owner can't tell the two addresses belong to one person.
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
    // A grant for this account appearing at the same moment leaves the
    // invite in place, as an existing grant does; the rest still claim.
    const done = await claim.catch((error: unknown) => {
      if (isUniqueViolation(error)) return false;
      throw error;
    });
    if (done) claimed += 1;
  }
  return claimed;
}

/** Sign-in hook: the lazy claim in the shared-with-me list is the recovery path. */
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

/**
 * The caller opened a share they hold a grant on (CAN-10562): the grant is
 * accepted from now on, so its person's profile reaches the owner and other
 * viewers. Only the grant's own holder can accept it, only while it stands,
 * and once; written with a raw update that leaves updated_at alone. Anything
 * else reads as not_found.
 */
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
      id: true,
      externalId: true,
      audience: true,
      recipientUserId: true,
      createdAt: true,
      acceptedAt: true,
      container: { select: CONTAINER_SELECT },
    },
  });
  if (
    !grant ||
    grant.container.ownerUserId === user.id ||
    !(await liveGrantStands(grant))
  )
    throw notFound();
  if (grant.acceptedAt !== null) return { accepted: false };
  const updated = await prisma.$executeRaw`
    UPDATE "shared_container_grants"
    SET "accepted_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "id" = ${grant.id} AND "accepted_at" IS NULL`;
  return { accepted: updated > 0 };
}

/**
 * The caller removes a share from their own "Shared with you" list
 * (CAN-10738). Only the grant's own holder can, on a live-share grant;
 * anything else reads as not_found. Whether the grant still stands doesn't
 * matter here: this only narrows the caller's own list, which leaves out a
 * grant that no longer stands anyway. The grant itself stands, so the
 * owner's view is unchanged and tells them nothing; the owner adding this
 * person again clears it. Written with a raw update that leaves updated_at
 * alone. The caller's other desktops drop the row too.
 */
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
  audience: 'ORGANIZATION' | 'DIRECT';
  recipientUserId: number;
  createdAt: Date;
  container: LiveContainer;
}

/**
 * Whether a live grant still stands beyond its row, checked at every mint:
 * the owner is an active, registered account; the share's workspace still
 * belongs to the share's organization (or to none), as its owner's project
 * binding says now (D28); an `ORGANIZATION` grant's holder is still a member
 * (the membership cascade deletes the row too); and a grant to someone
 * outside the owning organization is allowed by its setting. A share from
 * before workspaces were recorded never stands.
 */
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

/** The live shares the caller can watch now, newest first. */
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
  // Shares this person holds whose workspace binding changed are rechecked
  // first, so the list drops one that no longer stands. A recheck that is
  // backed off (CAN-10197) leaves its share listed until it is due again.
  await processLiveShareBindingRechecks({ viewerUserId: user.id });
  const page = await prisma.sharedContainerGrant.findMany({
    where: {
      recipientUserId: user.id,
      // Removed from this list by its holder (CAN-10738).
      dismissedAt: null,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
      ...(before === null ? {} : { id: { lt: before } }),
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      externalId: true,
      audience: true,
      recipientUserId: true,
      createdAt: true,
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
  const shares = await sharedWithMeRows(user.id, rows, withActivity);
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

/**
 * One page's rows, in four batched reads whatever its size: the owners,
 * their organizations, those organizations' settings and the caller's own
 * memberships in them. A grant that no longer stands (as `liveGrantStands`
 * decides) is left out, not reported.
 */
interface SharedWithMeGrantRow extends LiveGrantRow {
  acceptedAt: Date | null;
  container: LiveContainer & { activityAt: Date | null };
}

async function sharedWithMeRows(
  viewerUserId: number,
  rows: readonly SharedWithMeGrantRow[],
  withActivity: boolean,
): Promise<LiveShareSharedWithMe[]> {
  if (rows.length === 0) return [];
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
      // A share from before workspaces were recorded can't be opened.
      container.hostWorkspaceId === null ||
      !owner ||
      owner.status !== 'ACTIVE' ||
      owner.isAnonymous
    ) {
      return [];
    }
    const organizationId = container.organizationId;
    if (
      organizationId !== null &&
      row.audience === 'DIRECT' &&
      !memberOf.has(organizationId) &&
      // No config row means the defaults, and the default is on (D21).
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
        // Only to a read that asked (CAN-10740): an earlier desktop's
        // strict schema would refuse the whole list.
        ...(withActivity && {
          activityAt: container.activityAt?.toISOString() ?? null,
          opened: row.acceptedAt !== null,
        }),
      },
    ];
  });
}
