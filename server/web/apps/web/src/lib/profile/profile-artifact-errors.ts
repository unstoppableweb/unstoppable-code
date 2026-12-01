// ---------------------------------------------------------------------------
// Typed errors for the profile-artifact publishing service. Mirrors the
// skill-service error/serialize pattern so routes can turn a thrown service
// error into a uniform JSON Response without casts.
// ---------------------------------------------------------------------------

export class ProfileArtifactServiceError extends Error {
  readonly status: number;

  /**
   * Structured code for a refusal clients show their own copy for
   * (`featured_limit`, `skill_not_private`); clients never render `message`.
   */
  readonly code: string | undefined;

  /** The whole response body, when a refusal carries more than a code. */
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

/** Turn a service error into a JSON Response, or null when unrecognized. */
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
