import type { Prisma } from '../../../generated/client';

export function curatedPluginCatalogWhere(
  brandExternalId: string,
): Prisma.CuratedPluginWhereInput {
  const brandRelation = { brand: { is: { key: brandExternalId } } };
  return {
    brands: { some: brandRelation },
    OR: [
      {
        brands: {
          some: { ...brandRelation, active: true },
        },
      },
      {
        active: true,
        brands: {
          some: { ...brandRelation, active: null },
        },
      },
    ],
  };
}

export function curatedSkillCatalogWhere(
  brandExternalId: string,
): Prisma.CuratedSkillWhereInput {
  return {
    active: true,
    plugins: {
      some: { curatedPlugin: curatedPluginCatalogWhere(brandExternalId) },
    },
  };
}

export function curatedPluginProjectionCatalogWhere(): Prisma.CuratedPluginWhereInput {
  return {
    OR: [
      { brands: { some: { active: true } } },
      {
        active: true,
        brands: { some: { active: null } },
      },
    ],
  };
}
