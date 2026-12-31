export type PermanentEmailErrorReason =
  | 'unknown-template-key'
  | 'unparseable-json'
  | 'non-object-json'
  | 'invalid-template-data'
  | 'retired-template';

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
