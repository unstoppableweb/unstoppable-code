import { readHelperUsage, type HelperUsage } from './helper-usage';

function exhaustedRetryCause(
  error: unknown,
): { readonly originalError: unknown } | undefined {
  return error instanceof Error &&
    error.name === 'TransientAgentRetryExhaustedError' &&
    'originalError' in error
    ? error
    : undefined;
}

export class StructuredHelperQueryError extends Error {
  readonly usage: HelperUsage;

  constructor(message: string, usage: HelperUsage) {
    super(message);
    this.name = 'StructuredHelperQueryError';
    this.usage = usage;
  }
}

export class HelperQuotaError extends StructuredHelperQueryError {
  constructor(usage: HelperUsage) {
    super('Helper quota reached.', usage);
  }
}

export function getStructuredHelperQueryErrorUsage(
  error: unknown,
): HelperUsage | undefined {
  const directUsage = readHelperUsage(error);
  if (directUsage) {
    return directUsage;
  }
  const exhausted = exhaustedRetryCause(error);
  if (exhausted) {
    return getStructuredHelperQueryErrorUsage(exhausted.originalError);
  }
  return undefined;
}
