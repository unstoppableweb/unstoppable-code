import {
  helperNoBillingSourceMessage,
  type HelperNoBillingSourceProvider,
} from '../../helper-no-billing-source-message';

export { helperNoBillingSourceMessage, type HelperNoBillingSourceProvider };

export class HelperNoBillingSourceError extends Error {
  readonly provider: HelperNoBillingSourceProvider;

  constructor(provider: HelperNoBillingSourceProvider) {
    super(helperNoBillingSourceMessage(provider));
    this.name = 'HelperNoBillingSourceError';
    this.provider = provider;
  }
}

export function isHelperNoBillingSourceError(
  error: unknown,
): error is HelperNoBillingSourceError {
  return error instanceof HelperNoBillingSourceError;
}
