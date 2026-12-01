import {
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
} from '@/lib/shared-resources/shared-resource-auth';

/** A handled service-layer failure that maps to a specific HTTP status. */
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

/** A request-shape / validation failure that maps to HTTP 400. */
export class PlanParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanParseError';
  }
}

/**
 * Maps a thrown plan error to a JSON `Response`, or `null` when the error is
 * not a recognized service error (so the route can rethrow / 500).
 */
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
