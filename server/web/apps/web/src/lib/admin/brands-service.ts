import { annotateRequestError } from '@/lib/observability/request-context';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import type { CreateBrandBody, UpdateBrandBody } from './brands-schemas';

const logger = loggerFor('brand-admin');

const BRAND_SELECT = {
  key: true,
  name: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface BrandRow {
  key: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminBrandView {
  externalId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export class BrandAdminServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'BrandAdminServiceError';
  }
}

export function serializeBrandAdminError(error: unknown): {
  status: number;
  error: string;
} {
  if (error instanceof BrandAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal brand admin error' };
}

function toView(row: BrandRow): AdminBrandView {
  return {
    externalId: row.key,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isPrismaError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

export async function listBrandsForAdmin(): Promise<AdminBrandView[]> {
  const rows = await prisma.brand.findMany({
    orderBy: { key: 'asc' },
    select: BRAND_SELECT,
  });
  return rows.map(toView);
}

export async function getBrandForAdmin(
  externalId: string,
): Promise<AdminBrandView> {
  const row = await prisma.brand.findUnique({
    where: { key: externalId },
    select: BRAND_SELECT,
  });
  if (!row) throw new BrandAdminServiceError(404, 'Brand not found');
  return toView(row);
}

export async function createBrand(
  input: CreateBrandBody,
  adminId: number,
): Promise<AdminBrandView> {
  try {
    const row = await prisma.brand.create({
      data: { key: input.externalId, name: input.name },
      select: BRAND_SELECT,
    });
    logger.info('Admin created brand', { adminId, externalId: row.key });
    return toView(row);
  } catch (error) {
    if (isPrismaError(error, 'P2002')) {
      throw new BrandAdminServiceError(
        409,
        `Brand "${input.externalId}" already exists`,
      );
    }
    throw error;
  }
}

export async function updateBrand(
  externalId: string,
  patch: UpdateBrandBody,
  adminId: number,
): Promise<AdminBrandView> {
  try {
    const row = await prisma.brand.update({
      where: { key: externalId },
      data: patch,
      select: BRAND_SELECT,
    });
    logger.info('Admin updated brand', { adminId, externalId });
    return toView(row);
  } catch (error) {
    if (isPrismaError(error, 'P2025')) {
      throw new BrandAdminServiceError(404, 'Brand not found');
    }
    throw error;
  }
}

export async function deleteBrand(
  externalId: string,
  adminId: number,
): Promise<AdminBrandView> {
  try {
    const row = await prisma.brand.delete({
      where: { key: externalId },
      select: BRAND_SELECT,
    });
    logger.info('Admin deleted brand', { adminId, externalId });
    return toView(row);
  } catch (error) {
    if (isPrismaError(error, 'P2025')) {
      throw new BrandAdminServiceError(404, 'Brand not found');
    }
    throw error;
  }
}
