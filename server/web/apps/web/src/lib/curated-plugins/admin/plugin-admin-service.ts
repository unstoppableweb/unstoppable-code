import { invalidateCuratedCapabilityCatalog } from '@/lib/capabilities/capability-catalog-service';
import { invalidateCuratedCatalogKeys } from '../catalog-keys-cache';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import {
  computeCuratedPluginHash,
  createCuratedPluginGlobalRefreshDeadline,
  lockCuratedPluginProjectionCatalog,
  refreshActiveCuratedPluginTreeProjections,
  recomputeCuratedPluginHashes,
} from './hash-cascade';
import {
  isUniqueConstraintError,
  PluginCatalogAdminServiceError,
} from './errors';
import type {
  CreateCuratedPluginBody,
  UpdateCuratedPluginBody,
} from './schemas';
import { Prisma } from '../../../../generated/client';
import type {
  ProfileRole,
  RecommendationScope,
} from '../../../../generated/enums';
import { toProfileRoleEnum, toProfileRoleId } from '@/lib/account/profile-role';

const logger = loggerFor('curated-plugin-catalog-admin');

/**
 * The body schema already constrains `roles` to known onboarding ids, so an
 * unmappable value here means the schema and the enum have drifted apart —
 * a bug, not bad input. Fail loudly rather than silently dropping targeting.
 */
function toProfileRoleEnumOrThrow(roleId: string): ProfileRole {
  const mapped = toProfileRoleEnum(roleId);
  if (mapped === null) {
    throw new PluginCatalogAdminServiceError(
      400,
      `Unknown onboarding role id: ${roleId}`,
    );
  }
  return mapped;
}

const ADMIN_PLUGIN_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  longDescription: true,
  tryNowPrompt: true,
  logoUrl: true,
  version: true,
  authorName: true,
  authorUrl: true,
  docsUrl: true,
  categories: true,
  popular: true,
  active: true,
  sortOrder: true,
  contentHash: true,
  recommendationScope: true,
  roles: true,
  source: true,
  sourceId: true,
  // INTERNAL USE ONLY: this select belongs exclusively to authenticated
  // admin services/routes. Never add internalNotes to a public select.
  internalNotes: true,
  brands: {
    select: {
      active: true,
      brand: { select: { key: true, name: true } },
    },
    orderBy: { brand: { key: 'asc' } },
  },
  skills: {
    select: {
      sortOrder: true,
      curatedSkill: { select: { key: true, contentHash: true, active: true } },
    },
    orderBy: { sortOrder: 'asc' },
  },
  mcpServers: {
    select: {
      sortOrder: true,
      curatedMcpServer: { select: { key: true } },
    },
    orderBy: { sortOrder: 'asc' },
  },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedPluginSelect;

type AdminPluginRow = Prisma.CuratedPluginGetPayload<{
  select: typeof ADMIN_PLUGIN_SELECT;
}>;

export interface AdminCuratedPluginView {
  key: string;
  name: string;
  shortDescription: string;
  longDescription: string | null;
  tryNowPrompt: string | null;
  logoUrl: string | null;
  version: string | null;
  authorName: string | null;
  authorUrl: string | null;
  docsUrl: string | null;
  categories: string[];
  popular: boolean;
  active: boolean;
  sortOrder: number;
  contentHash: string;
  /** Role targeting for the desktop's "Recommended for you" section. */
  recommendationScope: RecommendationScope;
  /** Onboarding role ids (kebab-case), matching what the write bodies accept. */
  roles: string[];
  source: string | null;
  sourceId: string | null;
  /** INTERNAL USE ONLY. Returned only from authenticated admin routes. */
  internalNotes: string | null;
  skills: Array<{
    key: string;
    contentHash: string;
    /**
     * Inactive skills may stay linked while they are being authored, but they
     * are excluded from the plugin's `contentHash` and from the public
     * catalog. Surfaced here so admins can see why.
     */
    active: boolean;
    sortOrder: number;
  }>;
  mcpServers: Array<{ key: string; sortOrder: number }>;
  brands: Array<{
    externalId: string;
    name: string;
    /** Null inherits the plugin's base active value. */
    active: boolean | null;
  }>;
  createdAt: string;
  updatedAt: string;
}

function toAdminView(row: AdminPluginRow): AdminCuratedPluginView {
  const { brands, skills, mcpServers, roles, ...fields } = row;
  return {
    ...fields,
    // Translated back to onboarding ids so the view is resubmittable: the
    // write schema accepts `designer`, not the `DESIGNER` enum member.
    roles: roles.map(toProfileRoleId),
    skills: skills.map((link) => ({
      key: link.curatedSkill.key,
      contentHash: link.curatedSkill.contentHash,
      active: link.curatedSkill.active,
      sortOrder: link.sortOrder,
    })),
    mcpServers: mcpServers.map((link) => ({
      key: link.curatedMcpServer.key,
      sortOrder: link.sortOrder,
    })),
    brands: brands.map((link) => ({
      externalId: link.brand.key,
      name: link.brand.name,
      active: link.active,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

interface PluginIdentifier {
  key: string;
}

interface BrandLinkInput {
  externalId: string;
  active?: boolean | null;
}

/** Accepts both the root client and an interactive-transaction client. */
type CatalogDb = Prisma.TransactionClient;

interface ResolvedSkillLink {
  id: number;
  key: string;
  contentHash: string;
  active: boolean;
}

/**
 * Serialize plugin-link changes with skill edits. A skill mutation locks its
 * row when it updates the digest/active state; taking the same row locks here
 * before inserting or replacing links prevents either transaction from
 * missing the other's not-yet-committed graph change. Sorted ids keep lock
 * ordering deterministic when a plugin bundles multiple skills.
 */
async function lockCuratedSkills(
  db: CatalogDb,
  skillIds: ReadonlyArray<number>,
): Promise<void> {
  const ids = [...new Set(skillIds)].sort((left, right) => left - right);
  if (ids.length === 0) return;
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM curated_skills WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  );
}

interface ResolvedMcpServerLink {
  id: number;
  key: string;
}

function reportMissing(label: string, missing: string[]): never {
  throw new PluginCatalogAdminServiceError(
    400,
    `Unknown ${label}${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`,
  );
}

/** Resolves skill keys to rows, preserving caller order for `sortOrder`. */
async function resolveSkillLinks(
  db: CatalogDb,
  keys: string[] | undefined,
): Promise<ResolvedSkillLink[] | undefined> {
  if (keys === undefined) return undefined;
  if (keys.length === 0) return [];
  const rows = await db.curatedSkill.findMany({
    where: { key: { in: keys } },
    select: { id: true, key: true, contentHash: true, active: true },
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const missing = keys.filter((key) => !byKey.has(key));
  if (missing.length > 0) {
    reportMissing('curated skill key', missing);
  }
  return keys.map((key) => {
    const row = byKey.get(key);
    if (!row) {
      reportMissing('curated skill key', [key]);
    }
    return row;
  });
}

/** Resolves curated MCP server keys, preserving caller order. */
async function resolveMcpServerLinks(
  db: CatalogDb,
  keys: string[] | undefined,
): Promise<ResolvedMcpServerLink[] | undefined> {
  if (keys === undefined) return undefined;
  if (keys.length === 0) return [];
  const rows = await db.curatedMcpServer.findMany({
    where: { key: { in: keys } },
    select: { id: true, key: true },
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const missing = keys.filter((key) => !byKey.has(key));
  if (missing.length > 0) {
    reportMissing('curated MCP server key', missing);
  }
  return keys.map((key) => {
    const row = byKey.get(key);
    if (!row) {
      reportMissing('curated MCP server key', [key]);
    }
    return row;
  });
}

/** Resolves brand external ids to brand row ids. */
async function resolveBrandLinks(
  db: CatalogDb,
  links: BrandLinkInput[] | undefined,
): Promise<Array<BrandLinkInput & { brandId: number }> | undefined> {
  if (links === undefined) return undefined;
  if (links.length === 0) return [];
  const brands = await db.brand.findMany({
    where: { key: { in: links.map((link) => link.externalId) } },
    select: { id: true, key: true },
  });
  const ids = new Map(brands.map((brand) => [brand.key, brand.id]));
  const missing = links
    .map((link) => link.externalId)
    .filter((externalId) => !ids.has(externalId));
  if (missing.length > 0) {
    reportMissing('brand external ID', missing);
  }
  return links.map((link) => {
    const brandId = ids.get(link.externalId);
    if (brandId === undefined) {
      reportMissing('brand external ID', [link.externalId]);
    }
    return { ...link, brandId };
  });
}

function skillCreates(
  links: ResolvedSkillLink[],
): Prisma.CuratedPluginSkillCreateWithoutCuratedPluginInput[] {
  return links.map((link, index) => ({
    sortOrder: index,
    curatedSkill: { connect: { id: link.id } },
  }));
}

function mcpServerCreates(
  links: ResolvedMcpServerLink[],
): Prisma.CuratedPluginMcpServerCreateWithoutCuratedPluginInput[] {
  return links.map((link, index) => ({
    sortOrder: index,
    curatedMcpServer: { connect: { id: link.id } },
  }));
}

function brandCreates(
  links: Array<BrandLinkInput & { brandId: number }>,
): Prisma.CuratedPluginBrandCreateWithoutCuratedPluginInput[] {
  return links.map((link) => ({
    active: link.active ?? null,
    brand: { connect: { id: link.brandId } },
  }));
}

interface ResolvedPluginLinks {
  skills: ResolvedSkillLink[] | undefined;
  mcpServers: ResolvedMcpServerLink[] | undefined;
  brands: Array<BrandLinkInput & { brandId: number }> | undefined;
}

function isRuntimeVisibleThroughAnyBrand(
  baseActive: boolean,
  brands: ResolvedPluginLinks['brands'],
): boolean {
  return (brands ?? []).some(
    (link) => link.active === true || (link.active == null && baseActive),
  );
}

async function resolvePluginLinks(
  db: CatalogDb,
  input: {
    skills?: string[];
    mcpServers?: string[];
    brands?: BrandLinkInput[];
  },
): Promise<ResolvedPluginLinks> {
  return {
    skills: await resolveSkillLinks(db, input.skills),
    mcpServers: await resolveMcpServerLinks(db, input.mcpServers),
    brands: await resolveBrandLinks(db, input.brands),
  };
}

/** Nested-create payload for whichever link sets the caller supplied. */
function linkCreateData(
  links: ResolvedPluginLinks,
): Pick<Prisma.CuratedPluginCreateInput, 'skills' | 'mcpServers' | 'brands'> {
  return {
    ...(links.skills !== undefined
      ? { skills: { create: skillCreates(links.skills) } }
      : {}),
    ...(links.mcpServers !== undefined
      ? { mcpServers: { create: mcpServerCreates(links.mcpServers) } }
      : {}),
    ...(links.brands !== undefined
      ? { brands: { create: brandCreates(links.brands) } }
      : {}),
  };
}

/**
 * Content hash for a plugin that is not persisted yet, derived from the same
 * shape the post-write recompute reads out of the database so the two paths
 * cannot disagree.
 */
function hashFromResolvedLinks(
  identity: {
    key: string;
    name: string;
    shortDescription: string;
    categories?: readonly string[];
    version?: string | null;
    authorName?: string | null;
    authorUrl?: string | null;
    logoUrl?: string | null;
    docsUrl?: string | null;
  },
  links: ResolvedPluginLinks,
): string {
  return computeCuratedPluginHash({
    key: identity.key,
    name: identity.name,
    shortDescription: identity.shortDescription,
    categories: [...(identity.categories ?? [])],
    version: identity.version ?? null,
    authorName: identity.authorName ?? null,
    authorUrl: identity.authorUrl ?? null,
    logoUrl: identity.logoUrl ?? null,
    docsUrl: identity.docsUrl ?? null,
    skills: (links.skills ?? []).map((link) => ({
      curatedSkill: {
        key: link.key,
        contentHash: link.contentHash,
        active: link.active,
      },
    })),
    mcpServers: (links.mcpServers ?? []).map((link) => ({
      curatedMcpServer: { key: link.key },
    })),
  });
}

/**
 * Brand tri-state visibility filter, byte-for-byte the curated MCP catalog's
 * `adminWhere`: a brand link's `active` overrides the plugin's base `active`,
 * and a null link inherits it.
 */
function adminWhere(options: {
  brand?: string;
  includeInactive?: boolean;
}): Prisma.CuratedPluginWhereInput {
  if (!options.brand) {
    return options.includeInactive ? {} : { active: true };
  }
  const brandRelation = { brand: { is: { key: options.brand } } };
  return {
    AND: [
      { brands: { some: brandRelation } },
      ...(options.includeInactive
        ? []
        : [
            {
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
            },
          ]),
    ],
  };
}

export async function listCuratedPluginsForAdmin(options: {
  brand?: string;
  includeInactive?: boolean;
}): Promise<AdminCuratedPluginView[]> {
  const rows = await prisma.curatedPlugin.findMany({
    where: adminWhere(options),
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    select: ADMIN_PLUGIN_SELECT,
  });
  return rows.map(toAdminView);
}

export async function getCuratedPluginForAdmin(
  identifier: PluginIdentifier,
): Promise<AdminCuratedPluginView> {
  const row = await prisma.curatedPlugin.findUnique({
    where: identifier,
    select: ADMIN_PLUGIN_SELECT,
  });
  if (!row) {
    throw new PluginCatalogAdminServiceError(404, 'Curated plugin not found');
  }
  return toAdminView(row);
}

export async function createCuratedPlugin(
  input: CreateCuratedPluginBody,
  adminId: number,
): Promise<AdminCuratedPluginView> {
  const existing = await prisma.curatedPlugin.findUnique({
    where: { key: input.key },
    select: { key: true },
  });
  if (existing) {
    throw new PluginCatalogAdminServiceError(
      409,
      `Curated plugin "${input.key}" already exists`,
    );
  }

  const { skills, mcpServers, brands, ...fields } = input;
  const links = await resolvePluginLinks(prisma, {
    skills,
    mcpServers,
    brands,
  });

  let row: AdminPluginRow;
  try {
    row = await prisma.$transaction(async (tx) => {
      const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
      await lockCuratedPluginProjectionCatalog(tx, [], {
        deadline: catalogDeadline,
      });
      await lockCuratedSkills(tx, links.skills?.map((skill) => skill.id) ?? []);
      const created = await tx.curatedPlugin.create({
        data: {
          ...fields,
          categories: input.categories ?? [],
          popular: input.popular ?? false,
          active: input.active ?? true,
          sortOrder: input.sortOrder ?? 0,
          recommendationScope: input.recommendationScope ?? 'NONE',
          roles: (input.roles ?? []).map(toProfileRoleEnumOrThrow),
          contentHash: hashFromResolvedLinks(input, links),
          ...linkCreateData(links),
        },
        select: { id: true },
      });
      // Resolve the revision from the persisted links after they exist. A
      // linked skill can change after the preflight lookup but before this
      // transaction; the shared recompute path reads the transaction-visible
      // rows, updates the hash, and materializes that same revision once.
      await recomputeCuratedPluginHashes(tx, [created.id], {
        refreshDependentProjections: isRuntimeVisibleThroughAnyBrand(
          input.active ?? true,
          links.brands,
        ),
        deadline: catalogDeadline,
      });
      const materialized = await tx.curatedPlugin.findUnique({
        where: { id: created.id },
        select: ADMIN_PLUGIN_SELECT,
      });
      if (!materialized) {
        throw new PluginCatalogAdminServiceError(
          500,
          'Created curated plugin could not be reloaded',
        );
      }
      return materialized;
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new PluginCatalogAdminServiceError(
        409,
        `Curated plugin "${input.key}" already exists`,
      );
    }
    throw error;
  }
  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin created curated plugin', {
    adminId,
    key: row.key,
    skillCount: links.skills?.length ?? 0,
    mcpServerCount: links.mcpServers?.length ?? 0,
  });
  return toAdminView(row);
}

/**
 * Patches a plugin. `skills`, `mcpServers`, and `brands` each replace their
 * whole link set when present. The content hash is unconditionally recomputed
 * from the post-update rows inside the same transaction: metadata (key/name/
 * shortDescription/version/authorName/docsUrl) and skill/MCP links are all
 * hash inputs, so "always recompute" is the only rule that cannot miss one.
 */
export async function updateCuratedPlugin(
  identifier: PluginIdentifier,
  patch: UpdateCuratedPluginBody,
  adminId: number,
): Promise<AdminCuratedPluginView> {
  const row = await prisma.$transaction(async (tx) => {
    const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
    const existing = await tx.curatedPlugin.findUnique({
      where: identifier,
      select: {
        id: true,
        skills: { select: { curatedSkillId: true } },
      },
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(404, 'Curated plugin not found');
    }

    // `roles` is pulled out of the spread deliberately: the body carries
    // kebab-case onboarding ids, the column holds enum members.
    const { skills, mcpServers, brands, roles, ...fields } = patch;
    const links = await resolvePluginLinks(tx, {
      skills,
      mcpServers,
      brands,
    });
    const refreshDependentProjections =
      patch.active !== undefined ||
      patch.skills !== undefined ||
      patch.brands !== undefined;
    // Every plugin mutation eventually takes the plugin row while source-only
    // changes may also lock linked skills. Take the catalog lock first even
    // when the qualified-reference universe is unchanged, matching skill and
    // reference writers and preventing plugin-row/skill-row ABBA deadlocks.
    await lockCuratedPluginProjectionCatalog(tx, [existing.id], {
      deadline: catalogDeadline,
    });
    await lockCuratedSkills(tx, [
      ...(existing.skills ?? []).map((link) => link.curatedSkillId),
      ...(links.skills?.map((skill) => skill.id) ?? []),
    ]);

    const data: Prisma.CuratedPluginUpdateInput = { ...fields };
    // Omitted means "leave targeting alone", so only write when supplied.
    if (roles !== undefined) {
      data.roles = roles.map(toProfileRoleEnumOrThrow);
    } else if (
      fields.recommendationScope !== undefined &&
      fields.recommendationScope !== 'ROLES'
    ) {
      // A scope change away from role targeting must not leave an ignored,
      // misleading role set behind in the database.
      data.roles = [];
    }
    if (links.skills !== undefined) {
      data.skills = { deleteMany: {}, create: skillCreates(links.skills) };
    }
    if (links.mcpServers !== undefined) {
      data.mcpServers = {
        deleteMany: {},
        create: mcpServerCreates(links.mcpServers),
      };
    }
    if (links.brands !== undefined) {
      data.brands = { deleteMany: {}, create: brandCreates(links.brands) };
    }

    try {
      await tx.curatedPlugin.update({
        where: { id: existing.id },
        data,
        select: { id: true },
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new PluginCatalogAdminServiceError(
          409,
          'A curated plugin with this identity already exists',
        );
      }
      throw error;
    }
    await recomputeCuratedPluginHashes(tx, [existing.id], {
      refreshDependentProjections,
      deadline: catalogDeadline,
    });

    const updated = await tx.curatedPlugin.findUnique({
      where: { id: existing.id },
      select: ADMIN_PLUGIN_SELECT,
    });
    if (!updated) {
      throw new PluginCatalogAdminServiceError(404, 'Curated plugin not found');
    }
    return updated;
  });

  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin updated curated plugin', {
    adminId,
    ...identifier,
    skillsReplaced: patch.skills !== undefined,
    mcpServersReplaced: patch.mcpServers !== undefined,
    brandsReplaced: patch.brands !== undefined,
  });
  return toAdminView(row);
}

/**
 * Deactivates a plugin and every brand link. The plugin's own `active` flag is
 * not a content-hash input, but it is part of the cross-plugin invocation map,
 * so dependent Codex projections must be refreshed in the same transaction.
 */
export async function softDeleteCuratedPlugin(
  identifier: PluginIdentifier,
  adminId: number,
): Promise<AdminCuratedPluginView> {
  const row = await prisma.$transaction(async (tx) => {
    const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
    const existing = await tx.curatedPlugin.findUnique({
      where: identifier,
      select: { id: true },
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(404, 'Curated plugin not found');
    }
    await lockCuratedPluginProjectionCatalog(tx, [existing.id], {
      deadline: catalogDeadline,
    });
    const updated = await tx.curatedPlugin.update({
      where: { id: existing.id },
      data: {
        active: false,
        brands: { updateMany: { where: {}, data: { active: false } } },
      },
      select: ADMIN_PLUGIN_SELECT,
    });
    await refreshActiveCuratedPluginTreeProjections(tx, {
      deadline: catalogDeadline,
    });
    return updated;
  });
  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin deactivated curated plugin', { adminId, ...identifier });
  return toAdminView(row);
}
