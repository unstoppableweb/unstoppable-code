// ---------------------------------------------------------------------------
// Shared personal-account card-capture client actions.
//
// These are the reusable "mint a SetupIntent, then confirm the saved card"
// actions for the signed-in user's OWN account (as opposed to an org). They are
// injected into the shared `PaymentMethodModal` by every
// surface that captures a personal card. Saving a card only saves the card; it
// never starts a subscription.
// ---------------------------------------------------------------------------

import {
  BILLING_API_ROUTES,
  isPaymentMethodSummary,
  isSetupIntentResponse,
  type ConfirmPaymentMethodRequest,
  type PaymentMethodSummary,
} from '@/lib/billing-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';

/** Narrow an unknown JSON body to a plain object without casting. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Best-effort read of the server's `{ error }` message from a non-2xx billing
 * response. Returns `null` when the body is missing, non-JSON, or has no string
 * `error` field so the caller can fall back to a generic message.
 */
async function readBillingErrorMessage(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    if (isRecord(body) && typeof body.error === 'string') {
      return body.error;
    }
  } catch {
    // Non-JSON error body — nothing to surface.
  }
  return null;
}

/** Mint a SetupIntent for the signed-in user's own account. */
export async function createAccountSetupIntent(): Promise<{
  clientSecret: string;
}> {
  const res = await fetchBackendUrl(BILLING_API_ROUTES.setupIntent, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Unexpected status ${res.status}`);
  }
  const body: unknown = await res.json();
  if (!isSetupIntentResponse(body)) {
    throw new Error('Invalid setup intent response');
  }
  return { clientSecret: body.clientSecret };
}

/** Confirm a succeeded SetupIntent as the user's default card. */
export async function confirmAccountPaymentMethod(
  setupIntentId: string,
): Promise<PaymentMethodSummary> {
  const requestBody: ConfirmPaymentMethodRequest = { setupIntentId };
  const res = await fetchBackendUrl(BILLING_API_ROUTES.paymentMethodConfirm, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(requestBody),
  });
  if (!res.ok) {
    // Surface the server's `{ error }` message (e.g. a Stripe attach refusal)
    // so the reason survives to the modal instead of a generic status string.
    const message = await readBillingErrorMessage(res);
    throw new Error(message ?? `Unexpected status ${res.status}`);
  }
  const body: unknown = await res.json();
  if (!isPaymentMethodSummary(body)) {
    throw new Error('Invalid payment method response');
  }
  return body;
}

/** Injectable pair consumed by `PaymentMethodModal`. */
export interface AccountPaymentActions {
  createSetupIntent: () => Promise<{ clientSecret: string }>;
  confirmPaymentMethod: (
    setupIntentId: string,
  ) => Promise<PaymentMethodSummary>;
}

/** The personal card-capture actions for `PaymentMethodModal`. */
export function createAccountPaymentActions(): AccountPaymentActions {
  return {
    createSetupIntent: createAccountSetupIntent,
    confirmPaymentMethod: confirmAccountPaymentMethod,
  };
}
