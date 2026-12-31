import type { Prisma } from '../../../generated/client';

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

  const doomedCollections = await tx.skillCollection.findMany({
    where: { AND: [{ id: { in: collectionIds } }, collectionWhere] },
    select: { id: true },
  });
  const doomedIds = new Set(doomedCollections.map((c) => c.id));
  const survivingIds = collectionIds.filter((id) => !doomedIds.has(id));
  if (survivingIds.length === 0) {
    return;
  }

  const remainingCounts = await tx.skillCollectionCustomSkill.groupBy({
    by: ['collectionId'],
    where: { collectionId: { in: survivingIds } },
    _count: { _all: true },
  });
  const remainingByCollection = new Map(
    remainingCounts.map((row) => [row.collectionId, row._count._all]),
  );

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
