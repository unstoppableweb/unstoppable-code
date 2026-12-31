import {
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
} from '@/lib/shared-resources/shared-resource-auth';

export class RunServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RunServiceError';
  }
}

export class RunParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunParseError';
  }
}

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
