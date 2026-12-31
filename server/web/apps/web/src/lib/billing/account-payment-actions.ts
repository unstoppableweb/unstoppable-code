import {
  BILLING_API_ROUTES,
  isPaymentMethodSummary,
  isSetupIntentResponse,
  type ConfirmPaymentMethodRequest,
  type PaymentMethodSummary,
} from '@/lib/billing-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBillingErrorMessage(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    if (isRecord(body) && typeof body.error === 'string') {
      return body.error;
    }
  } catch {}
  return null;
}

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
    const message = await readBillingErrorMessage(res);
    throw new Error(message ?? `Unexpected status ${res.status}`);
  }
  const body: unknown = await res.json();
  if (!isPaymentMethodSummary(body)) {
    throw new Error('Invalid payment method response');
  }
  return body;
}

export interface AccountPaymentActions {
  createSetupIntent: () => Promise<{ clientSecret: string }>;
  confirmPaymentMethod: (
    setupIntentId: string,
  ) => Promise<PaymentMethodSummary>;
}

export function createAccountPaymentActions(): AccountPaymentActions {
  return {
    createSetupIntent: createAccountSetupIntent,
    confirmPaymentMethod: confirmAccountPaymentMethod,
  };
}
