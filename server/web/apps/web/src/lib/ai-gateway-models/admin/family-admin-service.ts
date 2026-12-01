import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../../generated/client';
import { invalidateAiGatewayModelCatalog } from '../catalog-service';
import { aiGatewayFamilyCatalogVersionViolation } from '../catalog-version';
import { AiGatewayCatalogAdminError } from './errors';
import type {
  CreateAiGatewayModelFamilyBody,
  UpdateAiGatewayModelFamilyBody,
} from './schemas';

const logger = loggerFor('ai-gateway-model-family-admin');
const FAMILY_SELECT = {
  key: true,
  label: true,
  sortOrder: true,
  active: true,
  minimumClientCatalogVersion: true,
  revision: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AiGatewayModelFamilySelect;
type FamilyRow = Prisma.AiGatewayModelFamilyGetPayload<{
  select: typeof FAMILY_SELECT;
}>;

export interface AdminAiGatewayModelFamilyView {
  key: string;
  label: string;
  sortOrder: number;
  active: boolean;
  minimumClientCatalogVersion: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

function toFamilyView(row: FamilyRow): AdminAiGatewayModelFamilyView {
  return {
    key: row.key,
    label: row.label,
    sortOrder: row.sortOrder,
    active: row.active,
    minimumClientCatalogVersion: row.minimumClientCatalogVersion,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function notFound(): AiGatewayCatalogAdminError {
  return new AiGatewayCatalogAdminError(
    404,
    'AI Gateway model family not found',
  );
}

export async function listAiGatewayModelFamiliesForAdmin(
  includeInactive: boolean,
): Promise<AdminAiGatewayModelFamilyView[]> {
  const rows = await prisma.aiGatewayModelFamily.findMany({
    where: includeInactive ? {} : { active: true },
    orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    select: FAMILY_SELECT,
  });
  return rows.map(toFamilyView);
}

export async function getAiGatewayModelFamilyForAdmin(
  key: string,
): Promise<AdminAiGatewayModelFamilyView> {
  const row = await prisma.aiGatewayModelFamily.findUnique({
    where: { key },
    select: FAMILY_SELECT,
  });
  if (!row) throw notFound();
  return toFamilyView(row);
}

function assertFamilyCatalogVersion(
  key: string,
  minimumClientCatalogVersion: number | undefined,
): void {
  if (minimumClientCatalogVersion === undefined) return;
  const violation = aiGatewayFamilyCatalogVersionViolation(
    key,
    minimumClientCatalogVersion,
  );
  if (violation) throw new AiGatewayCatalogAdminError(400, violation);
}

export async function createAiGatewayModelFamily(
  input: CreateAiGatewayModelFamilyBody,
  actorId: number,
): Promise<AdminAiGatewayModelFamilyView> {
  assertFamilyCatalogVersion(input.key, input.minimumClientCatalogVersion);
  try {
    const row = await prisma.aiGatewayModelFamily.create({
      data: {
        key: input.key,
        label: input.label,
        sortOrder: input.sortOrder,
        active: input.active,
        minimumClientCatalogVersion: input.minimumClientCatalogVersion,
      },
      select: FAMILY_SELECT,
    });
    invalidateAiGatewayModelCatalog();
    logger.info('Admin created AI Gateway model family', {
      actorId,
      action: 'create',
      familyKey: row.key,
      revision: row.revision,
    });
    return toFamilyView(row);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'P2002'
    ) {
      throw new AiGatewayCatalogAdminError(
        409,
        'An AI Gateway model family with this key already exists',
      );
    }
    throw error;
  }
}

async function mutateFamilyWithRevision(
  key: string,
  expectedRevision: number,
  data: Prisma.AiGatewayModelFamilyUpdateManyMutationInput,
  actorId: number,
  action: 'update' | 'deactivate',
): Promise<AdminAiGatewayModelFamilyView> {
  const [result, row] = await prisma.$transaction([
    prisma.aiGatewayModelFamily.updateMany({
      where: { key, revision: expectedRevision },
      data: { ...data, revision: { increment: 1 } },
    }),
    prisma.aiGatewayModelFamily.findUnique({
      where: { key },
      select: FAMILY_SELECT,
    }),
  ]);
  if (!row) throw notFound();
  if (result.count === 0) {
    throw new AiGatewayCatalogAdminError(
      412,
      `Revision mismatch; current revision is ${row.revision}`,
    );
  }
  invalidateAiGatewayModelCatalog();
  logger.info(`Admin ${action}d AI Gateway model family`, {
    actorId,
    action,
    familyKey: row.key,
    revision: row.revision,
  });
  return toFamilyView(row);
}

export async function updateAiGatewayModelFamily(
  key: string,
  expectedRevision: number,
  patch: UpdateAiGatewayModelFamilyBody,
  actorId: number,
): Promise<AdminAiGatewayModelFamilyView> {
  assertFamilyCatalogVersion(key, patch.minimumClientCatalogVersion);
  return mutateFamilyWithRevision(
    key,
    expectedRevision,
    {
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
      ...(patch.active !== undefined ? { active: patch.active } : {}),
      ...(patch.minimumClientCatalogVersion !== undefined
        ? { minimumClientCatalogVersion: patch.minimumClientCatalogVersion }
        : {}),
    },
    actorId,
    'update',
  );
}

export function deactivateAiGatewayModelFamily(
  key: string,
  expectedRevision: number,
  actorId: number,
): Promise<AdminAiGatewayModelFamilyView> {
  return mutateFamilyWithRevision(
    key,
    expectedRevision,
    { active: false },
    actorId,
    'deactivate',
  );
}
