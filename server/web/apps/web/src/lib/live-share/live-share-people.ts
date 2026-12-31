import 'server-only';
import type { LiveSharePersonProfile } from '@canopy/protocol/canopy-core/core/liveShare/operations';
import { getObjectStore } from '@/lib/object-storage';
import {
  AVATAR_OBJECT_PREFIX,
  isOwnAvatarPath,
} from '@/lib/uploads/gcs-config';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { findActiveUserByVerifiedEmail } from '@/lib/verified-email-user';
import type { InviteAttemptSurface, Prisma } from '../../../generated/client';

const log = loggerFor('live-share');

type Db = Prisma.TransactionClient;

export const LIVE_SHARE_INVITE_RATE_LIMIT = 50;
export const LIVE_SHARE_INVITE_RATE_WINDOW_MS = 60 * 60 * 1000;
export const LIVE_SHARE_INVITE_EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export async function lockOrganizationSettings(
  tx: Pick<Db, '$executeRaw'>,
  organizationId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM organizations WHERE id = ${organizationId} FOR SHARE`;
}

export async function isOrganizationMember(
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

export async function organizationNameOf(
  organizationId: number | null,
): Promise<string | null> {
  if (organizationId === null) return null;
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { name: true },
  });
  return organization?.name ?? null;
}

export type RecipientLookup =
  | { readonly kind: 'account'; readonly id: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed' };

export async function lookUpRecipient(email: string): Promise<RecipientLookup> {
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
    log.error('Live share recipient lookup failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { kind: 'failed' };
  }
}

export async function sharerEmails(userId: number): Promise<Set<string>> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      verifiedEmails: { select: { email: true } },
    },
  });
  return new Set(
    [user?.email, ...(user?.verifiedEmails ?? []).map(({ email }) => email)]
      .map(normalizeEmailAddress)
      .filter((email): email is string => email !== null),
  );
}

export async function verifiedEmailsOf(userId: number): Promise<string[]> {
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

async function accountAvatars(): Promise<{
  readonly prefix: string;
  readonly isOwnAvatar: (url: string, userExternalId: string) => boolean;
} | null> {
  try {
    const store = await getObjectStore('public');
    const sample = store.publicUrl(`${AVATAR_OBJECT_PREFIX}/x`);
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

export async function liveShareAccountAvatarUrlPrefix(): Promise<
  string | null
> {
  return (await accountAvatars())?.prefix ?? null;
}

function displayName(name: string): string {
  return name
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      '',
    )
    .trim()
    .slice(0, 256);
}

export interface ProfileGrant {
  readonly externalId: string;
  readonly recipientUserId: number;
  readonly acceptedAt: Date | null;
}

export async function acceptedProfiles(
  organizationId: number | null,
  grants: readonly ProfileGrant[],
): Promise<Map<string, LiveSharePersonProfile>> {
  const accepted = grants.filter((grant) => grant.acceptedAt !== null);
  if (accepted.length === 0) return new Map();
  const userIds = [...new Set(accepted.map((grant) => grant.recipientUserId))];
  const [users, memberships] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, externalId: true, name: true, image: true },
    }),
    organizationId === null
      ? Promise.resolve([])
      : // personal-org-memberships: authorization -- Only the owning or governing organization, which is never Personal; membership decides whether a person is outside it.
        prisma.organizationUser.findMany({
          where: { organizationId, userId: { in: userIds } },
          select: { userId: true },
        }),
  ]);
  const avatars = users.some((user) => typeof user.image === 'string')
    ? await accountAvatars()
    : null;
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

export async function spendInviteAttempt(
  tx: Pick<Db, 'liveShareInviteAttempt'>,
  input: {
    readonly inviterUserId: number;
    readonly email: string;
    readonly surface: InviteAttemptSurface;
    readonly subjectId?: string;
    readonly now: Date;
  },
): Promise<
  | { readonly ok: false }
  | { readonly ok: true; emailedRecently: boolean; attemptId: number }
> {
  const { inviterUserId, email, surface, subjectId, now } = input;
  const subject = subjectId === undefined ? {} : { subjectId };
  const cooldownStart = new Date(
    now.getTime() - LIVE_SHARE_INVITE_EMAIL_COOLDOWN_MS,
  );
  await tx.liveShareInviteAttempt.deleteMany({
    where: { ownerUserId: inviterUserId, createdAt: { lt: cooldownStart } },
  });
  const recent = await tx.liveShareInviteAttempt.count({
    where: {
      ownerUserId: inviterUserId,
      createdAt: {
        gte: new Date(now.getTime() - LIVE_SHARE_INVITE_RATE_WINDOW_MS),
      },
    },
  });
  if (recent >= LIVE_SHARE_INVITE_RATE_LIMIT) return { ok: false };
  const emailedRecently =
    (await tx.liveShareInviteAttempt.count({
      where: {
        ownerUserId: inviterUserId,
        normalizedEmail: email,
        surface,
        ...subject,
      },
    })) > 0;
  const { id } = await tx.liveShareInviteAttempt.create({
    data: {
      ownerUserId: inviterUserId,
      normalizedEmail: email,
      surface,
      ...subject,
      createdAt: now,
    },
    select: { id: true },
  });
  return { ok: true, emailedRecently, attemptId: id };
}

export async function returnInviteAttempt(
  tx: Pick<Db, 'liveShareInviteAttempt'>,
  attemptId: number,
): Promise<void> {
  await tx.liveShareInviteAttempt.deleteMany({ where: { id: attemptId } });
}
