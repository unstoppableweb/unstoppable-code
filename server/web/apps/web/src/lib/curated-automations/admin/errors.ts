import { annotateRequestError } from '@/lib/observability/request-context';
import type {
  AutomationCatalogErrorResponse,
  AutomationCatalogIssue,
} from '@canopy/protocol/automation-catalog';

export class AutomationCatalogError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly issues: AutomationCatalogIssue[] = [],
  ) {
    super(message);
    this.name = 'AutomationCatalogError';
  }
}

export function automationCatalogErrorResponse(error: unknown): Response {
  if (error instanceof AutomationCatalogError) {
    const body: AutomationCatalogErrorResponse = {
      error: error.message,
      code: error.code,
      issues: error.issues,
    };
    return Response.json(body, { status: error.status });
  }
  annotateRequestError(error);
  const body: AutomationCatalogErrorResponse = {
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    issues: [],
  };
  return Response.json(body, { status: 500 });
}

export function invalidAutomationField(path: string, message: string): never {
  throw new AutomationCatalogError(400, 'INVALID_REQUEST', 'Invalid request', [
    { path, code: 'invalid_value', message },
  ]);
}
