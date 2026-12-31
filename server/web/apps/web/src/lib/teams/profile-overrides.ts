import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

export interface EffectiveProfile {
  name: string | null;
  image: string | null;
}

async function resolveOrgProfileOverridesCore<K extends number | string>(
  organizationId: number,
  userIds: readonly K[],
  memberWhere: (uniqueIds: K[]) => {
    organizationId: number;
    user: { id: { in: number[] } } | { externalId: { in: string[] } };
  },
  keyOf: (row: { userId: number; user: { externalId: string } }) => K,
  db: Prisma.TransactionClient = prisma,
): Promise<Map<K, EffectiveProfile>> {
  const result = new Map<K, EffectiveProfile>();
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) {
    return result;
  }

  const memberships = await db.organizationUser.findMany({
    where: memberWhere(uniqueIds),
    select: {
      userId: true,
      nameOverride: true,
      imageOverride: true,
      user: { select: { externalId: true, name: true, image: true } },
    },
  });

  for (const membership of memberships) {
    result.set(keyOf(membership), {
      name: membership.nameOverride ?? membership.user.name,
      image: membership.imageOverride ?? membership.user.image ?? null,
    });
  }

  return result;
}

export async function resolveOrgProfileOverrides(
  organizationId: number,
  userInternalIds: readonly number[],
  db: Prisma.TransactionClient = prisma,
): Promise<Map<number, EffectiveProfile>> {
  return resolveOrgProfileOverridesCore<number>(
    organizationId,
    userInternalIds,
    (uniqueIds) => ({
      organizationId,
      user: { id: { in: uniqueIds } },
    }),
    (row) => row.userId,
    db,
  );
}

export async function resolveOrgProfileOverridesByExternalId(
  organizationId: number,
  userExternalIds: readonly string[],
): Promise<Map<string, EffectiveProfile>> {
  return resolveOrgProfileOverridesCore<string>(
    organizationId,
    userExternalIds,
    (uniqueIds) => ({
      organizationId,
      user: { externalId: { in: uniqueIds } },
    }),
    (row) => row.user.externalId,
  );
}

export function applyProfileOverride(
  current: EffectiveProfile,
  override: EffectiveProfile | undefined,
): EffectiveProfile {
  if (!override) {
    return current;
  }
  return { name: override.name, image: override.image };
}

export async function applyOrgNameOverridesByOwningOrg<T>(
  records: readonly T[],
  getOwningOrgId: (record: T) => number | null,
  getUserId: (record: T) => number,
  setName: (record: T, name: string) => void,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const userIdsByOrg = new Map<number, number[]>();
  for (const record of records) {
    const orgId = getOwningOrgId(record);
    if (orgId === null) {
      continue;
    }
    const existing = userIdsByOrg.get(orgId);
    if (existing) {
      existing.push(getUserId(record));
    } else {
      userIdsByOrg.set(orgId, [getUserId(record)]);
    }
  }
  if (userIdsByOrg.size === 0) {
    return;
  }

  const overridesByOrg = new Map<number, Map<number, EffectiveProfile>>();
  await Promise.all(
    [...userIdsByOrg.entries()].map(async ([orgId, userIds]) => {
      overridesByOrg.set(
        orgId,
        await resolveOrgProfileOverrides(orgId, userIds, db),
      );
    }),
  );

  for (const record of records) {
    const orgId = getOwningOrgId(record);
    if (orgId === null) {
      continue;
    }
    const override = overridesByOrg.get(orgId)?.get(getUserId(record));
    if (override && override.name !== null) {
      setName(record, override.name);
    }
  }
}
