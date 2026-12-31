import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { jsonError } from '@/lib/session-user';
import { readString, teamErrorResponse } from '@/lib/teams/route-support';

import { type AutoTopUpSettingsInput } from './auto-top-up-service';
import { BillingServiceError } from './billing-errors';
export { IDEMPOTENCY_KEY_HEADER, readIdempotencyKey } from './idempotency';
import { type ConfirmPaymentMethodInput } from './payment-method-service';

export async function requireBillingApiEnabled(
  user: BrowserFeatureFlagUser,
): Promise<Response | null> {
  const enabled = await isCanopyBillingEnabledForBrowserUser(user);
  return enabled ? null : jsonError(404, 'Not found');
}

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

export function readConfirmPaymentMethodInput(
  body: unknown,
): ConfirmPaymentMethodInput | null {
  const setupIntentId = readString(body, 'setupIntentId');
  if (typeof setupIntentId === 'string' && setupIntentId.length > 0) {
    return { setupIntentId };
  }
  return null;
}

function readOptionalNumber(body: object, field: string): number | undefined {
  if (!(field in body)) {
    return undefined;
  }
  const value = Object.entries(body).find(([key]) => key === field)?.[1];
  return typeof value === 'number' ? value : undefined;
}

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
    maxMonthlyUsd: readNullableNumber(body, 'maxMonthlyUsd'),
  };
}
