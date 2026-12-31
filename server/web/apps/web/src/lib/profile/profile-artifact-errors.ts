export class ProfileArtifactServiceError extends Error {
  readonly status: number;

  readonly code: string | undefined;

  readonly body: Record<string, string> | undefined;

  constructor(
    status: number,
    message: string,
    code?: string,
    body?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ProfileArtifactServiceError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function serializeProfileArtifactError(error: unknown): Response | null {
  if (error instanceof ProfileArtifactServiceError) {
    if (error.body !== undefined)
      return Response.json(error.body, { status: error.status });
    return Response.json(
      {
        error: error.message,
        ...(error.code !== undefined ? { code: error.code } : {}),
      },
      { status: error.status },
    );
  }
  return null;
}
