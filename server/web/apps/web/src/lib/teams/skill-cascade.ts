// ---------------------------------------------------------------------------
// CAN-2220: make org-scoped deletes survive the `SkillCollectionCustomSkill`
// RESTRICT.
//
// `SkillCollectionCustomSkill.customSkillId` is `onDelete: Restrict`
// (`schema.prisma`), so deleting anything that cascades to `custom_skills`
// (today: an `OrganizationTeam`) raises P2003 as soon as ANY of those skills
// sits in ANY collection — including a stranger's, since Postgres checks
// RESTRICT immediately rather than deferring it to the end of the cascade.
//
// The fix is to clear the join rows first. Collections owned by the same thing
// being deleted disappear with it, so only FOREIGN collections need their
// denormalized `SkillCollection.customSkillCount` recomputed; leaving another
// owner's collection with a stale count is the bug this helper exists to avoid.
// ---------------------------------------------------------------------------

import type { Prisma } from '../../../generated/client';

/**
 * Detach every custom skill matched by `skillWhere` from the collections that
 * reference it, then recompute `customSkillCount` for each collection that is
 * NOT itself going away (`collectionWhere` describes the ones that are).
 *
 * Must run inside the same transaction as the delete it is clearing the way
 * for, otherwise a concurrent add re-populates the join table between the two.
 *
 * Sharing a transaction is necessary but NOT sufficient: at Postgres' default
 * READ COMMITTED, another transaction can still commit an insert between the
 * detach and the delete. Callers must therefore also run at SERIALIZABLE (or
 * take explicit locks) for the guarantee to hold — `deleteSubTeam` passes the
 * shared `SERIALIZABLE` option for exactly this reason.
 */
export async function detachCascadingCustomSkillsFromCollections(
  tx: Prisma.TransactionClient,
  skillWhere: Prisma.CustomSkillWhereInput,
  collectionWhere: Prisma.SkillCollectionWhereInput,
): Promise<void> {
  const skills = await tx.customSkill.findMany({
    where: skillWhere,
    select: { id: true },
  });
  if (skills.length === 0) {
    return;
  }
  const skillIds = skills.map((skill) => skill.id);

  const links = await tx.skillCollectionCustomSkill.findMany({
    where: { customSkillId: { in: skillIds } },
    select: { collectionId: true },
  });
  if (links.length === 0) {
    return;
  }
  const collectionIds = [...new Set(links.map((link) => link.collectionId))];

  await tx.skillCollectionCustomSkill.deleteMany({
    where: { customSkillId: { in: skillIds } },
  });

  // Only collections that outlive the cascade need a corrected count.
  //
  // Select the DOOMED collections with a positive predicate and subtract them
  // in JS, rather than asking Postgres for `NOT <collectionWhere>`. The owner
  // columns here are nullable (`SkillCollection.ownerOrganizationTeamId` is
  // `Int?`), and a negated equality is UNKNOWN — not TRUE — for a NULL row, so
  // `NOT owner_organization_team_id = $1` silently DROPS every user-owned
  // collection. Those are exactly the ones that need recomputing:
  // `sharedResourceVisibilityAtLeastAsBroad` lets a TEAM-owned skill sit in a
  // USER-owned collection, which would then keep a stale `customSkillCount`
  // forever — the bug this helper exists to prevent (CAN-2220).
  const doomedCollections = await tx.skillCollection.findMany({
    where: { AND: [{ id: { in: collectionIds } }, collectionWhere] },
    select: { id: true },
  });
  const doomedIds = new Set(doomedCollections.map((c) => c.id));
  const survivingIds = collectionIds.filter((id) => !doomedIds.has(id));
  if (survivingIds.length === 0) {
    return;
  }

  // One grouped read instead of a `count()` per collection: this runs inside a
  // SERIALIZABLE transaction, so every extra round trip widens the window the
  // isolation level exists to protect.
  const remainingCounts = await tx.skillCollectionCustomSkill.groupBy({
    by: ['collectionId'],
    where: { collectionId: { in: survivingIds } },
    _count: { _all: true },
  });
  const remainingByCollection = new Map(
    remainingCounts.map((row) => [row.collectionId, row._count._all]),
  );

  // Collections whose last link was just removed are ABSENT from the grouped
  // result, so they must fall back to 0 rather than being skipped — they are
  // the ones whose stored count is most wrong.
  const idsByRemaining = new Map<number, number[]>();
  for (const collectionId of survivingIds) {
    const remaining = remainingByCollection.get(collectionId) ?? 0;
    const bucket = idsByRemaining.get(remaining);
    if (bucket) {
      bucket.push(collectionId);
    } else {
      idsByRemaining.set(remaining, [collectionId]);
    }
  }

  for (const [remaining, ids] of idsByRemaining) {
    await tx.skillCollection.updateMany({
      where: { id: { in: ids } },
      data: { customSkillCount: remaining },
    });
  }
}
