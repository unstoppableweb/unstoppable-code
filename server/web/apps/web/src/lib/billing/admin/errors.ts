import { annotateRequestError } from '@/lib/observability/request-context';

export class BillingAdminServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'BillingAdminServiceError';
  }
}

export interface SerializedBillingAdminError {
  status: number;
  error: string;
}

export function serializeBillingAdminError(
  error: unknown,
): SerializedBillingAdminError {
  if (error instanceof BillingAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal billing admin error' };
}
