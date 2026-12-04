import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

/**
 * Org-scoped member profile overrides, resolved for rendering.
 *
 * An org OWNER/ADMIN can override how a member appears *within one org only* via
 * `OrganizationUser.nameOverride` / `imageOverride`. `null` means "fall back to
 * the member's real global `User.name` / `User.image`". This module is the
 * single shared resolver so every org-context surface (feed, leaderboard,
 * pipelines, plans, collections) applies the same precedence that
 * `buildDetail` in `team-service.ts` and `persistOverride` in
 * `member-profile-override-service.ts` already use: `override ?? global`.
 *
 * The override is keyed by `(organizationId, userId)` and must never be
 * cross-applied to a row owned by a different org, or to a personal/public
 * surface with no single org context.
 */

/** Effective (override-applied) member identity for one org context. */
export interface EffectiveProfile {
  name: string | null;
  image: string | null;
}

/**
 * Core resolver: read every requested member's effective profile for one org.
 * De-dupes the id list and short-circuits (no query) on empty input. Members
 * with no `OrganizationUser` row for this org are simply absent from the map,
 * so callers keep their global value.
 *
 * The map is keyed by whichever user id the caller selected (`keyOf` returns the
 * internal id or the external id of the joined user).
 */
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

/**
 * Resolve effective profiles keyed by the members' internal user ids. Used by
 * the feed, plans, pipelines, and collections surfaces which already hold
 * internal ids.
 */
export async function resolveOrgProfileOverrides(
  organizationId: number,
  userInternalIds: readonly number[],
  db: Prisma.TransactionClient = prisma,
): Promise<Map<number, EffectiveProfile>> {
  // `resolveOrgProfileOverridesCore` already de-dupes the id list, so this
  // wrapper passes `userInternalIds` through directly without a second `Set`.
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

/**
 * Resolve effective profiles keyed by the members' external user ids. Used by
 * the Impact leaderboard whose raw rows are keyed by user external id.
 */
export async function resolveOrgProfileOverridesByExternalId(
  organizationId: number,
  userExternalIds: readonly string[],
): Promise<Map<string, EffectiveProfile>> {
  // `resolveOrgProfileOverridesCore` already de-dupes the id list, so this
  // wrapper passes `userExternalIds` through directly without a second `Set`.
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

/**
 * Pure applier: overlay a resolved override on top of a current profile. A
 * missing override (member not in the resolver map) returns `current`
 * unchanged. Name-only callers ignore `.image`.
 */
export function applyProfileOverride(
  current: EffectiveProfile,
  override: EffectiveProfile | undefined,
): EffectiveProfile {
  if (!override) {
    return current;
  }
  return { name: override.name, image: override.image };
}

/**
 * Single source of override application for mixed-ownership creator lists.
 *
 * Every org-context list surface (collections, pipelines, plans, standalone
 * shared skills) needs the same shape: take a batch of creator-bearing rows
 * that may span multiple owning orgs, group them by each row's own owning org,
 * resolve that org's per-member overrides with one query per distinct org
 * (bounded by the viewer's org count, not the row count), and overlay the
 * effective name onto each row. USER-owned / no-org rows are skipped so a
 * personal/public surface is never cross-applied.
 *
 * Callers provide three small accessors so this helper stays agnostic to each
 * service's record shape:
 * - `getOwningOrgId`: the internal org id that owns the row, or `null` when the
 *   row carries no single org context (USER-owned) and must be left untouched.
 * - `getUserId`: the internal id of the row's creator.
 * - `setName`: how to write the overridden name back onto the row (name-only;
 *   avatar overrides are applied by callers that surface an avatar).
 */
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
