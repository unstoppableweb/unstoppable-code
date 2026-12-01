/**
 * Typed refusals of the organization transcript service. Web-core handlers
 * and HTTP routes map each kind once (`web-core/organization-transcripts.ts`,
 * `route-errors.ts`); no caller renders the message.
 */
export type OrgTranscriptErrorKind =
  | 'invalid'
  | 'not_found'
  | 'too_large'
  | 'active_export_exists'
  | 'rate_limited'
  | 'not_deletable'
  /** Retryable: archive storage failed after retries. */
  | 'storage_unavailable'
  /** Export storage isn't configured on this server. */
  | 'capability_unavailable'
  /** No download slot is free; retry after `retryAfterSeconds`. */
  | 'busy'
  /** The export expired or was deleted. */
  | 'gone';

export class OrgTranscriptError extends Error {
  readonly kind: OrgTranscriptErrorKind;
  readonly details: Readonly<{
    sessionCount?: number;
    sessionLimit?: number;
    retryAfterSeconds?: number;
  }>;

  constructor(
    kind: OrgTranscriptErrorKind,
    message: string,
    details: OrgTranscriptError['details'] = {},
  ) {
    super(message);
    this.name = 'OrgTranscriptError';
    this.kind = kind;
    this.details = details;
  }
}

/** A storage error that survived retries: callers may try again. */
export function isTransientStorageError(error: unknown): boolean {
  return (
    error instanceof OrgTranscriptError && error.kind === 'storage_unavailable'
  );
}
