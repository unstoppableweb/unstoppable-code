import { annotateRequestError } from '@/lib/observability/request-context';

export class AiGatewayCatalogAdminError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AiGatewayCatalogAdminError';
  }
}

export function serializeAiGatewayCatalogAdminError(error: unknown): {
  status: number;
  error: string;
} {
  if (error instanceof AiGatewayCatalogAdminError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal AI Gateway catalog admin error' };
}
