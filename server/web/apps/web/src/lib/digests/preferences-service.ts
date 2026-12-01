import {
  DEFAULT_DIGEST_PREFERENCES,
  type DigestPreferences,
  type DigestPreferencesPatch,
} from '@canopy/protocol/digests';
import { prisma } from '@/lib/prisma';
import { canEditOrg } from '@/lib/teams/team-permissions';
import type {
  DigestCadence,
  DigestSubjectType,
} from '../../../generated/client';

// Re-exported so existing web imports keep their current source, while
// `@canopy/protocol/digests` stays the single definition shared with desktop.
export {
  DEFAULT_DIGEST_PREFERENCES,
  type DigestPreferences,
  type DigestPreferencesPatch,
};

/**
 * Split a patch into the `create` and `update` halves of an upsert.
 *
 * `create` needs concrete anchors (there is no stored row to preserve), so it
 * falls back to {@link DEFAULT_DIGEST_PREFERENCES}. `update` must contain ONLY
 * the fields the client actually sent: Prisma omits `undefined` keys from the
 * generated UPDATE, which is what lets an already-shipped desktop build PATCH
 * `{daily, weekly, monthly}` without resetting a user's chosen anchors.
 */
function upsertHalves(patch: DigestPreferencesPatch): {
  create: DigestPreferences;
  update: Partial<DigestPreferences>;
} {
  return {
    create: {
      daily: patch.daily,
      weekly: patch.weekly,
      monthly: patch.monthly,
      weeklyAnchorDay:
        patch.weeklyAnchorDay ?? DEFAULT_DIGEST_PREFERENCES.weeklyAnchorDay,
      monthlyAnchorDay:
        patch.monthlyAnchorDay ?? DEFAULT_DIGEST_PREFERENCES.monthlyAnchorDay,
    },
    update: {
      daily: patch.daily,
      weekly: patch.weekly,
      monthly: patch.monthly,
      ...(patch.weeklyAnchorDay === undefined
        ? {}
        : { weeklyAnchorDay: patch.weeklyAnchorDay }),
      ...(patch.monthlyAnchorDay === undefined
        ? {}
        : { monthlyAnchorDay: patch.monthlyAnchorDay }),
    },
  };
}

function project(row: DigestPreferences | null): DigestPreferences {
  return row
    ? {
        daily: row.daily,
        weekly: row.weekly,
        monthly: row.monthly,
        weeklyAnchorDay: row.weeklyAnchorDay,
        monthlyAnchorDay: row.monthlyAnchorDay,
      }
    : { ...DEFAULT_DIGEST_PREFERENCES };
}

export async function getUserDigestPreferences(
  userId: number,
): Promise<DigestPreferences> {
  return project(
    await prisma.digestPreference.findUnique({ where: { userId } }),
  );
}

export async function updateUserDigestPreferences(
  userId: number,
  preferences: DigestPreferencesPatch,
): Promise<DigestPreferences> {
  const { create, update } = upsertHalves(preferences);
  const row = await prisma.digestPreference.upsert({
    where: { userId },
    create: { subjectType: 'USER', userId, ...create },
    update,
  });
  return project(row);
}

export async function requireEditableOrg(
  userId: number,
  orgExternalId: string,
): Promise<number> {
  const membership = await prisma.organizationUser.findFirst({
    where: {
      userId,
      organization: {
        externalId: orgExternalId,
        deletedAt: null,
        personalOwnerUserId: null,
      },
    },
    select: { role: true, organizationId: true },
  });
  if (!membership || !canEditOrg(membership.role)) {
    throw new DigestPreferencesError(403, 'Organization admin access required');
  }
  return membership.organizationId;
}

export class DigestPreferencesError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function getOrgDigestPreferences(
  userId: number,
  orgExternalId: string,
) {
  const organizationId = await requireEditableOrg(userId, orgExternalId);
  return project(
    await prisma.digestPreference.findUnique({ where: { organizationId } }),
  );
}

export async function updateOrgDigestPreferences(
  userId: number,
  orgExternalId: string,
  preferences: DigestPreferencesPatch,
) {
  const organizationId = await requireEditableOrg(userId, orgExternalId);
  const { create, update } = upsertHalves(preferences);
  const row = await prisma.digestPreference.upsert({
    where: { organizationId },
    create: { subjectType: 'ORGANIZATION', organizationId, ...create },
    update,
  });
  return project(row);
}

export async function disableDigestCadence(input: {
  subjectType: DigestSubjectType;
  subjectExternalId: string;
  cadence: DigestCadence;
}): Promise<void> {
  let field: 'daily' | 'weekly' | 'monthly';
  switch (input.cadence) {
    case 'DAILY':
      field = 'daily';
      break;
    case 'WEEKLY':
      field = 'weekly';
      break;
    case 'MONTHLY':
      field = 'monthly';
      break;
    case 'ON_DEMAND':
      return;
  }
  // An unsubscribe link can arrive before the subject ever saved a preference.
  // The row it creates spells out the opt-in defaults rather than relying on
  // the column defaults, so turning one cadence off never turns another on.
  if (input.subjectType === 'USER') {
    const user = await prisma.user.findUnique({
      where: { externalId: input.subjectExternalId },
      select: { id: true },
    });
    if (!user) return;
    await prisma.digestPreference.upsert({
      where: { userId: user.id },
      create: {
        subjectType: 'USER',
        userId: user.id,
        ...DEFAULT_DIGEST_PREFERENCES,
        [field]: false,
      },
      update: { [field]: false },
    });
    return;
  }
  const organization = await prisma.organization.findUnique({
    where: { externalId: input.subjectExternalId },
    select: { id: true },
  });
  if (!organization) return;
  await prisma.digestPreference.upsert({
    where: { organizationId: organization.id },
    create: {
      subjectType: 'ORGANIZATION',
      organizationId: organization.id,
      ...DEFAULT_DIGEST_PREFERENCES,
      [field]: false,
    },
    update: { [field]: false },
  });
}
