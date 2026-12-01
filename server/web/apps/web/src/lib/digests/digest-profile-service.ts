import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import type {
  DigestArchiveItem,
  DigestProfileAudience,
  DigestProfileFeatureResponse,
  DigestReportData,
} from './digest-profile-contracts';
import {
  listFeaturedUserDigests,
  listUserDigests,
  serializeFeaturedDigest,
} from './digest-read-service';

export class DigestProfileError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function requireUuid(value: string): string {
  if (!isUuid(value)) throw new DigestProfileError(404, 'Digest not found');
  return value;
}

function notFound(): never {
  throw new DigestProfileError(404, 'Digest not found');
}

function isForeignKeyFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2003'
  );
}

async function requireOwnedReadyDigest(
  ownerUserId: number,
  digestExternalId: string,
  db: Pick<Prisma.TransactionClient, 'digest'> = prisma,
): Promise<{ id: number }> {
  const digest = await db.digest.findFirst({
    where: {
      externalId: requireUuid(digestExternalId),
      userId: ownerUserId,
      subjectType: 'USER',
      status: 'READY',
    },
    select: { id: true },
  });
  return digest ?? notFound();
}

async function requireOwnerMembership(
  ownerUserId: number,
  organizationExternalId: string,
  db: Pick<Prisma.TransactionClient, 'organizationUser'> = prisma,
): Promise<{ organizationId: number; userId: number }> {
  const membership = await db.organizationUser.findFirst({
    where: {
      userId: ownerUserId,
      organization: {
        externalId: requireUuid(organizationExternalId),
        deletedAt: null,
        personalOwnerUserId: null,
      },
    },
    select: { organizationId: true, userId: true },
  });
  return membership ?? notFound();
}

async function requireSubjectMembership(
  organizationExternalId: string,
  memberExternalId: string,
): Promise<{ organizationId: number; userId: number }> {
  const membership = await prisma.organizationUser.findFirst({
    where: {
      organization: {
        externalId: requireUuid(organizationExternalId),
        deletedAt: null,
        personalOwnerUserId: null,
      },
      user: {
        externalId: requireUuid(memberExternalId),
        status: 'ACTIVE',
      },
    },
    select: { organizationId: true, userId: true },
  });
  return membership ?? notFound();
}

async function requireSharedMembership(input: {
  viewerUserId: number;
  organizationExternalId: string;
  memberExternalId: string;
}): Promise<{ organizationId: number; memberUserId: number }> {
  const subject = await requireSubjectMembership(
    input.organizationExternalId,
    input.memberExternalId,
  );
  if (subject.userId !== input.viewerUserId) {
    const viewer = await prisma.organizationUser.findFirst({
      where: {
        organizationId: subject.organizationId,
        userId: input.viewerUserId,
      },
      select: { userId: true },
    });
    if (!viewer) notFound();
  }
  return {
    organizationId: subject.organizationId,
    memberUserId: subject.userId,
  };
}

export async function listDigestProfileAudiences(
  ownerUserId: number,
  digestExternalId: string,
): Promise<DigestProfileAudience[]> {
  const digest = await requireOwnedReadyDigest(ownerUserId, digestExternalId);
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(ownerUserId),
    select: {
      organizationId: true,
      organization: { select: { externalId: true, name: true } },
    },
  });
  const features = await prisma.organizationMemberDigestFeature.findMany({
    where: { userId: ownerUserId, digestId: digest.id },
    select: { organizationId: true },
  });
  const featuredOrganizationIds = new Set(
    features.map((feature) => feature.organizationId),
  );

  return memberships
    .map((membership) => ({
      organizationId: membership.organization.externalId,
      organizationName: membership.organization.name,
      featured: featuredOrganizationIds.has(membership.organizationId),
      // compat: the protocol still requires `lapsed`; no org lapses.
      lapsed: false,
    }))
    .sort((left, right) =>
      left.organizationName.localeCompare(right.organizationName),
    );
}

export async function setDigestProfileFeature(input: {
  ownerUserId: number;
  digestExternalId: string;
  organizationExternalId: string;
  featured: boolean;
}): Promise<DigestProfileFeatureResponse> {
  const digestExternalId = requireUuid(input.digestExternalId);
  const organizationExternalId = requireUuid(input.organizationExternalId);

  try {
    await prisma.$transaction(async (tx) => {
      // Keep the ownership, READY-state, and current-membership checks in the
      // same transaction as the grant write. The join table cannot encode the
      // digest-owner invariant itself, so splitting these reads from the write
      // would let a stale authorization decision authorize a later insert.
      const digest = await requireOwnedReadyDigest(
        input.ownerUserId,
        digestExternalId,
        tx,
      );
      const membership = await requireOwnerMembership(
        input.ownerUserId,
        organizationExternalId,
        tx,
      );
      const key = {
        organizationId: membership.organizationId,
        userId: input.ownerUserId,
        digestId: digest.id,
      };
      if (input.featured) {
        await tx.organizationMemberDigestFeature.createMany({
          data: key,
          skipDuplicates: true,
        });
      } else {
        await tx.organizationMemberDigestFeature.deleteMany({ where: key });
      }
    });
  } catch (error) {
    // Membership or digest deletion can race the initial authorization reads.
    if (isForeignKeyFailure(error)) notFound();
    throw error;
  }
  return {
    organizationId: organizationExternalId,
    featured: input.featured,
  };
}

export async function listMemberProfileDigests(input: {
  viewerUserId: number;
  organizationExternalId: string;
  memberExternalId: string;
  /**
   * `'profile'` (default) — what the member-profile Digests tab lists. The
   * subject sees their COMPLETE archive on their own profile; everyone else
   * sees only what was featured for this org.
   *
   * `'featured'` — strictly what this org may open, for every viewer including
   * the subject. Required by anything that turns the list into links into
   * `/organization/:orgId/members/:userId/digests/:digestId`, because that
   * route serves featured READY digests only. Under `'profile'` the subject's
   * own non-featured and non-READY rows are included, so those links would
   * 404 — see the detail page's neighbor computation.
   */
  scope?: 'profile' | 'featured';
}): Promise<DigestArchiveItem[]> {
  requireUuid(input.organizationExternalId);
  requireUuid(input.memberExternalId);
  const access = await requireSharedMembership(input);
  if (
    (input.scope ?? 'profile') === 'profile' &&
    access.memberUserId === input.viewerUserId
  ) {
    return listUserDigests(access.memberUserId);
  }
  return listFeaturedUserDigests({
    userId: access.memberUserId,
    organizationId: access.organizationId,
  });
}

/**
 * Tab-visibility probe: does this subject feature anything for this org?
 */
export async function hasFeaturedMemberDigests(input: {
  organizationExternalId: string;
  memberExternalId: string;
}): Promise<boolean> {
  requireUuid(input.organizationExternalId);
  requireUuid(input.memberExternalId);
  const subject = await requireSubjectMembership(
    input.organizationExternalId,
    input.memberExternalId,
  );
  const feature = await prisma.organizationMemberDigestFeature.findFirst({
    where: {
      organizationId: subject.organizationId,
      userId: subject.userId,
      digest: {
        userId: subject.userId,
        subjectType: 'USER',
        status: 'READY',
      },
    },
    select: { id: true },
  });
  return feature !== null;
}

export async function getFeaturedMemberDigest(input: {
  viewerUserId: number;
  organizationExternalId: string;
  memberExternalId: string;
  digestExternalId: string;
}): Promise<DigestReportData> {
  requireUuid(input.organizationExternalId);
  requireUuid(input.memberExternalId);
  const digestExternalId = requireUuid(input.digestExternalId);
  const access = await requireSharedMembership(input);
  const digest = await prisma.digest.findFirst({
    where: {
      externalId: digestExternalId,
      userId: access.memberUserId,
      subjectType: 'USER',
      status: 'READY',
      profileFeatures: {
        some: {
          organizationId: access.organizationId,
          userId: access.memberUserId,
        },
      },
    },
  });
  if (!digest) notFound();
  return serializeFeaturedDigest(digest);
}
