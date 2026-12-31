import { cache } from 'react';
import {
  PLUGIN_CATALOG_API_VERSION,
  type CuratedPluginContentResponse,
  type CuratedPluginEntry,
  type CuratedSkillFileContentEntry,
  type CuratedSkillFileManifestEntry,
} from '@canopy/protocol/plugin-catalog';
import { prisma } from '@/lib/prisma';
import {
  catalogPluginCompatibilityEvidence,
  refreshCatalogHarnessCompatibility,
} from '@/lib/capabilities/catalog-harness-compatibility';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import { isRecommendedForRoles } from '@/lib/curated-plugins/recommendation';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-visibility';
import type { Prisma } from '../../../generated/client';
import type { ProfileRole } from '../../../generated/enums';

const MANIFEST_SKILL_FILE_SELECT = {
  path: true,
  contentHash: true,
  size: true,
  referenceFile: { select: { contentHash: true, size: true } },
} satisfies Prisma.CuratedSkillFileSelect;

const CONTENT_SKILL_FILE_SELECT = {
  path: true,
  content: true,
  contentHash: true,
  size: true,
  referenceFile: { select: { content: true, contentHash: true, size: true } },
} satisfies Prisma.CuratedSkillFileSelect;

const PLUGIN_CATALOG_SELECT = {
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
  sortOrder: true,
  contentHash: true,
  recommendationScope: true,
  roles: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      sortOrder: true,
      curatedSkill: {
        select: {
          key: true,
          name: true,
          contentHash: true,
          files: {
            select: MANIFEST_SKILL_FILE_SELECT,
            orderBy: { path: 'asc' },
          },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { curatedSkill: { key: 'asc' } }],
  },
  mcpServers: {
    select: {
      sortOrder: true,
      curatedMcpServer: {
        select: {
          key: true,
          url: true,
          transport: true,
          providerConnector: true,
        },
      },
    },
    orderBy: { sortOrder: 'asc' },
  },
  updatedAt: true,
} satisfies Prisma.CuratedPluginSelect;

const PLUGIN_CONTENT_SELECT = {
  key: true,
  contentHash: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      sortOrder: true,
      curatedSkill: {
        select: {
          key: true,
          contentHash: true,
          files: {
            select: CONTENT_SKILL_FILE_SELECT,
            orderBy: { path: 'asc' },
          },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { curatedSkill: { key: 'asc' } }],
  },
} satisfies Prisma.CuratedPluginSelect;

type CatalogPluginRow = Prisma.CuratedPluginGetPayload<{
  select: typeof PLUGIN_CATALOG_SELECT;
}>;
type CatalogSkillFileRow =
  CatalogPluginRow['skills'][number]['curatedSkill']['files'][number];

type ContentPluginRow = Prisma.CuratedPluginGetPayload<{
  select: typeof PLUGIN_CONTENT_SELECT;
}>;
type ContentSkillFileRow =
  ContentPluginRow['skills'][number]['curatedSkill']['files'][number];

export {
  curatedPluginCatalogWhere,
  curatedPluginProjectionCatalogWhere,
} from '@/lib/curated-plugins/catalog-visibility';

function resolveManifestFile(
  file: CatalogSkillFileRow,
): CuratedSkillFileManifestEntry {
  if (file.referenceFile !== null) {
    return {
      path: file.path,
      sha256: file.referenceFile.contentHash,
      size: file.referenceFile.size,
    };
  }
  if (file.contentHash === null || file.size === null) {
    throw new Error(
      `Curated skill file "${file.path}" has neither inline content metadata nor a reference file`,
    );
  }
  return { path: file.path, sha256: file.contentHash, size: file.size };
}

function resolveContentFile(
  file: ContentSkillFileRow,
): CuratedSkillFileContentEntry {
  if (file.referenceFile !== null) {
    return {
      path: file.path,
      sha256: file.referenceFile.contentHash,
      size: file.referenceFile.size,
      content: file.referenceFile.content,
    };
  }
  if (
    file.contentHash === null ||
    file.size === null ||
    file.content === null
  ) {
    throw new Error(
      `Curated skill file "${file.path}" has neither inline content metadata nor a reference file`,
    );
  }
  return {
    path: file.path,
    sha256: file.contentHash,
    size: file.size,
    content: file.content,
  };
}

function toCatalogEntry(
  row: CatalogPluginRow,
  profileRoles: readonly ProfileRole[],
  harnessCompatibility?: HarnessCompatibility,
): CuratedPluginEntry {
  return {
    ...(harnessCompatibility === undefined ? {} : { harnessCompatibility }),
    recommended: isRecommendedForRoles(
      row.recommendationScope,
      row.roles,
      profileRoles,
    ),
    key: row.key,
    name: row.name,
    shortDescription: row.shortDescription,
    ...(row.tryNowPrompt != null ? { tryNowPrompt: row.tryNowPrompt } : {}),
    ...(row.longDescription !== null
      ? { longDescription: row.longDescription }
      : {}),
    ...(row.logoUrl !== null ? { logoUrl: row.logoUrl } : {}),
    ...(row.version !== null ? { version: row.version } : {}),
    ...(row.authorName !== null ? { authorName: row.authorName } : {}),
    ...(row.authorUrl !== null ? { authorUrl: row.authorUrl } : {}),
    ...(row.docsUrl !== null ? { docsUrl: row.docsUrl } : {}),
    categories: row.categories,
    popular: row.popular,
    sortOrder: row.sortOrder,
    contentHash: row.contentHash,
    mcpServers: row.mcpServers.map((link) => link.curatedMcpServer.key),
    skills: row.skills.map((link) => ({
      key: link.curatedSkill.key,
      name: link.curatedSkill.name,
      contentHash: link.curatedSkill.contentHash,
      files: link.curatedSkill.files.map(resolveManifestFile),
    })),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function refreshCompatibility(
  row: CatalogPluginRow,
  brand: string,
): HarnessCompatibility | undefined {
  return refreshCatalogHarnessCompatibility(
    `curated-plugin:${brand}:${row.key}`,
    row.contentHash,
    catalogPluginCompatibilityEvidence(row),
  );
}

const activeCuratedPluginRows = cache((brandExternalId: string) =>
  prisma.curatedPlugin.findMany({
    where: curatedPluginCatalogWhere(brandExternalId),
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    select: PLUGIN_CATALOG_SELECT,
  }),
);

export async function listActiveCuratedPlugins(
  brandExternalId: string,
  profileRoles: readonly ProfileRole[] = [],
): Promise<CuratedPluginEntry[]> {
  const rows = await activeCuratedPluginRows(brandExternalId);
  const compatibility = new Map(
    rows.map((row) => [row.key, refreshCompatibility(row, brandExternalId)]),
  );
  return rows.map((row) =>
    toCatalogEntry(row, profileRoles, compatibility.get(row.key)),
  );
}

export async function getActiveCuratedPluginManifest(
  brandExternalId: string,
  key: string,
  profileRoles: readonly ProfileRole[] = [],
): Promise<CuratedPluginEntry | null> {
  const row = await prisma.curatedPlugin.findFirst({
    where: { ...curatedPluginCatalogWhere(brandExternalId), key },
    select: PLUGIN_CATALOG_SELECT,
  });
  const compatibility = row
    ? refreshCompatibility(row, brandExternalId)
    : undefined;
  return row ? toCatalogEntry(row, profileRoles, compatibility) : null;
}

export async function getActiveCuratedPluginContent(
  brandExternalId: string,
  key: string,
): Promise<CuratedPluginContentResponse | null> {
  const row = await prisma.curatedPlugin.findFirst({
    where: { ...curatedPluginCatalogWhere(brandExternalId), key },
    select: PLUGIN_CONTENT_SELECT,
  });
  if (!row) return null;
  return {
    version: PLUGIN_CATALOG_API_VERSION,
    key: row.key,
    contentHash: row.contentHash,
    skills: row.skills.map((link) => ({
      key: link.curatedSkill.key,
      contentHash: link.curatedSkill.contentHash,
      files: link.curatedSkill.files.map(resolveContentFile),
    })),
  };
}
