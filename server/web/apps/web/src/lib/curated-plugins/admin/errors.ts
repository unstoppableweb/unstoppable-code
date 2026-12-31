import { annotateRequestError } from '@/lib/observability/request-context';

export class PluginCatalogAdminServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PluginCatalogAdminServiceError';
  }
}

export function serializePluginCatalogAdminError(error: unknown): {
  status: number;
  error: string;
} {
  if (error instanceof PluginCatalogAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal plugin catalog admin error' };
}

function hasPrismaErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

export function isUniqueConstraintError(error: unknown): boolean {
  return hasPrismaErrorCode(error, 'P2002');
}

export function isForeignKeyConstraintError(error: unknown): boolean {
  return hasPrismaErrorCode(error, 'P2003');
}
