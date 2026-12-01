import { annotateRequestError } from '@/lib/observability/request-context';
import { randomUUID } from 'node:crypto';
import {
  generateApiKey,
  hashApiKey,
  toUserApiKeyListItem,
  type UserApiKeySource,
} from '@/lib/api-keys';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type {
  CreateServiceAccountApiKeyBody,
  CreateServiceAccountApiKeyResponse,
  CreateServiceAccountBody,
  ServiceAccountAdminView,
  ServiceAccountApiKeyListItem,
  ServiceAccountRole,
  ServiceAccountStatus,
  UpdateServiceAccountBody,
} from './service-accounts-schemas';

export const SERVICE_ACCOUNT_EMAIL_DOMAIN = 'service-accounts.invalid';

const logger = loggerFor('service-account-admin');

const SERVICE_ACCOUNT_SELECT = {
  externalId: true,
  name: true,
  email: true,
  role: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      userApiKeys: true,
    },
  },
} as const;

const API_KEY_SELECT = {
  externalId: true,
  name: true,
  source: true,
  createdIp: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

interface ServiceAccountRow {
  externalId: string;
  name: string;
  email: string;
  role: ServiceAccountRole;
  status: 'PENDING' | ServiceAccountStatus;
  createdAt: Date;
  updatedAt: Date;
  _count: {
    userApiKeys: number;
  };
}

interface ApiKeyRow {
  externalId: string;
  name: string;
  source: UserApiKeySource;
  createdIp: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export class ServiceAccountAdminServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ServiceAccountAdminServiceError';
  }
}

export function serializeServiceAccountAdminError(error: unknown): {
  status: number;
  error: string;
} {
  if (error instanceof ServiceAccountAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal service account admin error' };
}

export function serviceAccountEmail(externalId: string): string {
  return `svc-${externalId.toLowerCase()}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isServiceAccountEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const suffix = `@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
  if (!normalized.endsWith(suffix)) return false;

  const localPart = normalized.slice(0, -suffix.length);
  return localPart.startsWith('svc-') && isUuid(localPart.slice(4));
}

function requireServiceAccountId(externalId: string): void {
  if (!isUuid(externalId)) {
    throw new ServiceAccountAdminServiceError(
      400,
      'Invalid service account ID',
    );
  }
}

function requireApiKeyId(keyId: string): void {
  if (!isUuid(keyId)) {
    throw new ServiceAccountAdminServiceError(400, 'Invalid API key ID');
  }
}

function isPrismaError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function toServiceAccountView(row: ServiceAccountRow): ServiceAccountAdminView {
  if (row.status === 'PENDING') {
    throw new Error('Service account has an unsupported PENDING status');
  }

  return {
    id: row.externalId,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    apiKeyCount: row._count.userApiKeys,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toServiceAccountApiKey(row: ApiKeyRow): ServiceAccountApiKeyListItem {
  const item = toUserApiKeyListItem(row);
  return {
    ...item,
    source: 'SERVICE_ACCOUNT',
  };
}

async function resolveServiceAccount(externalId: string): Promise<{
  id: number;
  externalId: string;
}> {
  requireServiceAccountId(externalId);
  const account = await prisma.user.findUnique({
    where: { externalId, isServiceAccount: true },
    select: { id: true, externalId: true },
  });
  if (!account) {
    throw new ServiceAccountAdminServiceError(404, 'Service account not found');
  }
  return account;
}

export async function listServiceAccounts(): Promise<
  ServiceAccountAdminView[]
> {
  const rows = await prisma.user.findMany({
    where: { isServiceAccount: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: SERVICE_ACCOUNT_SELECT,
  });
  return rows.map(toServiceAccountView);
}

export async function getServiceAccount(
  externalId: string,
): Promise<ServiceAccountAdminView> {
  requireServiceAccountId(externalId);
  const row = await prisma.user.findUnique({
    where: { externalId, isServiceAccount: true },
    select: SERVICE_ACCOUNT_SELECT,
  });
  if (!row) {
    throw new ServiceAccountAdminServiceError(404, 'Service account not found');
  }
  return toServiceAccountView(row);
}

export async function createServiceAccount(
  input: CreateServiceAccountBody,
  adminId: number,
): Promise<ServiceAccountAdminView> {
  const externalId = randomUUID();
  try {
    const row = await prisma.user.create({
      data: {
        externalId,
        name: input.name,
        email: serviceAccountEmail(externalId),
        role: input.role,
        status: 'ACTIVE',
        emailVerified: false,
        isServiceAccount: true,
      },
      select: SERVICE_ACCOUNT_SELECT,
    });
    logger.info('Admin created service account', {
      adminId,
      serviceAccountId: row.externalId,
    });
    return toServiceAccountView(row);
  } catch (error) {
    if (isPrismaError(error, 'P2002')) {
      throw new ServiceAccountAdminServiceError(
        409,
        'Service account identity collision',
      );
    }
    throw error;
  }
}

export async function updateServiceAccount(
  externalId: string,
  patch: UpdateServiceAccountBody,
  adminId: number,
): Promise<ServiceAccountAdminView> {
  requireServiceAccountId(externalId);
  const data = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.role !== undefined ? { role: patch.role } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
  };

  try {
    const row = await prisma.user.update({
      where: { externalId, isServiceAccount: true },
      data,
      select: SERVICE_ACCOUNT_SELECT,
    });
    logger.info('Admin updated service account', {
      adminId,
      serviceAccountId: row.externalId,
    });
    return toServiceAccountView(row);
  } catch (error) {
    if (isPrismaError(error, 'P2025')) {
      throw new ServiceAccountAdminServiceError(
        404,
        'Service account not found',
      );
    }
    throw error;
  }
}

export async function listServiceAccountApiKeys(
  externalId: string,
): Promise<ServiceAccountApiKeyListItem[]> {
  const account = await resolveServiceAccount(externalId);
  const rows = await prisma.userApiKey.findMany({
    where: {
      userId: account.id,
      source: 'SERVICE_ACCOUNT',
      user: { isServiceAccount: true },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: API_KEY_SELECT,
  });
  return rows.map(toServiceAccountApiKey);
}

export async function createServiceAccountApiKey(
  externalId: string,
  input: CreateServiceAccountApiKeyBody,
  adminId: number,
): Promise<CreateServiceAccountApiKeyResponse> {
  const account = await resolveServiceAccount(externalId);
  const token = generateApiKey();
  const row = await prisma.userApiKey.create({
    data: {
      userId: account.id,
      name: input.name,
      tokenHash: hashApiKey(token),
      source: 'SERVICE_ACCOUNT',
    },
    select: API_KEY_SELECT,
  });
  logger.info('Admin created service account API key', {
    adminId,
    serviceAccountId: account.externalId,
    keyId: row.externalId,
  });
  return {
    userApiKey: toServiceAccountApiKey(row),
    token,
  };
}

export async function deleteServiceAccountApiKey(
  externalId: string,
  keyId: string,
  adminId: number,
): Promise<void> {
  requireServiceAccountId(externalId);
  requireApiKeyId(keyId);
  const result = await prisma.userApiKey.deleteMany({
    where: {
      externalId: keyId,
      source: 'SERVICE_ACCOUNT',
      user: {
        externalId,
        isServiceAccount: true,
      },
    },
  });
  if (result.count === 0) {
    throw new ServiceAccountAdminServiceError(404, 'API key not found');
  }
  logger.info('Admin deleted service account API key', {
    adminId,
    serviceAccountId: externalId,
    keyId,
  });
}
