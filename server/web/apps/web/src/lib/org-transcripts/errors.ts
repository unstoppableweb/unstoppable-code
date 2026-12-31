export type OrgTranscriptErrorKind =
  | 'invalid'
  | 'not_found'
  | 'too_large'
  | 'active_export_exists'
  | 'rate_limited'
  | 'not_deletable'
  | 'storage_unavailable'
  | 'capability_unavailable'
  | 'busy'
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

export function isTransientStorageError(error: unknown): boolean {
  return (
    error instanceof OrgTranscriptError && error.kind === 'storage_unavailable'
  );
}
