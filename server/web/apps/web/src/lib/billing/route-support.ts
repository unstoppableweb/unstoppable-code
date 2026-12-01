// ---------------------------------------------------------------------------
// Billing route support (CAN-1026 / T7).
//
// Small transport helpers shared by the billing routes: the flag gate (404 when
// `canopy-billing-enabled` is off), the typed-error → HTTP mapper, and the
// confirm-body parser. Kept in a dedicated billing file (rather than extending
// teams route-support) so billing stays self-contained.
// ---------------------------------------------------------------------------

import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { jsonError } from '@/lib/session-user';
import { readString, teamErrorResponse } from '@/lib/teams/route-support';

import { type AutoTopUpSettingsInput } from './auto-top-up-service';
import { BillingServiceError } from './billing-errors';
// Re-exported from the dependency-free `idempotency.ts` so existing importers of
// `route-support` keep working while simple header reads can import the light
// module directly (avoids pulling in feature-flag + session-user deps).
export { IDEMPOTENCY_KEY_HEADER, readIdempotencyKey } from './idempotency';
import { type ConfirmPaymentMethodInput } from './payment-method-service';

/**
 * Gate billing routes behind `canopy-billing-enabled`. Returns a 404 response
 * when the flag is off (billing surfaces are simply absent), else `null`.
 */
export async function requireBillingApiEnabled(
  user: BrowserFeatureFlagUser,
): Promise<Response | null> {
  const enabled = await isCanopyBillingEnabledForBrowserUser(user);
  return enabled ? null : jsonError(404, 'Not found');
}

/**
 * Map a thrown error to an HTTP response. `BillingServiceError` becomes its
 * `status`/`message`; `TeamServiceError` (from org membership/OWNER guards) is
 * delegated to `teamErrorResponse`; anything else is rethrown for a 500.
 */
export function billingErrorResponse(error: unknown): Response {
  if (error instanceof BillingServiceError) {
    return error.code
      ? Response.json(
          { error: error.message, code: error.code },
          { status: error.status },
        )
      : jsonError(error.status, error.message);
  }
  return teamErrorResponse(error);
}

/**
 * Read a confirm-payment-method body into a `ConfirmPaymentMethodInput`.
 *
 * Browser-facing routes are restricted to the `setupIntentId` form ONLY.
 * `confirmPaymentMethod` also accepts a raw `{ paymentMethodId }` (for the
 * internal T8 `setup_intent.succeeded` webhook), but that branch skips the
 * `status === 'succeeded'` / customer-ownership checks `resolvePaymentMethodId`
 * enforces for SetupIntents, so it must not be reachable from untrusted request
 * bodies — a client could otherwise attach an unverified/floating PM (one that
 * never completed SCA/3DS) and be granted the plan. Returns `null` when
 * `setupIntentId` is not a non-empty string.
 */
export function readConfirmPaymentMethodInput(
  body: unknown,
): ConfirmPaymentMethodInput | null {
  const setupIntentId = readString(body, 'setupIntentId');
  if (typeof setupIntentId === 'string' && setupIntentId.length > 0) {
    return { setupIntentId };
  }
  return null;
}

/** Read an optional finite number field off a parsed body; `undefined` if absent. */
function readOptionalNumber(body: object, field: string): number | undefined {
  if (!(field in body)) {
    return undefined;
  }
  const value = Object.entries(body).find(([key]) => key === field)?.[1];
  return typeof value === 'number' ? value : undefined;
}

/**
 * Read a tri-state number field: a number when numeric, `null` when present and
 * explicitly `null` (the "Set to unlimited" signal for the monthly cap), and
 * `undefined` when absent (leave the persisted value unchanged).
 */
function readNullableNumber(
  body: object,
  field: string,
): number | null | undefined {
  if (!(field in body)) {
    return undefined;
  }
  const value = Object.entries(body).find(([key]) => key === field)?.[1];
  if (value === null) {
    return null;
  }
  return typeof value === 'number' ? value : undefined;
}

/**
 * Read an auto-top-up settings body into an `AutoTopUpSettingsInput`. Requires a
 * boolean `enabled`; `amountUsd` / `thresholdCredits` pass through when numeric
 * (validated in the service). `maxMonthlyUsd` is tri-state: a number sets the
 * cap, explicit `null` clears it ("Set to unlimited"), and an absent field
 * leaves the persisted cap unchanged. Returns `null` when `enabled` is not a
 * boolean.
 */
export function readAutoTopUpSettingsInput(
  body: unknown,
): AutoTopUpSettingsInput | null {
  if (typeof body !== 'object' || body === null || !('enabled' in body)) {
    return null;
  }
  const enabled = Object.entries(body).find(([key]) => key === 'enabled')?.[1];
  if (typeof enabled !== 'boolean') {
    return null;
  }
  return {
    enabled,
    amountUsd: readOptionalNumber(body, 'amountUsd'),
    thresholdCredits: readOptionalNumber(body, 'thresholdCredits'),
    // Tri-state: a number sets the cap, explicit `null` clears it (unlimited),
    // and an absent field leaves the persisted cap unchanged.
    maxMonthlyUsd: readNullableNumber(body, 'maxMonthlyUsd'),
  };
}
