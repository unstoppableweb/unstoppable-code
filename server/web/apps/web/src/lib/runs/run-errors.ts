import {
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
} from '@/lib/shared-resources/shared-resource-auth';

/** Thrown by the run service for expected, serializable failures. */
export class RunServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RunServiceError';
  }
}

/** Thrown when an inbound run request body fails validation. */
export class RunParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunParseError';
  }
}

/**
 * Map a thrown error to an HTTP response when it is an expected run-service
 * failure; return null so the route rethrows anything unexpected (→ 500).
 */
export function serializeRunError(error: unknown): Response | null {
  if (error instanceof RunParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof RunServiceError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  return null;
}
