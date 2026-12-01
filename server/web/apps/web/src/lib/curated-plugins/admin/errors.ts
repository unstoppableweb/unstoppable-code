import { annotateRequestError } from '@/lib/observability/request-context';

/**
 * Error contract for the curated plugin catalog admin services (reference
 * files, skills, plugins). Mirrors
 * `@/lib/curated-mcp/admin/errors` so both admin surfaces serialize the same
 * way through `jsonError(status, error)`.
 */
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

/** Prisma P2002: a unique constraint (key, or the source/sourceId pair). */
export function isUniqueConstraintError(error: unknown): boolean {
  return hasPrismaErrorCode(error, 'P2002');
}

/** Prisma P2003: an `onDelete: Restrict` foreign key still has referents. */
export function isForeignKeyConstraintError(error: unknown): boolean {
  return hasPrismaErrorCode(error, 'P2003');
}
