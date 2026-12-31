import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { hashFileContent } from '../hashing';
import {
  cascadeReferenceFileContentChange,
  createCuratedPluginGlobalRefreshDeadline,
  lockCuratedPluginProjectionCatalog,
} from './hash-cascade';
import {
  isForeignKeyConstraintError,
  isUniqueConstraintError,
  PluginCatalogAdminServiceError,
} from './errors';
import type {
  CreateCuratedReferenceFileBody,
  UpdateCuratedReferenceFileBody,
} from './schemas';
import { Prisma } from '../../../../generated/client';

const logger = loggerFor('curated-plugin-catalog-admin');

const REFERENCE_FILE_SUMMARY_SELECT = {
  key: true,
  description: true,
  contentHash: true,
  size: true,
  internalNotes: true,
  skillFiles: {
    select: { curatedSkill: { select: { key: true } } },
    orderBy: { curatedSkill: { key: 'asc' } },
  },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedReferenceFileSelect;

const ADMIN_REFERENCE_FILE_SELECT = {
  ...REFERENCE_FILE_SUMMARY_SELECT,
  content: true,
} satisfies Prisma.CuratedReferenceFileSelect;

type ReferenceFileSummaryRow = Prisma.CuratedReferenceFileGetPayload<{
  select: typeof REFERENCE_FILE_SUMMARY_SELECT;
}>;

type AdminReferenceFileRow = Prisma.CuratedReferenceFileGetPayload<{
  select: typeof ADMIN_REFERENCE_FILE_SELECT;
}>;

export interface AdminCuratedReferenceFileListItem {
  key: string;
  description: string | null;
  contentHash: string;
  size: number;
  internalNotes: string | null;
  linkedSkillKeys: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminCuratedReferenceFileView extends AdminCuratedReferenceFileListItem {
  content: string;
}

function toListView(
  row: ReferenceFileSummaryRow,
): AdminCuratedReferenceFileListItem {
  return {
    key: row.key,
    description: row.description,
    contentHash: row.contentHash,
    size: row.size,
    internalNotes: row.internalNotes,
    linkedSkillKeys: [
      ...new Set(row.skillFiles.map((file) => file.curatedSkill.key)),
    ].sort(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAdminView(
  row: AdminReferenceFileRow,
): AdminCuratedReferenceFileView {
  return { ...toListView(row), content: row.content };
}

interface ReferenceFileIdentifier {
  key: string;
}

export async function listCuratedReferenceFilesForAdmin(): Promise<
  AdminCuratedReferenceFileListItem[]
> {
  const rows = await prisma.curatedReferenceFile.findMany({
    orderBy: [{ key: 'asc' }],
    select: REFERENCE_FILE_SUMMARY_SELECT,
  });
  return rows.map(toListView);
}

export async function getCuratedReferenceFileForAdmin(
  identifier: ReferenceFileIdentifier,
): Promise<AdminCuratedReferenceFileView> {
  const row = await prisma.curatedReferenceFile.findUnique({
    where: identifier,
    select: ADMIN_REFERENCE_FILE_SELECT,
  });
  if (!row) {
    throw new PluginCatalogAdminServiceError(
      404,
      'Curated reference file not found',
    );
  }
  return toAdminView(row);
}

export async function createCuratedReferenceFile(
  input: CreateCuratedReferenceFileBody,
  adminId: number,
): Promise<AdminCuratedReferenceFileView> {
  const existing = await prisma.curatedReferenceFile.findUnique({
    where: { key: input.key },
    select: { key: true },
  });
  if (existing) {
    throw new PluginCatalogAdminServiceError(
      409,
      `Curated reference file "${input.key}" already exists`,
    );
  }

  const digest = hashFileContent(input.content);
  let row: AdminReferenceFileRow;
  try {
    row = await prisma.curatedReferenceFile.create({
      data: {
        ...input,
        contentHash: digest.sha256,
        size: digest.size,
      },
      select: ADMIN_REFERENCE_FILE_SELECT,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new PluginCatalogAdminServiceError(
        409,
        `Curated reference file "${input.key}" already exists`,
      );
    }
    throw error;
  }
  logger.info('Admin created curated reference file', {
    adminId,
    key: row.key,
  });
  return toAdminView(row);
}

export async function updateCuratedReferenceFile(
  identifier: ReferenceFileIdentifier,
  patch: UpdateCuratedReferenceFileBody,
  adminId: number,
): Promise<AdminCuratedReferenceFileView> {
  const result = await prisma.$transaction(async (tx) => {
    const catalogDeadline = createCuratedPluginGlobalRefreshDeadline();
    if (patch.content !== undefined) {
      await lockCuratedPluginProjectionCatalog(tx, [], {
        deadline: catalogDeadline,
      });
    }
    const existing = await tx.curatedReferenceFile.findUnique({
      where: identifier,
      select: { id: true, contentHash: true },
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(
        404,
        'Curated reference file not found',
      );
    }

    const data: Prisma.CuratedReferenceFileUpdateInput = { ...patch };
    let contentChanged = false;
    if (patch.content !== undefined) {
      const digest = hashFileContent(patch.content);
      data.contentHash = digest.sha256;
      data.size = digest.size;
      contentChanged = digest.sha256 !== existing.contentHash;
    }

    const row = await tx.curatedReferenceFile.update({
      where: { id: existing.id },
      data,
      select: ADMIN_REFERENCE_FILE_SELECT,
    });
    if (contentChanged) {
      await cascadeReferenceFileContentChange(tx, existing.id, {
        deadline: catalogDeadline,
      });
    }
    return { row, contentChanged };
  });

  logger.info('Admin updated curated reference file', {
    adminId,
    ...identifier,
    contentChanged: result.contentChanged,
  });
  return toAdminView(result.row);
}

export async function deleteCuratedReferenceFile(
  identifier: ReferenceFileIdentifier,
  adminId: number,
): Promise<AdminCuratedReferenceFileView> {
  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.curatedReferenceFile.findUnique({
      where: identifier,
      select: ADMIN_REFERENCE_FILE_SELECT,
    });
    if (!existing) {
      throw new PluginCatalogAdminServiceError(
        404,
        'Curated reference file not found',
      );
    }
    if (existing.skillFiles.length > 0) {
      const skillKeys = [
        ...new Set(existing.skillFiles.map((file) => file.curatedSkill.key)),
      ].sort();
      throw new PluginCatalogAdminServiceError(
        409,
        `Curated reference file "${identifier.key}" is still mounted by skill${
          skillKeys.length === 1 ? '' : 's'
        }: ${skillKeys.join(', ')}`,
      );
    }
    try {
      await tx.curatedReferenceFile.delete({ where: identifier });
    } catch (error) {
      if (isForeignKeyConstraintError(error)) {
        throw new PluginCatalogAdminServiceError(
          409,
          `Curated reference file "${identifier.key}" is still mounted by a curated skill`,
        );
      }
      throw error;
    }
    return existing;
  });

  logger.info('Admin deleted curated reference file', {
    adminId,
    ...identifier,
  });
  return toAdminView(row);
}
