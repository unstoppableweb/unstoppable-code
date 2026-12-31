import {
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
} from '@/lib/shared-resources/shared-resource-auth';

export class PlanServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'PlanServiceError';
  }
}

export class PlanParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanParseError';
  }
}

export function serializePlanError(error: unknown): Response | null {
  if (error instanceof PlanServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof PlanParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  return null;
}
