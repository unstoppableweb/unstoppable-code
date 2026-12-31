import { invalidateCuratedCapabilityCatalog } from '@/lib/capabilities/capability-catalog-service';
import { invalidateCuratedCatalogKeys } from '../catalog-keys-cache';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { isRawSkillUserInvocable } from '@/lib/skills/skill-parser';
import { hashFileContent } from '../hashing';
import {
  computeCuratedSkillHash,
  createCuratedPluginGlobalRefreshDeadline,
  lockCuratedPluginProjectionCatalog,
  recomputePluginHashesForSkills,
  resolveSkillFileDigest,
  SKILL_DOCUMENT_PATH,
  type SkillFileDigestSource,
} from './hash-cascade';
import {
  isUniqueConstraintError,
  PluginCatalogAdminServiceError,
} from './errors';
import type {
  CreateCuratedSkillBody,
  CuratedSkillFileInput,
  UpdateCuratedSkillBody,
} from './schemas';
import { Prisma } from '../../../../generated/client';

const logger = loggerFor('curated-plugin-catalog-admin');

const SKILL_FILE_MANIFEST_SELECT = {
  path: true,
  contentHash: true,
  size: true,
  referenceFile: {
    select: { key: true, contentHash: true, size: true },
  },
} satisfies Prisma.CuratedSkillFileSelect;

const SKILL_SUMMARY_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  contentHash: true,
  active: true,
  source: true,
  sourceId: true,
  internalNotes: true,
  files: { select: SKILL_FILE_MANIFEST_SELECT, orderBy: { path: 'asc' } },
  plugins: {
    select: { curatedPlugin: { select: { key: true } } },
    orderBy: { curatedPlugin: { key: 'asc' } },
  },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedSkillSelect;

const ADMIN_SKILL_SELECT = {
  ...SKILL_SUMMARY_SELECT,
  files: {
    select: { ...SKILL_FILE_MANIFEST_SELECT, content: true },
    orderBy: { path: 'asc' },
  },
} satisfies Prisma.CuratedSkillSelect;

type SkillSummaryRow = Prisma.CuratedSkillGetPayload<{
  select: typeof SKILL_SUMMARY_SELECT;
}>;

type AdminSkillRow = Prisma.CuratedSkillGetPayload<{
  select: typeof ADMIN_SKILL_SELECT;
}>;

export interface AdminCuratedSkillFileListItem {
  path: string;
  referenceFileKey: string | null;
  contentHash: string;
  size: number;
}

export interface AdminCuratedSkillFileView extends AdminCuratedSkillFileListItem {
  content: string | null;
}

export interface AdminCuratedSkillListItem {
  key: string;
  name: string;
  shortDescription: string;
  contentHash: string;
  active: boolean;
  source: string | null;
  sourceId: string | null;
  internalNotes: string | null;
  files: AdminCuratedSkillFileListItem[];
  pluginKeys: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminCuratedSkillView extends AdminCuratedSkillListItem {
  files: AdminCuratedSkillFileView[];
}

function toFileListItem(
  file: SkillSummaryRow['files'][number],
): AdminCuratedSkillFileListItem {
  const digest = resolveSkillFileDigest(file);
  return {
    path: file.path,
    referenceFileKey: file.referenceFile?.key ?? null,
    contentHash: digest.sha256,
    size: digest.size,
  };
}

function toListView(row: SkillSummaryRow): AdminCuratedSkillListItem {
  return {
    key: row.key,
    name: row.name,
    shortDescription: row.shortDescription,
    contentHash: row.contentHash,
    active: row.active,
    source: row.source,
    sourceId: row.sourceId,
    internalNotes: row.internalNotes,
    files: row.files.map(toFileListItem),
    pluginKeys: [
      ...new Set(row.plugins.map((link) => link.curatedPlugin.key)),
    ].sort(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAdminView(row: AdminSkillRow): AdminCuratedSkillView {
  return {
    ...toListView(row),
    files: row.files.map((file) => ({
      ...toFileListItem(file),
      content: file.content,
    })),
  };
}

interface SkillIdentifier {
  key: string;
}

type CatalogDb = Prisma.TransactionClient;

interface ResolvedSkillFiles {
  creates: Prisma.CuratedSkillFileCreateWithoutCuratedSkillInput[];
  digests: SkillFileDigestSource[];
  userInvocable: boolean;
}

async function resolveSkillFiles(
  db: CatalogDb,
  files: ReadonlyArray<CuratedSkillFileInput>,
): Promise<ResolvedSkillFiles> {
  const referenceKeys = [
    ...new Set(
      files
        .map((file) => file.referenceFileKey)
        .filter((key): key is string => key !== undefined),
    ),
  ];
  const referenceFiles =
    referenceKeys.length === 0
      ? []
      : await db.curatedReferenceFile.findMany({
          where: { key: { in: referenceKeys } },
          select: {
            id: true,
            key: true,
            contentHash: true,
            size: true,
            content: true,
          },
        });
  const byKey = new Map(referenceFiles.map((file) => [file.key, file]));
  const missing = referenceKeys.filter((key) => !byKey.has(key));
  if (missing.length > 0) {
    throw new PluginCatalogAdminServiceError(
      400,
      `Unknown reference file key${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`,
    );
  }

  const creates: Prisma.CuratedSkillFileCreateWithoutCuratedSkillInput[] = [];
  const digests: SkillFileDigestSource[] = [];
  let userInvocable = true;
  for (const file of files) {
    if (file.path === SKILL_DOCUMENT_PATH) {
      const body =
        file.referenceFileKey !== undefined
          ? (byKey.get(file.referenceFileKey)?.content ?? '')
          : (file.content ?? '');
      userInvocable = isRawSkillUserInvocable(body);
    }
    if (file.referenceFileKey !== undefined) {
      const reference = byKey.get(file.referenceFileKey);
      if (!reference) {
        throw new PluginCatalogAdminServiceError(
          400,
          `Unknown reference file key: ${file.referenceFileKey}`,
        );
      }
      creates.push({
        path: file.path,
        referenceFile: { connect: { id: reference.id } },
      });
      digests.push({
        path: file.path,
        contentHash: null,
        size: null,
        referenceFile: {
          contentHash: reference.contentHash,
          size: reference.size,
        },
      });
      continue;
    }
    if (file.content === undefined) {
      throw new PluginCatalogAdminServiceError(
        400,
        `Curated skill file "${file.path}" must provide exactly one of content or referenceFileKey`,
      );
    }
    const digest = hashFileContent(file.content);
    creates.push({
      path: file.path,
      content: file.content,
      contentHash: digest.sha256,
      size: digest.size,
    });
    digests.push({
      path: file.path,
      contentHash: digest.sha256,
      size: digest.size,
      referenceFile: null,
    });
  }
  return { creates, digests, userInvocable };
}

export async function listCuratedSkillsForAdmin(options: {
  includeInactive?: boolean;
}): Promise<AdminCuratedSkillListItem[]> {
  const rows = await prisma.curatedSkill.findMany({
    where: options.includeInactive ? {} : { active: true },
    orderBy: [{ name: 'asc' }, { key: 'asc' }],
    select: SKILL_SUMMARY_SELECT,
  });
  return rows.map(toListView);
}

export async function getCuratedSkillForAdmin(
  identifier: SkillIdentifier,
): Promise<AdminCuratedSkillView> {
  const row = await prisma.curatedSkill.findUnique({
    where: identifier,
    select: ADMIN_SKILL_SELECT,
  });
  if (!row) {
    throw new PluginCatalogAdminServiceError(404, 'Curated skill not found');
  }
  return toAdminView(row);
}

export async function createCuratedSkill(
  input: CreateCuratedSkillBody,
  adminId: number,
): Promise<AdminCuratedSkillView> {
  const existing = await prisma.curatedSkill.findUnique({
    where: { key: input.key },
    select: { key: true },
  });
  if (existing) {
    throw new PluginCatalogAdminServiceError(
      409,
      `Curated skill "${input.key}" already exists`,
    );
  }

  const { files, ...fields } = input;
  let created: { row: AdminSkillRow; fileCount: number };
  try {
    created = await prisma.$transaction(async (tx) => {
      const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
      await lockCuratedPluginProjectionCatalog(tx, [], {
        deadline: catalogDeadline,
      });
      const resolved = await resolveSkillFiles(tx, files);
      const row = await tx.curatedSkill.create({
        data: {
          ...fields,
          active: input.active ?? true,
          contentHash: computeCuratedSkillHash(resolved.digests),
          userInvocable: resolved.userInvocable,
          files: { create: resolved.creates },
        },
        select: ADMIN_SKILL_SELECT,
      });
      return { row, fileCount: resolved.creates.length };
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new PluginCatalogAdminServiceError(
        409,
        `Curated skill "${input.key}" already exists`,
      );
    }
    throw error;
  }
  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin created curated skill', {
    adminId,
    key: created.row.key,
    fileCount: created.fileCount,
  });
  return toAdminView(created.row);
}

export async function updateCuratedSkill(
  identifier: SkillIdentifier,
  patch: UpdateCuratedSkillBody,
  adminId: number,
): Promise<AdminCuratedSkillView> {
  const result = await prisma.$transaction(async (tx) => {
    const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
    const { files, ...fields } = patch;
    if (files !== undefined || patch.active !== undefined) {
      await lockCuratedPluginProjectionCatalog(tx, [], {
        deadline: catalogDeadline,
      });
    }
    const existing = await tx.curatedSkill.findUnique({
      where: identifier,
      select: {
        id: true,
        active: true,
        contentHash: true,
        files: {
          where: { path: SKILL_DOCUMENT_PATH },
          select: {
            contentHash: true,
            referenceFile: { select: { contentHash: true } },
          },
        },
      },
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(404, 'Curated skill not found');
    }

    const data: Prisma.CuratedSkillUpdateInput = { ...fields };
    let contentHashChanged = false;
    let invocationIdentityMayHaveChanged = false;
    if (files !== undefined) {
      const resolved = await resolveSkillFiles(tx, files);
      const contentHash = computeCuratedSkillHash(resolved.digests);
      data.contentHash = contentHash;
      data.userInvocable = resolved.userInvocable;
      data.files = { deleteMany: {}, create: resolved.creates };
      contentHashChanged = contentHash !== existing.contentHash;
      const previousSkillDocumentHash =
        existing.files[0]?.referenceFile?.contentHash ??
        existing.files[0]?.contentHash;
      const nextSkillDocument = resolved.digests.find(
        (file) => file.path === SKILL_DOCUMENT_PATH,
      );
      const nextSkillDocumentDigest =
        nextSkillDocument?.referenceFile?.contentHash ??
        nextSkillDocument?.contentHash;
      invocationIdentityMayHaveChanged =
        contentHashChanged &&
        previousSkillDocumentHash !== nextSkillDocumentDigest;
    }
    const activeChanged =
      patch.active !== undefined && patch.active !== existing.active;

    let row: AdminSkillRow;
    try {
      row = await tx.curatedSkill.update({
        where: { id: existing.id },
        data,
        select: ADMIN_SKILL_SELECT,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new PluginCatalogAdminServiceError(
          409,
          'A curated skill with this identity already exists',
        );
      }
      throw error;
    }
    if (contentHashChanged || activeChanged) {
      await recomputePluginHashesForSkills(tx, [existing.id], {
        refreshDependentProjections: activeChanged || contentHashChanged,
        deadline: catalogDeadline,
      });
    }
    return {
      row,
      contentHashChanged,
      activeChanged,
      invocationIdentityMayHaveChanged,
    };
  });

  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin updated curated skill', {
    adminId,
    ...identifier,
    filesReplaced: patch.files !== undefined,
    contentHashChanged: result.contentHashChanged,
    activeChanged: result.activeChanged,
    invocationIdentityMayHaveChanged: result.invocationIdentityMayHaveChanged,
  });
  return toAdminView(result.row);
}

export async function softDeleteCuratedSkill(
  identifier: SkillIdentifier,
  adminId: number,
): Promise<AdminCuratedSkillView> {
  const row = await prisma.$transaction(async (tx) => {
    const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
    const existing = await tx.curatedSkill.findUnique({
      where: identifier,
      select: { id: true },
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(404, 'Curated skill not found');
    }
    await lockCuratedPluginProjectionCatalog(tx, [], {
      deadline: catalogDeadline,
    });
    const updated = await tx.curatedSkill.update({
      where: { id: existing.id },
      data: { active: false },
      select: ADMIN_SKILL_SELECT,
    });
    await recomputePluginHashesForSkills(tx, [existing.id], {
      refreshDependentProjections: true,
      deadline: catalogDeadline,
    });
    return updated;
  });

  invalidateCuratedCatalogKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin deactivated curated skill', { adminId, ...identifier });
  return toAdminView(row);
}
