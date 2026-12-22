import { readHelperUsage, type HelperUsage } from './helper-usage';

/*
 * The usage a failed structured helper reported, kept on its error. This
 * module loads no provider SDK, so a host that only classifies a helper's
 * outcome (the core daemon's structured helper host) can read it.
 */

/**
 * The cause of execution-engine's `TransientAgentRetryExhaustedError`, read
 * by its name and field. Importing the class would pull the failure
 * classifier, and through it the whole transcript package, into every host
 * that only reads a helper's usage.
 */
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

/** A classified usage limit, never the underlying provider message. */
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
