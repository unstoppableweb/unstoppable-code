import { annotateRequestError } from '@/lib/observability/request-context';

export class CatalogAdminServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CatalogAdminServiceError';
  }
}

export function serializeCatalogAdminError(error: unknown): {
  status: number;
  error: string;
} {
  if (error instanceof CatalogAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal catalog admin error' };
}
