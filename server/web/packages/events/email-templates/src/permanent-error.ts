export type PermanentEmailErrorReason =
  | 'unknown-template-key'
  | 'unparseable-json'
  | 'non-object-json'
  | 'invalid-template-data'
  | 'retired-template';

/**
 * A malformed generic event, or a retired subscription template, that retrying
 * cannot make deliverable.
 */
export class PermanentEmailError extends Error {
  override readonly name = 'PermanentEmailError';

  constructor(
    readonly reason: PermanentEmailErrorReason,
    readonly templateKey: string,
    issuePaths: readonly string[] = [],
  ) {
    const pathSummary =
      issuePaths.length === 0 ? '' : ` at ${issuePaths.join(', ')}`;
    super(`Generic email template rejected: ${reason}${pathSummary}`);
  }
}
