// ---------------------------------------------------------------------------
// Billing admin service error (CAN-1029 / T14).
//
// A single typed error carrying an HTTP-ish status code, mirroring
// `TeamServiceError` / `LedgerServiceError`. The admin service layer throws this
// for domain failures (not found, validation, conflict); the REST route support
// (`route-support.ts`) maps it to an HTTP response via `serializeBillingAdminError`
// (see `billingAdminErrorResponse`), so the status/message flow straight through
// to the caller.
// ---------------------------------------------------------------------------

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

/**
 * Normalize an unknown thrown value into a `{ status, error }` shape. A
 * `BillingAdminServiceError` keeps its status; anything else is an unexpected
 * failure surfaced as a 500 with a generic message (the raw message is not
 * leaked to the caller).
 */
export function serializeBillingAdminError(
  error: unknown,
): SerializedBillingAdminError {
  if (error instanceof BillingAdminServiceError) {
    return { status: error.status, error: error.message };
  }
  annotateRequestError(error);
  return { status: 500, error: 'Internal billing admin error' };
}
