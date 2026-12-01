import type { Prisma } from '../../../generated/client';

/**
 * A plugin is visible for one brand when it is linked to that brand and the
 * link is explicitly active, or the link inherits an active base plugin.
 */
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

/**
 * A curated skill is in one brand's catalog while it is active and belongs to
 * at least one plugin that brand serves.
 */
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

/**
 * Projection artifacts are materialized once and reused for every brand, so
 * their qualified-reference catalog covers the union of plugins visible
 * through any brand's tri-state override.
 */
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
