import { annotateRequestError } from '@/lib/observability/request-context';
import type {
  PipelineCatalogIssue,
  PipelineCatalogErrorResponse,
} from '@canopy/protocol/pipeline-catalog';
export class PipelineCatalogError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly issues: PipelineCatalogIssue[] = [],
  ) {
    super(message);
    this.name = 'PipelineCatalogError';
  }
}
export function pipelineCatalogErrorResponse(error: unknown): Response {
  if (error instanceof PipelineCatalogError) {
    const body: PipelineCatalogErrorResponse = {
      error: error.message,
      code: error.code,
      issues: error.issues,
    };
    return Response.json(body, { status: error.status });
  }
  annotateRequestError(error);
  const body: PipelineCatalogErrorResponse = {
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    issues: [],
  };
  return Response.json(body, { status: 500 });
}
export function invalidField(path: string, message: string): never {
  throw new PipelineCatalogError(400, 'INVALID_REQUEST', 'Invalid request', [
    { path, code: 'invalid_value', message },
  ]);
}
